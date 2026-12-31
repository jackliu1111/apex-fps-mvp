package helper

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testCache(t *testing.T, dir string) *RoomCache {
	t.Helper()
	rc := newRoomCache(DefaultRoomCacheMaxBytes, nil, nil)
	t.Cleanup(rc.Close)
	if err := rc.SetRoot(dir); err != nil {
		t.Fatal(err)
	}
	return rc
}

func storeTinyClip(t *testing.T, rc *RoomCache, room, id string) {
	t.Helper()
	if _, err := rc.Open(room, id, id+".mp4", 4, 4, 1); err != nil {
		t.Fatal(err)
	}
	if _, err := rc.WriteChunk(room, id, 0, bytes.NewReader([]byte("test"))); err != nil {
		t.Fatal(err)
	}
}

func expectMedia(t *testing.T, rc *RoomCache, room, id string, exists bool) {
	t.Helper()
	for _, ext := range []string{".media", ".meta.json"} {
		_, err := os.Stat(filepath.Join(rc.root, cachePrefix(room, id)+ext))
		if exists && err != nil || !exists && !os.IsNotExist(err) {
			t.Fatalf("%s/%s%s: expected exists=%v, got %v", room, id, ext, exists, err)
		}
	}
}

func TestCacheGracePeriodSurvivesRejoinAndRestart(t *testing.T) {
	dir := t.TempDir()
	rc := testCache(t, dir)
	view, err := rc.watchRoom("r", "first")
	if err != nil {
		t.Fatal(err)
	}
	storeTinyClip(t, rc, "r", "clip")
	rc.expire(time.Now().Add(48 * time.Hour))
	expectMedia(t, rc, "r", "clip", true)
	disconnected := time.Now()
	view()
	rc.expire(disconnected.Add(9*time.Minute + 59*time.Second))
	expectMedia(t, rc, "r", "clip", true)
	rejoin, err := rc.watchRoom("r", "rejoin")
	if err != nil {
		t.Fatal(err)
	}
	rc.expire(time.Now().Add(11 * time.Minute))
	expectMedia(t, rc, "r", "clip", true)
	rejoin()
	rc.Close()
	rc = testCache(t, dir)
	rc.expire(time.Now().Add(9 * time.Minute))
	expectMedia(t, rc, "r", "clip", true)
	rc.expire(time.Now().Add(10 * time.Minute))
	expectMedia(t, rc, "r", "clip", false)
}

func TestCacheLeaveOneOfTwoTabsAndClearOnlyIdle(t *testing.T) {
	rc := testCache(t, t.TempDir())
	a, _ := rc.watchRoom("r", "a")
	b, _ := rc.watchRoom("r", "b")
	storeTinyClip(t, rc, "r", "active")
	storeTinyClip(t, rc, "other", "idle")
	if _, _, err := rc.leaveRoom("r", "a"); err != nil {
		t.Fatal(err)
	}
	a()
	rc.expire(time.Now().Add(time.Hour))
	if st := rc.Stats(); st.ActiveClips != 1 || st.ClipCount != 2 {
		t.Fatal(st)
	}
	if n := rc.ClearIdle(); n != 1 {
		t.Fatalf("cleared %d", n)
	}
	expectMedia(t, rc, "other", "idle", false)
	expectMedia(t, rc, "r", "active", true)
	if _, _, err := rc.leaveRoom("r", "b"); err != nil {
		t.Fatal(err)
	}
	b()
	expectMedia(t, rc, "r", "active", false)
	if n := rc.ClearIdle(); n != 0 {
		t.Fatal(n)
	}
}

func TestCacheOldClientsExpiryAndOpenReader(t *testing.T) {
	dir := t.TempDir()
	rc := testCache(t, dir)
	started := time.Now()
	storeTinyClip(t, rc, "legacy", "video")
	storeTinyClip(t, rc, "legacy", "other")
	rc.expire(started.Add(24*time.Hour - time.Second))
	expectMedia(t, rc, "legacy", "video", true)
	_, _, release, err := rc.OpenForRead("legacy", "video")
	if err != nil {
		t.Fatal(err)
	}
	rc.expire(time.Now().Add(48 * time.Hour))
	if n := rc.ClearIdle(); n != 0 {
		t.Fatal(n)
	}
	expectMedia(t, rc, "legacy", "other", true)
	release()
	rc.expire(time.Now().Add(24 * time.Hour))
	expectMedia(t, rc, "legacy", "video", false)
	expectMedia(t, rc, "legacy", "other", false)
}

func TestCacheStartupExpiresOnlyOldRecognizedCopies(t *testing.T) {
	dir := t.TempDir()
	rc := testCache(t, dir)
	type fixture struct {
		id                 string
		age                time.Duration
		disconnected, keep bool
	}
	items := []fixture{
		{"stale", 25 * time.Hour, false, false},
		{"recent", 22 * time.Hour, false, true},
		{"closed", 11 * time.Minute, true, false},
		{"refresh", 9 * time.Minute, true, true},
	}
	for _, item := range items {
		storeTinyClip(t, rc, "room", item.id)
	}
	rc.Close()
	for _, item := range items {
		e := rc.entries[cacheKey("room", item.id)]
		e.lastAccess = time.Now().Add(-item.age)
		e.disconnected = item.disconnected
		if err := rc.writeMetaFile(e); err != nil {
			t.Fatal(err)
		}
	}
	original := filepath.Join(rc.root, "original.mp4")
	if err := os.WriteFile(original, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	rc = testCache(t, dir)
	for _, item := range items {
		expectMedia(t, rc, "room", item.id, item.keep)
	}
	if n := rc.ClearIdle(); n != 2 {
		t.Fatal(n)
	}
	if b, err := os.ReadFile(original); err != nil || string(b) != "keep" {
		t.Fatal("original disturbed", err)
	}
}

func TestCacheRefusesUnknownFolderAndChangedTarget(t *testing.T) {
	rc := testCache(t, t.TempDir())
	for _, marker := range []string{"", "invalid"} {
		parent := t.TempDir()
		sub := filepath.Join(parent, RoomCacheSubdirName)
		if err := os.Mkdir(sub, 0700); err != nil {
			t.Fatal(err)
		}
		if marker != "" {
			if err := os.WriteFile(filepath.Join(sub, RoomCacheMarkerName), []byte(marker), 0600); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(filepath.Join(sub, "keep.media"), []byte("mine"), 0600); err != nil {
			t.Fatal(err)
		}
		if rc.SetRoot(parent) == nil {
			t.Fatal("unrecognized folder was adopted")
		}
		if _, err := os.Stat(filepath.Join(sub, "keep.media")); err != nil {
			t.Fatal(err)
		}
	}
	if err := rc.SetRoot(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	storeTinyClip(t, rc, "new", "clip")
	expectMedia(t, rc, "new", "clip", true)
}

func TestCacheHTTPRequiresTokenAndKeepsBusyRooms(t *testing.T) {
	s, err := NewServer(Config{Addr: DefaultAddr, Token: "tok-143", DisableConfig: true, RoomCacheDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	h := s.Handler()
	for method, path := range map[string]string{"DELETE": "/local-api/cache/idle", "GET": "/local-api/cache/rooms/a/presence/viewer"} {
		res := doReq(t, h, method, path, nil, map[string]string{"X-Helper-Token": ""})
		if res.Code != http.StatusUnauthorized {
			t.Fatal(method, res.Code)
		}
	}
	rc := s.cache
	storeTinyClip(t, rc, "a", "one")
	storeTinyClip(t, rc, "b", "two")
	view, err := rc.watchRoom("a", "viewer")
	if err != nil {
		t.Fatal(err)
	}
	defer view()
	res := doReq(t, h, "DELETE", "/local-api/cache/idle", nil, nil)
	var result struct {
		CacheStats
		Removed        int
		CleanupMessage string
		CleanupFailed  bool
	}
	if res.Code != http.StatusOK || json.Unmarshal(res.Body.Bytes(), &result) != nil || result.Removed != 1 || result.ClipCount != 1 || result.ActiveClips != 1 || strings.Contains(res.Body.String(), rc.root) {
		t.Fatal(res.Code, res.Body.String())
	}
	if result.CleanupFailed || !strings.Contains(result.CleanupMessage, "已清理 4 B") || !strings.Contains(result.CleanupMessage, "4 B 正在使用") {
		t.Fatal(result)
	}
	expectMedia(t, rc, "a", "one", true)
	expectMedia(t, rc, "b", "two", false)
}

func TestCacheActiveWriterAndRetiredReader(t *testing.T) {
	rc := testCache(t, t.TempDir())
	storeTinyClip(t, rc, "room", "one")
	if _, err := rc.Open("room", "two", "two.mp4", 4, 4, 1); err != nil {
		t.Fatal(err)
	}
	r, w := io.Pipe()
	defer r.Close()
	defer w.Close()
	done := make(chan error, 1)
	go func() { _, err := rc.WriteChunk("room", "two", 0, r); done <- err }()
	if _, err := w.Write([]byte("a")); err != nil {
		t.Fatal(err)
	}
	if n := rc.ClearIdle(); n != 0 {
		t.Fatal(n)
	}
	rc.expire(time.Now().Add(48 * time.Hour))
	expectMedia(t, rc, "room", "one", true)
	if _, err := w.Write([]byte("bcd")); err != nil {
		t.Fatal(err)
	}
	_ = w.Close()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	_, _, release, err := rc.OpenForRead("room", "one")
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	if _, _, err := rc.leaveRoom("room", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := rc.Open("room", "one", "different.mp4", 5, 5, 1); err != errLocked {
		t.Fatalf("unexpected reopen while busy: %v", err)
	}
	res, err := rc.Open("room", "one", "one.mp4", 4, 4, 1)
	if err != nil || !res.Complete || !res.Ready[0] {
		t.Fatalf("did not reuse complete clip: %+v %v", res, err)
	}
	release()
	rc.FlushPendingDeletes()
	expectMedia(t, rc, "room", "one", true)
}
