package helper

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestRoomCacheChunkedWriteRangeReadAndDelete(t *testing.T) {
	cacheDir := t.TempDir()
	srv, err := NewServer(Config{
		Addr:          "127.0.0.1:18794",
		Token:         "cache-token-1",
		DisableConfig: true,
		RoomCacheDir:  cacheDir,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer srv.Close()
	h := srv.Handler()

	// Build 1.5 MiB deterministic payload split into 4 chunks (512 KiB each -> 3 chunks).
	payload := make([]byte, 3*512*1024-123)
	for i := range payload {
		payload[i] = byte((i*31 + 7) % 251)
	}
	wantSum := sha256.Sum256(payload)
	const chunkSize = 512 * 1024
	chunks := (len(payload) + chunkSize - 1) / chunkSize

	openBody, _ := json.Marshal(map[string]any{
		"roomId":    "roomA",
		"clipId":    "clip1",
		"name":      "fight_01.mp4",
		"size":      len(payload),
		"chunkSize": chunkSize,
		"chunks":    chunks,
	})
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18794/local-api/cache/clips/open", bytes.NewReader(openBody))
	req.Header.Set("X-Helper-Token", "cache-token-1")
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("open status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Write chunks concurrently out-of-order.
	var wg sync.WaitGroup
	errs := make(chan error, chunks)
	for _, idx := range []int{2, 0, 1} {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			start := i * chunkSize
			end := start + chunkSize
			if end > len(payload) {
				end = len(payload)
			}
			wreq := httptest.NewRequest(http.MethodPut, "http://127.0.0.1:18794/local-api/cache/rooms/roomA/clips/clip1/chunks/"+string(rune('0'+i)), bytes.NewReader(payload[start:end]))
			wreq.Header.Set("X-Helper-Token", "cache-token-1")
			wrec := httptest.NewRecorder()
			h.ServeHTTP(wrec, wreq)
			if wrec.Code != http.StatusOK {
				errs <- errors.New(wrec.Body.String())
			}
		}(idx)
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatalf("chunk write failed: %v", e)
	}

	// Finalize should report complete.
	freq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18794/local-api/cache/rooms/roomA/clips/clip1/finalize", nil)
	freq.Header.Set("X-Helper-Token", "cache-token-1")
	frec := httptest.NewRecorder()
	h.ServeHTTP(frec, freq)
	if frec.Code != http.StatusOK {
		t.Fatalf("finalize status=%d body=%s", frec.Code, frec.Body.String())
	}

	// Range read with ?token= query auth (simulating <video> playback).
	rreq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18794/local-api/cache/rooms/roomA/clips/clip1?token=cache-token-1", nil)
	rreq.Header.Set("Range", "bytes=1024-2047")
	rrec := httptest.NewRecorder()
	h.ServeHTTP(rrec, rreq)
	if rrec.Code != http.StatusPartialContent {
		t.Fatalf("range status=%d body=%s", rrec.Code, rrec.Body.String())
	}
	if !bytes.Equal(rrec.Body.Bytes(), payload[1024:2048]) {
		t.Fatalf("range payload mismatch")
	}

	// Full read matches SHA-256.
	fullReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18794/local-api/cache/rooms/roomA/clips/clip1?token=cache-token-1", nil)
	fullRec := httptest.NewRecorder()
	h.ServeHTTP(fullRec, fullReq)
	if fullRec.Code != http.StatusOK {
		t.Fatalf("full read status=%d", fullRec.Code)
	}
	if got := sha256.Sum256(fullRec.Body.Bytes()); got != wantSum {
		t.Fatalf("full read SHA-256 mismatch")
	}

	// Delete room clears disk files immediately when no reads are in flight.
	dreq := httptest.NewRequest(http.MethodDelete, "http://127.0.0.1:18794/local-api/cache/rooms/roomA", nil)
	dreq.Header.Set("X-Helper-Token", "cache-token-1")
	drec := httptest.NewRecorder()
	h.ServeHTTP(drec, dreq)
	if drec.Code != http.StatusOK {
		t.Fatalf("delete room status=%d", drec.Code)
	}
	if stats := srv.cache.Stats(); stats.ClipCount != 0 || stats.UsedBytes != 0 || stats.PendingDeletes != 0 {
		t.Fatalf("expected clean cache after room delete, got %+v", stats)
	}
}

func TestRoomCacheRefCountedDeleteAndWinError32Retry(t *testing.T) {
	cacheDir := t.TempDir()
	var blockDelete atomic.Bool
	blockDelete.Store(true)

	rc := newRoomCache(16*1024*1024, func(p string) error {
		if blockDelete.Load() {
			return errLocked
		}
		return os.Remove(p)
	}, atomicReplace)
	defer rc.Close()

	if err := rc.SetRoot(cacheDir); err != nil {
		t.Fatalf("SetRoot: %v", err)
	}

	data := bytes.Repeat([]byte("apex-video-frame"), 1024)
	if _, err := rc.Open("room1", "clipActive", "active.mp4", int64(len(data)), int64(len(data)), 1); err != nil {
		t.Fatalf("Open: %v", err)
	}
	if _, err := rc.WriteChunk("room1", "clipActive", 0, bytes.NewReader(data)); err != nil {
		t.Fatalf("WriteChunk: %v", err)
	}

	// Simulate active <video> Range reader holding the file open.
	f, _, release, err := rc.OpenForRead("room1", "clipActive")
	if err != nil {
		t.Fatalf("OpenForRead: %v", err)
	}
	if st := rc.Stats(); st.InFlightReads != 1 {
		t.Fatalf("expected inFlightReads=1, got %d", st.InFlightReads)
	}

	// Delete while reading must defer instead of interrupting playback.
	deferred, inFlight, err := rc.DeleteClip("room1", "clipActive")
	if err != nil {
		t.Fatalf("DeleteClip: %v", err)
	}
	if !deferred || inFlight != 1 {
		t.Fatalf("expected deferred=true inFlight=1, got deferred=%v inFlight=%d", deferred, inFlight)
	}

	// Active reader still reads the complete file cleanly without errors.
	got, err := io.ReadAll(f)
	if err != nil || !bytes.Equal(got, data) {
		t.Fatalf("active reader disrupted: err=%v len=%d", err, len(got))
	}

	// Release reader while Windows Defender / AV still blocks os.Remove (simulated WinError 32).
	release()
	if st := rc.Stats(); st.InFlightReads != 0 || st.PendingDeletes == 0 {
		t.Fatalf("expected inFlightReads=0 and pendingDeletes>0 while locked, got %+v", st)
	}

	// Unlock removal and wait for background sweeper to clean pendingDeletes.
	blockDelete.Store(false)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if st := rc.Stats(); st.PendingDeletes == 0 {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if st := rc.Stats(); st.PendingDeletes != 0 {
		t.Fatalf("pending deletes did not drain: %+v", st)
	}
	mediaPath := filepath.Join(cacheDir, RoomCacheSubdirName, "room1__clipActive.media")
	if _, err := os.Stat(mediaPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected media file deleted after lock release, stat err=%v", err)
	}
}

func TestRoomCacheLRUEvictionAndStartupOrphanSweep(t *testing.T) {
	cacheDir := t.TempDir()
	// 2 MiB budget.
	rc := newRoomCache(2*1024*1024, nil, nil)
	if err := rc.SetRoot(cacheDir); err != nil {
		t.Fatalf("SetRoot: %v", err)
	}

	chunk := bytes.Repeat([]byte{0x42}, 1024*1024) // 1 MiB each
	writeClip := func(room, clip string) {
		if _, err := rc.Open(room, clip, clip+".mp4", int64(len(chunk)), int64(len(chunk)), 1); err != nil {
			t.Fatalf("Open %s/%s: %v", room, clip, err)
		}
		if _, err := rc.WriteChunk(room, clip, 0, bytes.NewReader(chunk)); err != nil {
			t.Fatalf("WriteChunk %s/%s: %v", room, clip, err)
		}
	}

	writeClip("roomOld", "c1")
	time.Sleep(10 * time.Millisecond)
	writeClip("roomCur", "c2")
	// Opening c3 in roomCur needs 1 MiB -> must evict roomOld/c1 first!
	writeClip("roomCur", "c3")

	if _, _, _, err := rc.OpenForRead("roomOld", "c1"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected roomOld/c1 evicted, got err=%v", err)
	}
	f, _, rel, err := rc.OpenForRead("roomCur", "c2")
	if err != nil {
		t.Fatalf("expected roomCur/c2 preserved: %v", err)
	}
	_ = f
	rel()

	// Oversize single clip (> 2 MiB maxBytes) returns errCacheQuota.
	if _, err := rc.Open("roomCur", "huge", "huge.mp4", 3*1024*1024, 1024*1024, 3); !errors.Is(err, errCacheQuota) {
		t.Fatalf("expected errCacheQuota, got %v", err)
	}
	rc.Close()

	// Plant crash orphans (.part, .bitmap, .tmp, corrupt .meta.json) and verify startup sweep.
	sub := filepath.Join(cacheDir, RoomCacheSubdirName)
	if entries, err := os.ReadDir(sub); err != nil {
		t.Fatalf("ReadDir %s: %v", sub, err)
	} else {
		for _, entry := range entries {
			if filepath.Ext(entry.Name()) == ".bitmap" {
				t.Fatalf("unexpected .bitmap file created during caching: %s", entry.Name())
			}
		}
	}
	orphans := []string{
		filepath.Join(sub, "crash__c9.part"),
		filepath.Join(sub, "crash__c9.bitmap"),
		filepath.Join(sub, "crash__c9.meta.json"),
		filepath.Join(sub, "stray.tmp"),
		filepath.Join(sub, "orphan__x.media"),
	}
	for _, p := range orphans {
		if err := os.WriteFile(p, []byte("junk"), 0o600); err != nil {
			t.Fatalf("plant orphan %s: %v", p, err)
		}
	}
	// User file outside ApexRoomCache must NEVER be touched.
	userFile := filepath.Join(cacheDir, "keep-me.txt")
	if err := os.WriteFile(userFile, []byte("precious"), 0o600); err != nil {
		t.Fatalf("plant userFile: %v", err)
	}

	rc2 := newRoomCache(2*1024*1024, nil, nil)
	defer rc2.Close()
	if err := rc2.SetRoot(cacheDir); err != nil {
		t.Fatalf("SetRoot restart: %v", err)
	}
	for _, p := range orphans {
		if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("orphan %s was not swept on startup", filepath.Base(p))
		}
	}
	if _, err := os.Stat(userFile); err != nil {
		t.Fatalf("user file outside ApexRoomCache was disturbed: %v", err)
	}
	if st := rc2.Stats(); st.ClipCount != 2 || st.UsedBytes != 2*1024*1024 {
		t.Fatalf("expected 2 valid clips recovered on restart, got %+v", st)
	}
	if snap := rc2.StatsSnapshot(); !snap.Configured || snap.ClipCount != 2 || snap.UsedBytes != 2*1024*1024 {
		t.Fatalf("unexpected in-memory StatsSnapshot: %+v", snap)
	}
}

func TestRoomCacheConcurrentOpenDoesNotTruncateChunkWrite(t *testing.T) {
	t.Run("stale-part-not-truncated-after-write", func(t *testing.T) {
		cacheDir := t.TempDir()
		rc := newRoomCache(16*1024*1024, nil, nil)
		defer rc.Close()
		if err := rc.SetRoot(cacheDir); err != nil {
			t.Fatalf("SetRoot: %v", err)
		}

		payload := make([]byte, 64*1024)
		for i := range payload {
			payload[i] = byte((i*29 + 13) % 251)
		}
		wantSum := sha256.Sum256(payload)

		// Plant a pre-existing .part file at the target path so that if a concurrent
		// Open()+WriteChunk(0) proceeds before Open #1 runs O_TRUNC+Truncate(size),
		// WriteChunk(0) writes payload and Open #1 then silently zeroes .part.
		partPath := filepath.Join(cacheDir, RoomCacheSubdirName, "roomRace__clip1.part")
		if err := os.WriteFile(partPath, make([]byte, len(payload)), 0o600); err != nil {
			t.Fatalf("seed part: %v", err)
		}

		enteredInit := make(chan struct{})
		releaseInit := make(chan struct{})
		var releaseOnce sync.Once
		release := func() { releaseOnce.Do(func() { close(releaseInit) }) }
		defer release()

		rc.beforePartInit = func() {
			close(enteredInit)
			<-releaseInit
		}

		// Goroutine 1: initializing Open(), paused right before O_TRUNC + Truncate(size).
		open1Done := make(chan error, 1)
		go func() {
			_, err := rc.Open("roomRace", "clip1", "race.mp4", int64(len(payload)), int64(len(payload)), 1)
			open1Done <- err
		}()

		<-enteredInit

		// Goroutine 2: concurrent Open() + WriteChunk(0) + Finalize().
		// Must wait for Open #1's disk init to complete before returning Allocated:true
		// or touching .part.
		open2Returned := make(chan struct{})
		writeDone := make(chan error, 1)
		go func() {
			res, err := rc.Open("roomRace", "clip1", "race.mp4", int64(len(payload)), int64(len(payload)), 1)
			close(open2Returned)
			if err != nil {
				writeDone <- err
				return
			}
			if !res.Allocated {
				writeDone <- errors.New("expected Allocated=true")
				return
			}
			if _, err := rc.WriteChunk("roomRace", "clip1", 0, bytes.NewReader(payload)); err != nil {
				writeDone <- err
				return
			}
			if _, err := rc.Finalize("roomRace", "clip1"); err != nil {
				writeDone <- err
				return
			}
			writeDone <- nil
		}()

		// Give Goroutine 2 a brief window: with the allocation barrier in place,
		// Open #2 must still be blocked waiting on Open #1.
		select {
		case <-open2Returned:
			// Unblock Open #1 so it races (and on unfixed code truncates/zeroes .part).
			release()
			if err := <-open1Done; err != nil {
				t.Fatalf("open1 failed: %v", err)
			}
			if err := <-writeDone; err != nil {
				t.Fatalf("open2/write/finalize failed: %v", err)
			}
			// Check whether the finalized .media file was silently zeroed/corrupted.
			f, _, rel, err := rc.OpenForRead("roomRace", "clip1")
			if err != nil {
				t.Fatalf("OpenForRead: %v", err)
			}
			got, rerr := io.ReadAll(f)
			rel()
			if rerr != nil {
				t.Fatalf("ReadAll: %v", rerr)
			}
			if sha256.Sum256(got) != wantSum {
				t.Fatalf("concurrent Open() returned before allocation completed and silently corrupted .media (SHA-256 mismatch, first 8 bytes=%x, want=%x)", got[:8], payload[:8])
			}
			t.Fatalf("concurrent Open() returned Allocated=true before initializing Open() completed")
		case <-time.After(40 * time.Millisecond):
			// Expected with barrier: Open #2 is waiting on allocDone.
		}

		release()
		if err := <-open1Done; err != nil {
			t.Fatalf("open1 failed: %v", err)
		}
		if err := <-writeDone; err != nil {
			t.Fatalf("open2/write/finalize failed: %v", err)
		}

		f, _, rel, err := rc.OpenForRead("roomRace", "clip1")
		if err != nil {
			t.Fatalf("OpenForRead: %v", err)
		}
		got, rerr := io.ReadAll(f)
		rel()
		if rerr != nil {
			t.Fatalf("ReadAll: %v", rerr)
		}
		if sha256.Sum256(got) != wantSum {
			t.Fatalf("cached clip SHA-256 mismatch after concurrent Open + WriteChunk + Finalize")
		}
	})

	t.Run("fresh-part-concurrent-write-and-finalize-wait", func(t *testing.T) {
		cacheDir := t.TempDir()
		rc := newRoomCache(16*1024*1024, nil, nil)
		defer rc.Close()
		if err := rc.SetRoot(cacheDir); err != nil {
			t.Fatalf("SetRoot: %v", err)
		}

		payload := bytes.Repeat([]byte("apex-race-chunk!"), 2048)
		wantSum := sha256.Sum256(payload)

		enteredInit := make(chan struct{})
		releaseInit := make(chan struct{})
		var releaseOnce sync.Once
		release := func() { releaseOnce.Do(func() { close(releaseInit) }) }
		defer release()

		rc.beforePartInit = func() {
			close(enteredInit)
			<-releaseInit
		}

		open1Err := make(chan error, 1)
		go func() {
			_, err := rc.Open("roomFresh", "clip2", "fresh.mp4", int64(len(payload)), int64(len(payload)), 1)
			open1Err <- err
		}()
		<-enteredInit

		// Direct concurrent WriteChunk(0) and Finalize() while Open #1 is still allocating.
		writeErr := make(chan error, 1)
		go func() {
			_, err := rc.WriteChunk("roomFresh", "clip2", 0, bytes.NewReader(payload))
			writeErr <- err
		}()
		finalizeErr := make(chan error, 1)
		go func() {
			_, err := rc.Finalize("roomFresh", "clip2")
			finalizeErr <- err
		}()

		select {
		case err := <-writeErr:
			release()
			<-open1Err
			<-finalizeErr
			t.Fatalf("WriteChunk returned prematurely while Open() was still allocating: err=%v", err)
		case err := <-finalizeErr:
			release()
			<-open1Err
			<-writeErr
			t.Fatalf("Finalize returned prematurely while Open() was still allocating: err=%v", err)
		case <-time.After(40 * time.Millisecond):
		}

		release()
		if err := <-open1Err; err != nil {
			t.Fatalf("open1 failed: %v", err)
		}
		if err := <-writeErr; err != nil {
			t.Fatalf("WriteChunk after allocDone failed: %v", err)
		}
		// Finalize either ran before WriteChunk (returning errCacheNotComplete) or after (succeeding);
		// in either case a subsequent Finalize must succeed and data must match.
		if err := <-finalizeErr; err != nil && !errors.Is(err, errCacheNotComplete) {
			t.Fatalf("Finalize unexpected error: %v", err)
		}
		if res, err := rc.Finalize("roomFresh", "clip2"); err != nil || !res.Complete {
			t.Fatalf("final Finalize failed: res=%+v err=%v", res, err)
		}

		f, _, rel, err := rc.OpenForRead("roomFresh", "clip2")
		if err != nil {
			t.Fatalf("OpenForRead: %v", err)
		}
		got, rerr := io.ReadAll(f)
		rel()
		if rerr != nil || sha256.Sum256(got) != wantSum {
			t.Fatalf("data mismatch: err=%v", rerr)
		}
	})

	t.Run("failed-init-propagates-error-and-allows-retry", func(t *testing.T) {
		cacheDir := t.TempDir()
		rc := newRoomCache(16*1024*1024, nil, nil)
		defer rc.Close()
		if err := rc.SetRoot(cacheDir); err != nil {
			t.Fatalf("SetRoot: %v", err)
		}

		payload := bytes.Repeat([]byte("retry-ok"), 512)
		partPath := filepath.Join(cacheDir, RoomCacheSubdirName, "roomFail__clip3.part")
		// Block .part creation by placing a non-empty directory at partPath so OpenFile fails cleanly.
		if err := os.Mkdir(partPath, 0o700); err != nil {
			t.Fatalf("mkdir blocker: %v", err)
		}
		if err := os.WriteFile(filepath.Join(partPath, "keep"), []byte("block"), 0o600); err != nil {
			t.Fatalf("seed blocker: %v", err)
		}

		enteredInit := make(chan struct{})
		releaseInit := make(chan struct{})
		var hookOnce sync.Once
		rc.beforePartInit = func() {
			hookOnce.Do(func() {
				close(enteredInit)
				<-releaseInit
			})
		}

		open1Err := make(chan error, 1)
		go func() {
			_, err := rc.Open("roomFail", "clip3", "fail.mp4", int64(len(payload)), int64(len(payload)), 1)
			open1Err <- err
		}()
		<-enteredInit

		open2Err := make(chan error, 1)
		go func() {
			_, err := rc.Open("roomFail", "clip3", "fail.mp4", int64(len(payload)), int64(len(payload)), 1)
			open2Err <- err
		}()
		writeErr := make(chan error, 1)
		go func() {
			_, err := rc.WriteChunk("roomFail", "clip3", 0, bytes.NewReader(payload))
			writeErr <- err
		}()

		time.Sleep(30 * time.Millisecond)
		close(releaseInit)

		if err := <-open1Err; err == nil {
			t.Fatalf("expected open1 to fail when partPath is a directory")
		}
		if err := <-open2Err; err == nil {
			t.Fatalf("expected concurrent open2 to propagate init error")
		}
		if err := <-writeErr; err == nil {
			t.Fatalf("expected concurrent WriteChunk to propagate init error")
		}

		// Remove the blocker directory and confirm retry succeeds cleanly.
		if err := os.RemoveAll(partPath); err != nil {
			t.Fatalf("remove blocker: %v", err)
		}
		if _, err := rc.Open("roomFail", "clip3", "fail.mp4", int64(len(payload)), int64(len(payload)), 1); err != nil {
			t.Fatalf("retry Open failed: %v", err)
		}
		if _, err := rc.WriteChunk("roomFail", "clip3", 0, bytes.NewReader(payload)); err != nil {
			t.Fatalf("retry WriteChunk failed: %v", err)
		}
		f, _, rel, err := rc.OpenForRead("roomFail", "clip3")
		if err != nil {
			t.Fatalf("retry OpenForRead failed: %v", err)
		}
		got, _ := io.ReadAll(f)
		rel()
		if !bytes.Equal(got, payload) {
			t.Fatalf("retry readback mismatch")
		}
	})

	t.Run("deleted-during-init-propagates-error-and-allows-retry", func(t *testing.T) {
		cacheDir := t.TempDir()
		rc := newRoomCache(16*1024*1024, nil, nil)
		defer rc.Close()
		if err := rc.SetRoot(cacheDir); err != nil {
			t.Fatalf("SetRoot: %v", err)
		}

		payload := bytes.Repeat([]byte("reopen-after-del"), 256)
		enteredInit := make(chan struct{})
		releaseInit := make(chan struct{})
		var hookOnce sync.Once
		rc.beforePartInit = func() {
			hookOnce.Do(func() {
				close(enteredInit)
				<-releaseInit
			})
		}

		open1Err := make(chan error, 1)
		go func() {
			_, err := rc.Open("roomDel", "clip4", "del.mp4", int64(len(payload)), int64(len(payload)), 1)
			open1Err <- err
		}()
		<-enteredInit

		open2Err := make(chan error, 1)
		go func() {
			_, err := rc.Open("roomDel", "clip4", "del.mp4", int64(len(payload)), int64(len(payload)), 1)
			open2Err <- err
		}()
		time.Sleep(25 * time.Millisecond)

		if deferred, _, err := rc.DeleteClip("roomDel", "clip4"); err != nil || !deferred {
			t.Fatalf("DeleteClip during init: deferred=%v err=%v", deferred, err)
		}
		close(releaseInit)

		if err := <-open1Err; !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("open1 expected os.ErrNotExist after DeleteClip, got %v", err)
		}
		if err := <-open2Err; !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("open2 expected os.ErrNotExist after DeleteClip, got %v", err)
		}

		// Subsequent Open + WriteChunk + OpenForRead succeeds cleanly.
		if _, err := rc.Open("roomDel", "clip4", "del.mp4", int64(len(payload)), int64(len(payload)), 1); err != nil {
			t.Fatalf("retry Open after delete failed: %v", err)
		}
		if _, err := rc.WriteChunk("roomDel", "clip4", 0, bytes.NewReader(payload)); err != nil {
			t.Fatalf("retry WriteChunk after delete failed: %v", err)
		}
		f, _, rel, err := rc.OpenForRead("roomDel", "clip4")
		if err != nil {
			t.Fatalf("retry OpenForRead after delete failed: %v", err)
		}
		got, _ := io.ReadAll(f)
		rel()
		if !bytes.Equal(got, payload) {
			t.Fatalf("retry readback mismatch")
		}
	})
}
