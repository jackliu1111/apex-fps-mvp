package helper

import (
	"io"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func cacheFiles(t *testing.T, dir string) map[string]string {
	t.Helper()
	items, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	files := make(map[string]string)
	for _, item := range items {
		data, err := os.ReadFile(filepath.Join(dir, item.Name()))
		if err != nil {
			t.Fatal(err)
		}
		files[item.Name()] = string(data)
	}
	return files
}

func TestRoomCacheReplacedRoot(t *testing.T) {
	for _, change := range []string{"new-directory", "linked-cache", "linked-parent"} {
		t.Run(change, func(t *testing.T) {
			dir := t.TempDir()
			rc := testCache(t, dir)
			storeTinyClip(t, rc, "r", "done")
			storeTinyClip(t, rc, "idle", "clip")
			if _, err := rc.Open("r", "part", "part", 4, 4, 1); err != nil {
				t.Fatal(err)
			}
			detach, err := rc.watchRoom("r", "viewer")
			if err != nil {
				t.Fatal(err)
			}
			cache := filepath.Join(dir, RoomCacheSubdirName)
			other := t.TempDir()
			replacement := filepath.Join(other, RoomCacheSubdirName)
			// Even another valid cache with a matching marker and the same clip IDs
			// must not inherit the original directory's permissions.
			if err := os.CopyFS(replacement, os.DirFS(cache)); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(replacement, "r__done.media"), []byte("mine"), 0600); err != nil {
				t.Fatal(err)
			}
			before := cacheFiles(t, replacement)
			from, to := cache, replacement
			if change == "linked-parent" {
				from, to = dir, other
			}
			if err := os.Rename(from, filepath.Join(t.TempDir(), "original")); err != nil {
				t.Fatal(err)
			}
			if change == "new-directory" {
				if err := os.Rename(to, from); err != nil {
					t.Fatal(err)
				}
			} else if err := os.Symlink(to, from); err != nil {
				t.Skipf("directory links unavailable: %v", err)
			}

			if file, _, release, err := rc.OpenForRead("r", "done"); err == nil {
				got, _ := io.ReadAll(file)
				release()
				t.Errorf("served replacement bytes %q", got)
			}
			if _, err := rc.Open("r", "done", "done", 4, 4, 1); err == nil {
				t.Error("resumed a stale clip")
			}
			if _, err := rc.Finalize("r", "done"); err == nil {
				t.Error("reported a stale clip as complete")
			}
			if _, err := rc.Open("r", "new", "new", 4, 4, 1); err == nil {
				t.Error("allocated in replacement")
			}
			if _, err := rc.WriteChunk("r", "part", 0, strings.NewReader("data")); err == nil {
				t.Error("wrote into replacement")
			}
			if n := rc.ClearIdle(); n != 0 {
				t.Errorf("cleared %d clips in replacement", n)
			}
			detach()
			rc.expire(time.Now().Add(48 * time.Hour))
			rc.Close()
			if after := cacheFiles(t, cache); !maps.Equal(before, after) {
				t.Errorf("replacement changed during use or cleanup: %d files before, %d after", len(before), len(after))
			}
		})
	}
}

func TestRoomCacheRootMovesDuringWrite(t *testing.T) {
	dir := t.TempDir()
	rc := testCache(t, dir)
	if _, err := rc.Open("r", "clip", "clip", 4, 4, 1); err != nil {
		t.Fatal(err)
	}
	r, w := io.Pipe()
	defer r.Close()
	defer w.Close()
	done := make(chan error, 1)
	go func() { _, err := rc.WriteChunk("r", "clip", 0, r); done <- err }()
	if _, err := w.Write([]byte("a")); err != nil {
		t.Fatal(err)
	}
	cache := filepath.Join(dir, RoomCacheSubdirName)
	moved := filepath.Join(dir, "moved")
	if err := os.Rename(cache, moved); err != nil {
		t.Skipf("system prevents moving a directory with an open writer: %v", err)
	}
	if err := os.CopyFS(cache, os.DirFS(moved)); err != nil {
		t.Fatal(err)
	}
	before := cacheFiles(t, cache)
	if _, err := w.Write([]byte("bcd")); err != nil {
		t.Fatal(err)
	}
	w.Close()
	if err := <-done; err == nil {
		t.Error("promoted a different directory's partial file")
	}
	rc.Close()
	if after := cacheFiles(t, cache); !maps.Equal(before, after) {
		t.Fatalf("replacement changed during write or close: %#v", after)
	}
}

func TestRoomCacheRootSwitchWithActiveRead(t *testing.T) {
	dir := t.TempDir()
	rc := testCache(t, dir)
	storeTinyClip(t, rc, "r", "clip")
	file, _, release, err := rc.OpenForRead("r", "clip")
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	if deferred, _, err := rc.DeleteClip("r", "clip"); err != nil || !deferred {
		t.Fatal("active read must defer delete", err)
	}
	if err := rc.SetRoot(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	storeTinyClip(t, rc, "r", "clip")
	cache := filepath.Join(dir, RoomCacheSubdirName)
	moved := filepath.Join(dir, "moved")
	if err := os.Rename(cache, moved); err != nil {
		t.Skipf("system prevents moving a directory with an open reader: %v", err)
	}
	if err := os.CopyFS(cache, os.DirFS(moved)); err != nil {
		t.Fatal(err)
	}
	before := cacheFiles(t, cache)
	if got, err := io.ReadAll(file); err != nil || string(got) != "test" {
		t.Fatal("interrupted old reader", err)
	}
	release()
	rc.FlushPendingDeletes()
	if !maps.Equal(before, cacheFiles(t, cache)) {
		t.Error("old reader removed files in replacement after directory switch")
	}
	expectMedia(t, rc, "r", "clip", true)
}

func TestRoomCacheRootReselectAfterDeferredCleanup(t *testing.T) {
	dir := t.TempDir()
	rc := testCache(t, dir)
	storeTinyClip(t, rc, "r", "old")
	cache := filepath.Join(dir, RoomCacheSubdirName)
	// A nonempty directory at a scheduled path causes a real retryable remove
	// failure, without simulating a Windows sharing violation.
	target := filepath.Join(cache, "r__old.part")
	if err := os.Mkdir(target, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(target, "keep"), []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if deferred, _, err := rc.DeleteClip("r", "old"); err != nil || !deferred {
		t.Fatal("expected a pending delete", err)
	}
	storeTinyClip(t, rc, "r", "stale")
	if err := os.Rename(cache, filepath.Join(dir, "moved")); err != nil {
		t.Fatal(err)
	}
	other := testCache(t, dir)
	storeTinyClip(t, other, "r", "new")
	other.Close()
	if err := os.WriteFile(target, []byte("mine"), 0600); err != nil {
		t.Fatal(err)
	}
	if n := rc.FlushPendingDeletes(); n != 0 {
		t.Fatalf("retained %d deletes for a replaced directory", n)
	}
	if got, err := os.ReadFile(target); err != nil || string(got) != "mine" {
		t.Fatalf("stale retry changed replacement: %q %v", got, err)
	}
	if err := os.Rename(target, filepath.Join(cache, "keep.txt")); err != nil {
		t.Fatal(err)
	}
	if err := rc.SetRoot(dir); err != nil {
		t.Fatal(err)
	}
	file, _, release, err := rc.OpenForRead("r", "new")
	if err != nil {
		t.Fatal("explicitly reselected directory failed to reload", err)
	}
	defer release()
	if got, err := io.ReadAll(file); err != nil || string(got) != "test" {
		t.Fatal("wrong clip after reselection", err)
	}
	if rc.Stats().ClipCount != 1 || rc.ClearIdle() != 0 {
		t.Fatal("active read or recovered clip list lost on reselection")
	}
	release()
	if rc.ClearIdle() != 1 {
		t.Fatal("reselected cache did not resume normal cleanup")
	}
}

func TestRoomCacheRootRoundTripActiveLeases(t *testing.T) {
	dir := t.TempDir()
	rc := testCache(t, dir)
	storeTinyClip(t, rc, "reader", "clip")
	_, _, release, err := rc.OpenForRead("reader", "clip")
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	if _, err := rc.Open("writer", "clip", "clip", 4, 4, 1); err != nil {
		t.Fatal(err)
	}
	r, w := io.Pipe()
	defer r.Close()
	defer w.Close()
	done := make(chan error, 1)
	go func() { _, err := rc.WriteChunk("writer", "clip", 0, r); done <- err }()
	if _, err := w.Write([]byte("a")); err != nil {
		t.Fatal(err)
	}
	if err := rc.SetRoot(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	if err := rc.SetRoot(dir); err != nil {
		t.Fatal(err)
	}
	if n := rc.ClearIdle(); n != 0 {
		t.Errorf("cleared %d active clips after returning to original cache", n)
	}
	release()
	if _, err := w.Write([]byte("bcd")); err != nil {
		t.Fatal(err)
	}
	w.Close()
	if err := <-done; err != nil {
		t.Fatalf("lost active write after returning to original cache: %v", err)
	}
	if n := rc.ClearIdle(); n != 2 {
		t.Fatalf("cleared %d clips after releasing both leases", n)
	}
}
