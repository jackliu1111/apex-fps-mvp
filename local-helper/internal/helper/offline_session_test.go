package helper

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const (
	cutTestHost = "127.0.0.1:18794"
	cutTestDir  = "ApexLocalCut/2026-12-27/match/"
	cutTestClip = "match__F01__00-00-00_00-00-01.mp4"
)

type cutTestClient struct {
	*testing.T
	job     *offlineSession
	handler http.Handler
	token   string
	data    []byte
	cancel  context.CancelFunc
}

func newCutTestClient(t *testing.T) *cutTestClient {
	t.Helper()
	h := newOfflineTest(t)
	src := h.add("games/match.mp4")
	data, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	entry := scanWatchDirEntries(h.root)["games/match.mp4"]
	entry.Ready = true
	input := offlineInput{Root: h.root, FileEntry: entry, ID: offlineID(entry), Origin: offlineTestOrigin,
		CompletedAt: time.Date(2026, 12, 27, 12, 0, 0, 0, time.Local).UnixMilli()}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	job, err := newOfflineSession(ctx, input, func(string, int) {})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(job.local.writes.CloseAll)
	c := &cutTestClient{T: t, job: job, handler: job.handler(cutTestHost), data: data, cancel: cancel}
	key := job.key
	boot := c.request("POST", "/begin", nil, map[string]string{"X-Offline-Key": key})
	var start struct {
		ID, Token   string
		CompletedAt int64
	}
	if boot.Code != 200 || json.Unmarshal(boot.Body.Bytes(), &start) != nil || start.ID != input.ID || start.CompletedAt != input.CompletedAt || start.Token == "" || start.Token == key {
		t.Fatal("worker did not receive a separate credential and the expected job")
	}
	c.token = start.Token
	if again := c.request("POST", "/begin", nil, map[string]string{"X-Offline-Key": key}); again.Code != 403 {
		t.Fatalf("reused launch key returned HTTP %d", again.Code)
	}
	return c
}

func (c *cutTestClient) request(method, path string, body []byte, headers map[string]string) *httptest.ResponseRecorder {
	c.Helper()
	h := map[string]string{"Origin": "http://" + cutTestHost, "X-Helper-Token": c.token}
	for k, v := range headers {
		h[k] = v
	}
	return doReq(c.T, c.handler, method, path, body, h)
}

func (c *cutTestClient) expect(method, path string, body []byte, status int) []byte {
	c.Helper()
	rec := c.request(method, path, body, nil)
	if rec.Code != status {
		c.Fatalf("%s %s returned HTTP %d, want %d", method, path, rec.Code, status)
	}
	return rec.Body.Bytes()
}

func (c *cutTestClient) stage(rel string, data []byte) string {
	c.Helper()
	body, _ := json.Marshal(map[string]string{"scope": ScopeRoomAutoCut, "relPath": rel, "name": filepath.Base(rel)})
	raw := c.expect("POST", "/local-api/writes", body, 201)
	var write struct{ ID string }
	if json.Unmarshal(raw, &write) != nil || write.ID == "" {
		c.Fatal("missing write ID")
	}
	path := "/local-api/writes/" + write.ID
	c.expect("PUT", path+"?offset=0", data, 200)
	return path
}

func (c *cutTestClient) save(name string, data []byte) CommitResult {
	c.Helper()
	path := c.stage(cutTestDir+name, data)
	raw := c.expect("POST", path+"/commit", nil, 200)
	var commit CommitResult
	if json.Unmarshal(raw, &commit) != nil || !commit.OK || commit.Token == "" || commit.RoomUploadReady || commit.Size != int64(len(data)) {
		c.Fatalf("unexpected local commit for %s", name)
	}
	return commit
}

func (c *cutTestClient) manifest(clip string) []byte {
	c.Helper()
	input := c.job.input
	data, err := json.Marshal(map[string]any{
		"source": input.Name, "size": input.Size, "modified": input.ModTimeMs, "durationMs": 1000, "strategy": "room-cut-v3",
		"time": map[string]any{"id": input.ID, "completedAt": input.CompletedAt, "start": input.CompletedAt - 1000, "source": "live_start"},
		"clips": []map[string]any{{"name": clip, "index": 1, "taskId": input.ID, "bytes": len(c.data), "saved": true, "verificationError": nil,
			"startMs": 0, "endMs": 1000, "requestedStartMs": 0, "requestedEndMs": 1000, "measuredDurationMs": 1000, "exportMode": "copy"}},
	})
	if err != nil {
		c.Fatal(err)
	}
	return data
}

func (c *cutTestClient) finish(stage string, count int) offlineResult {
	c.Helper()
	body, _ := json.Marshal(map[string]any{"stage": stage, "count": count})
	c.expect("POST", "/progress", body, 204)
	select {
	case result := <-c.job.done:
		return result
	default:
		c.Fatal("missing terminal job result")
		return offlineResult{}
	}
}

func TestOfflineSessionCompletionRequiresSavedFiles(t *testing.T) {
	for _, tc := range []struct {
		name, missing string
		count         int
		want          string
	}{
		{"complete", "", 1, "done"},
		{"count differs", "", 2, "failed"},
		{"clip moved after verification", cutTestClip, 1, "failed"},
		{"manifest removed", "manifest.json", 1, "failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := newCutTestClient(t)
			clip := c.save(cutTestClip, c.data)
			if got := c.expect("GET", "/local-api/files/"+clip.Token, nil, 200); !bytes.Equal(got, c.data) {
				t.Fatal("saved clip readback differs")
			}
			c.save("manifest.json", c.manifest(cutTestClip))
			if tc.missing != "" {
				if err := os.Remove(filepath.Join(c.job.input.Root, cutTestDir, tc.missing)); err != nil {
					t.Fatal(err)
				}
			}
			got := c.finish("done", tc.count)
			if got.Status != tc.want || got.Status == "done" && (got.Count != 1 || got.Output != "2026-12-27/match") {
				t.Fatalf("got %+v, want %s", got, tc.want)
			}
		})
	}
}

func TestOfflineSessionRejectsUnrelatedManifest(t *testing.T) {
	c := newCutTestClient(t)
	c.save(cutTestClip, c.data)
	path := c.stage(cutTestDir+"manifest.json", c.manifest("unrelated.mp4"))
	rec := c.request("POST", path+"/commit", nil, nil)
	if rec.Code == 200 && c.finish("done", 1).Status == "done" {
		t.Fatal("reported a saved clip absent from the manifest")
	}
}

func TestOfflineSessionPreservesReplacedManifest(t *testing.T) {
	c := newCutTestClient(t)
	c.save(cutTestClip, c.data)
	manifest := c.manifest(cutTestClip)
	c.save("manifest.json", manifest)
	c.save("manifest.json", manifest)
	target := filepath.Join(c.job.input.Root, cutTestDir, "manifest.json")
	if err := os.Rename(target, target+".old"); err != nil {
		t.Fatal(err)
	}
	replacement := []byte(`{"unrelated":true}`)
	if err := os.WriteFile(target, replacement, 0600); err != nil {
		t.Fatal(err)
	}
	path := c.stage(cutTestDir+"manifest.json", manifest)
	if rec := c.request("POST", path+"/commit", nil, nil); rec.Code < 400 {
		t.Fatal("replaced another writer's manifest")
	}
	if got, err := os.ReadFile(target); err != nil || !bytes.Equal(got, replacement) {
		t.Fatal("foreign manifest changed", err)
	}
}

func TestOfflineSessionReadsOnlyItsRecording(t *testing.T) {
	c := newCutTestClient(t)
	other := "games/other.mp4"
	if err := os.WriteFile(filepath.Join(c.job.input.Root, other), c.data, 0600); err != nil {
		t.Fatal(err)
	}
	raw := c.expect("GET", "/local-api/files?scope=room-auto-cut", nil, 200)
	var listing struct{ Files []FileEntry }
	if json.Unmarshal(raw, &listing) != nil || len(listing.Files) != 1 || listing.Files[0] != c.job.input.FileEntry {
		t.Fatal("unexpected recording listing")
	}
	path := "/local-api/files/" + c.job.input.Token
	rec := c.request("GET", path, nil, map[string]string{"Range": "bytes=7-17"})
	if rec.Code != 206 || !bytes.Equal(rec.Body.Bytes(), c.data[7:18]) {
		t.Fatalf("unexpected input range response %d", rec.Code)
	}
	c.expect("GET", "/local-api/files/"+EncodeRelPathToken(other), nil, 403)
	for _, headers := range []map[string]string{{"X-Helper-Token": ""}, {"X-Helper-Token": "tok-143"}, {"Origin": offlineTestOrigin}} {
		if rec := c.request("GET", path, nil, headers); rec.Code < 400 {
			t.Fatal("read recording outside worker authorization")
		}
	}
	for _, route := range []string{"/local-api/room-uploads", "/local-api/pair/auto", "/local-api/pick-dir"} {
		c.expect("POST", route, nil, 404)
	}
	c.cancel()
	c.expect("GET", path, nil, 403)
}

func TestOfflineCutsAPIRequiresPairedOrigin(t *testing.T) {
	s, err := NewServer(Config{Token: "tok-143", ConfigPath: filepath.Join(t.TempDir(), "helper.json")})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	h := s.Handler()
	const endpoint = "/local-api/offline-cuts"
	if rec := doReq(t, h, "GET", endpoint, nil, nil); rec.Code != 200 || !strings.Contains(rec.Body.String(), `"enabled":false`) {
		t.Fatalf("unexpected initial status %d %s", rec.Code, rec.Body)
	}
	for _, tc := range []struct {
		suffix  string
		headers map[string]string
		body    string
		code    int
	}{
		{"?token=tok-143", map[string]string{"X-Helper-Token": ""}, `{"action":"stop"}`, 401},
		{"", map[string]string{"Origin": ""}, `{"action":"stop"}`, 403},
		{"", map[string]string{"Origin": "https://invalid.example"}, `{"action":"stop"}`, 403},
		{"", nil, `{"action":"stop","path":"/"}`, 400},
		{"", nil, `{"action":"upload"}`, 400},
		{"", nil, `{"action":"stop"}`, 200},
	} {
		if rec := doReq(t, h, "POST", endpoint+tc.suffix, []byte(tc.body), tc.headers); rec.Code != tc.code {
			t.Errorf("offline action %s returned %d, want %d", tc.body, rec.Code, tc.code)
		}
	}
}

type watchStart struct {
	*httptest.ResponseRecorder
	ready chan bool
}

func (r *watchStart) Flush() {
	r.ResponseRecorder.Flush()
	select {
	case r.ready <- true:
	default:
	}
}

func TestOfflineCutsBlockAnotherRoomWatchingTheFolder(t *testing.T) {
	s, err := NewServer(Config{Token: "tok-143", RoomAutoCutDir: t.TempDir(),
		ConfigPath: filepath.Join(t.TempDir(), "helper.json")})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	const events = "/local-api/watch?scope=room-auto-cut"
	req := httptest.NewRequest("GET", "http://"+cutTestHost+events, nil)
	req.Header.Set("Origin", offlineTestOrigin)
	req.Header.Set("X-Helper-Token", "tok-143")
	ctx, cancel := context.WithCancel(req.Context())
	defer cancel()
	h := s.Handler()
	out := &watchStart{httptest.NewRecorder(), make(chan bool, 1)}
	done := make(chan struct{})
	go func() {
		h.ServeHTTP(out, req.WithContext(ctx))
		close(done)
	}()
	select {
	case <-out.ready:
	case <-done:
		t.Fatalf("event stream closed with %d", out.Code)
	case <-time.After(5 * time.Second):
		t.Fatal("no room snapshot")
	}
	if err := s.startOffline(offlineTestOrigin, 0); err != errRoomWatching {
		t.Fatal("room listener was redirected to local cuts", err)
	}
	if _, err := s.setScope(ScopeRoomAutoCut, t.TempDir()); err != errRoomWatching {
		t.Fatal("redirected a live room to another folder", err)
	}
	cancel()
	<-done
	if _, err := s.setScope(ScopeRoomAutoCut, t.TempDir()); err != nil {
		t.Fatal(err)
	}
	if err := s.startOffline(offlineTestOrigin, 0); err == nil {
		t.Fatal("started after another page changed the approved folder")
	}
	if err := s.startOffline(offlineTestOrigin, 1); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{events, "/local-api/files?scope=room-auto-cut"} {
		if got := doReq(t, h, "GET", path, nil, nil); got.Code != http.StatusConflict {
			t.Fatalf("room could access local-only watch at %s: %d", path, got.Code)
		}
	}
	if err := s.offline.Stop(offlineTestOrigin); err != nil {
		t.Fatal(err)
	}
	if got := doReq(t, h, "GET", "/local-api/files?scope=room-auto-cut&cutRevision=1", nil, nil); got.Code != 200 {
		t.Fatalf("did not restore directory on stop: %d", got.Code)
	}
}

func TestOfflineSessionStopDiscardsStagingOnly(t *testing.T) {
	c := newCutTestClient(t)
	c.expect("POST", "/local-api/room-auto-cut/open", nil, 200)
	probe := c.stage("ApexLocalCut/write-check.tmp", []byte("1"))
	c.expect("DELETE", probe, nil, 200)
	c.save(cutTestClip, c.data)
	next := c.stage(cutTestDir+"match__F02__00-00-01_00-00-02.mp4", c.data)
	c.cancel()
	c.expect("POST", next+"/commit", nil, 403)
	c.job.local.writes.CloseAll()

	dir := filepath.Join(c.job.input.Root, cutTestDir)
	files, err := os.ReadDir(dir)
	if err != nil || len(files) != 1 || files[0].Name() != cutTestClip {
		t.Fatal("unfinished clips must be discarded and saved clips retained", files, err)
	}
	outputRoot := filepath.Join(c.job.input.Root, RoomAutoCutOutputDirName)
	entries, err := os.ReadDir(outputRoot)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.Name() == "write-check.tmp" || IsInternalTempName(entry.Name()) {
			t.Fatalf("leftover probe %s", entry.Name())
		}
	}
	for _, path := range []string{filepath.Join(dir, cutTestClip), filepath.Join(c.job.input.Root, c.job.input.RelPath)} {
		if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, c.data) {
			t.Fatal("stopping changed the recording or a saved clip", err)
		}
	}
}

func TestOfflineSessionDeclinesReplacedRecording(t *testing.T) {
	c := newCutTestClient(t)
	src := filepath.Join(c.job.input.Root, c.job.input.RelPath)
	stat, err := os.Stat(src)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(src, src+".old"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(src, c.data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(src, stat.ModTime(), stat.ModTime()); err != nil {
		t.Fatal(err)
	}
	if rec := c.request("GET", "/local-api/files/"+c.job.input.Token, nil, nil); rec.Code < 400 {
		t.Fatal("served a replacement with the approved recording's size and modification time")
	}
	if got := c.finish("empty", 0); got.Status == "empty" {
		t.Fatal("marked changed recording as successfully analyzed")
	}
}

func TestOfflineSessionCannotWriteOutsideNewDirectory(t *testing.T) {
	c := newCutTestClient(t)
	c.expect("POST", "/local-api/room-auto-cut/open", nil, 200)
	existing := "ApexLocalCut/2026-12-27/older/"
	if err := os.MkdirAll(filepath.Join(c.job.input.Root, existing), 0700); err != nil {
		t.Fatal(err)
	}
	for _, rel := range []string{c.job.input.RelPath, existing + cutTestClip, cutTestDir + "note.txt"} {
		body, _ := json.Marshal(map[string]string{"scope": ScopeRoomAutoCut, "relPath": rel})
		if rec := c.request("POST", "/local-api/writes", body, nil); rec.Code < 400 {
			t.Fatalf("accepted write to %s", rel)
		}
	}
	c.save(cutTestClip, c.data)
	c.expect("POST", "/local-api/writes", []byte(`{"scope":"room-auto-cut","relPath":"ApexLocalCut/2026-12-27/another/clip.mp4"}`), 403)
	if got := c.finish("done", 1); got.Status == "done" {
		t.Fatal("saved clip has no manifest")
	}
}
