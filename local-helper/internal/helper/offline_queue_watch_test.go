package helper

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestRecordingHistoryAndSharedConsent(t *testing.T) {
	h := newOfflineTest(t)
	for i := 1; i <= 12; i++ {
		file := h.add(fmt.Sprintf("match-%02d.mp4", i))
		modified := time.Now().Add(time.Duration(i-14) * time.Hour)
		if err := os.Chtimes(file, modified, modified); err != nil {
			t.Fatal(err)
		}
	}
	seen := make(chan offlineInput, 32)
	h.launch(func(_ context.Context, in offlineInput, _ func(string, int)) (offlineResult, error) {
		seen <- in
		return offlineResult{Status: "empty"}, nil
	})
	h.start()
	for _, origin := range []string{"https://www.fpslocalcut.top", "https://review.fpslocalcut.top"} {
		s := h.queue.Status(origin)
		if !s.Enabled || s.Locked || s.Folder != "Recordings" || len(s.Jobs) != 10 {
			t.Errorf("%s: expected 10 shared history items, got %+v", origin, s)
			continue
		}
		for i, job := range s.Jobs {
			if job.Name != fmt.Sprintf("match-%02d.mp4", i+3) || job.Status != "unanalyzed" {
				t.Fatalf("unexpected history item %d: %+v", i, job)
			}
		}
	}
	if len(seen) != 0 {
		t.Fatal("history was analyzed before selection")
	}
	// Neither an old recording outside the ten visible rows nor a renamed
	// old recording acquires a stop time by changing its modification time.
	time.Sleep(25 * time.Millisecond)
	if err := os.Rename(filepath.Join(h.root, "match-02.mp4"), filepath.Join(h.root, "renamed.mp4")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"match-01.mp4", "renamed.mp4"} {
		now := time.Now()
		if err := os.Chtimes(filepath.Join(h.root, name), now, now); err != nil {
			t.Fatal(err)
		}
	}
	h.add("new.mp4")
	got := map[string]bool{}
	deadline := time.After(12 * time.Second)
	for len(got) < 3 {
		select {
		case in := <-seen:
			got[in.Name] = in.StoppedAtMs > 0
		case <-deadline:
			t.Fatal("expected two history changes and one new stop", got)
		}
	}
	if got["renamed.mp4"] || got["match-01.mp4"] || !got["new.mp4"] {
		t.Fatal("wrong automatic delivery eligibility", got)
	}
}

func TestRecordingsConcurrentAnalyzeAndRead(t *testing.T) {
	h := newOfflineTest(t)
	source := h.add("private/B.mp4")
	media, err := os.ReadFile(source)
	if err != nil {
		t.Fatal(err)
	}
	seen := make(chan offlineInput, 16)
	release := make(chan struct{})
	h.launch(func(ctx context.Context, in offlineInput, progress func(string, int)) (offlineResult, error) {
		seen <- in
		progress("analyzing", 55)
		select {
		case <-ctx.Done():
			return offlineResult{}, ctx.Err()
		case <-release:
			return offlineResult{Status: "ready", Count: 3, Duration: 60}, nil
		}
	})
	srv := &Server{cfg: Config{Token: "tok-143"}, listenAddr: DefaultAddr, scopes: h.scopes, offline: h.queue}
	routes := srv.Handler()
	const tasks = "/local-api/recordings"
	get := doReq(t, routes, "GET", tasks, nil, nil)
	var state recordingView
	if get.Code != 200 || json.Unmarshal(get.Body.Bytes(), &state) != nil || len(state.Jobs) != 1 || state.WatchRevision == 0 ||
		strings.Contains(get.Body.String(), "private") || strings.Contains(get.Body.String(), h.root) || strings.Contains(get.Body.String(), "relPath") {
		t.Fatalf("unexpected history response %d %s", get.Code, get.Body)
	}
	id := state.Jobs[0].ID
	post := []byte(fmt.Sprintf(`{"action":"analyze","id":%q,"watchRevision":%d}`, id, state.WatchRevision))
	orig := []string{"https://www.fpslocalcut.top", "https://review.fpslocalcut.top"}
	access := fmt.Sprintf("%s/%s/source?watchRevision=%d", tasks, id, state.WatchRevision)
	var clients sync.WaitGroup
	for i := 0; i < 12; i++ {
		clients.Add(1)
		go func(origin string) {
			defer clients.Done()
			resp := doReq(t, routes, "POST", tasks, post, map[string]string{"Origin": origin})
			if resp.Code != 200 || !strings.Contains(resp.Body.String(), id) {
				t.Errorf("analyze from %s: %d %s", origin, resp.Code, resp.Body)
			}
			part := doReq(t, routes, "GET", access, nil, map[string]string{"Origin": origin, "Range": "bytes=1200-1855"})
			if part.Code != 206 || !bytes.Equal(part.Body.Bytes(), media[1200:1856]) {
				t.Errorf("range from %s: %d", origin, part.Code)
			}
		}(orig[i%2])
	}
	clients.Wait()
	h.wait(func(s offlineStatus) bool { return s.Jobs[0].Percent == 55 })
	if len(seen) != 1 {
		t.Fatalf("concurrent workers: %d", len(seen))
	}
	in := <-seen
	if in.StoppedAtMs != 0 || in.WatchRevision != state.WatchRevision || in.ID != id || !in.Valid() {
		t.Fatal("wrong recording version or history marked for automatic upload")
	}
	close(release)
	h.wait(func(s offlineStatus) bool { return s.Jobs[0].Status == "ready" })
	for _, origin := range orig {
		read := doReq(t, routes, "POST", tasks, post, map[string]string{"Origin": origin})
		if read.Code != 200 || !strings.Contains(read.Body.String(), `"status":"ready"`) {
			t.Fatalf("repeated analyze: %d %s", read.Code, read.Body)
		}
	}
	if len(seen) != 0 {
		t.Fatal("repeated inference after success")
	}
	for _, tc := range []struct {
		method, url, body string
		headers           map[string]string
		status            int
	}{
		{"GET", access + "&token=tok-143", "", map[string]string{"X-Helper-Token": ""}, 401},
		{"GET", tasks, "", map[string]string{"Origin": ""}, 403},
		{"GET", access, "", map[string]string{"Origin": "https://untrusted.invalid"}, 403},
		{"GET", access + "&watchRevision=1", "", nil, 400},
		{"GET", tasks + "/" + id + "/source?watchRevision=0", "", nil, 400},
		{"GET", tasks + "/" + id + "/source?watchRevision=12345", "", nil, 409},
		{"GET", tasks + "/" + EncodeRelPathToken("private/B.mp4") + "/source?watchRevision=1", "", nil, 409},
		{"POST", tasks, `{"action":"analyze","watchRevision":1,"path":"/"}`, nil, 400},
		{"POST", tasks, `{"action":"analyze","id":"unknown","watchRevision":1}`, nil, 409},
		{"POST", tasks, `{"action":"pause","watchRevision":2}`, nil, 409},
		{"POST", tasks, `{"action":"upload","watchRevision":1}`, nil, 400},
	} {
		res := doReq(t, routes, tc.method, tc.url, []byte(tc.body), tc.headers)
		if res.Code != tc.status {
			t.Errorf("%s %s %s got %d want %d", tc.method, tc.url, tc.body, res.Code, tc.status)
		}
	}
	if err := os.Rename(source, source+".moved"); err != nil {
		t.Fatal(err)
	}
	if read := doReq(t, routes, "GET", access, nil, nil); read.Code != 409 || in.Valid() {
		t.Fatal("missing source remained readable")
	}
	if s := h.queue.TrayStatus(); s.Jobs[0].Status != "unavailable" {
		t.Fatal("missing status absent", s)
	}
}

func TestRecordingsContinuousStopsAndPause(t *testing.T) {
	h := newOfflineTest(t)
	seen := make(chan offlineInput, 8)
	release := make(chan struct{})
	h.launch(func(ctx context.Context, in offlineInput, report func(string, int)) (offlineResult, error) {
		seen <- in
		if in.Name == "A.mp4" {
			report("analyzing", 12)
			select {
			case <-release:
			case <-ctx.Done():
				return offlineResult{}, ctx.Err()
			}
		}
		return offlineResult{Status: "empty", Duration: 60}, nil
	})
	time.Sleep(5 * time.Millisecond)
	for _, name := range []string{"A.mp4", "B.mp4", "C.mp4"} {
		h.addFixture(name, name)
	}
	h.wait(func(s offlineStatus) bool { return len(s.Jobs) == 3 && len(seen) > 0 })
	if err := h.queue.Pause(); err != nil {
		t.Fatal(err)
	}
	h.add("while-paused.mp4")
	close(release)
	h.wait(func(s offlineStatus) bool {
		if !s.Paused || len(s.Jobs) != 3 {
			return false
		}
		for _, job := range s.Jobs {
			if job.Status != "empty" || job.Duration != 60 {
				return false
			}
		}
		return true
	})
	names := map[string]int{}
	for len(seen) > 0 {
		in := <-seen
		names[in.Name]++
		if in.StoppedAtMs != in.ModTimeMs || in.StoppedAtMs <= 0 || in.StoppedAtMs >= in.CompletedAt || !in.Valid() {
			t.Fatalf("stop evidence lost or derived from the queue time: %+v", in)
		}
		t.Logf("live %s stop=%d queued=%d id=%s", in.Name, in.StoppedAtMs, in.CompletedAt, in.ID)
	}
	if len(names) != 3 || names["A.mp4"] != 1 || names["B.mp4"] != 1 || names["C.mp4"] != 1 {
		t.Fatal("lost or duplicated live recording", names)
	}
	if err := h.queue.Resume(); err != nil {
		t.Fatal(err)
	}
	done := h.wait(func(s offlineStatus) bool { return len(s.Jobs) == 4 && s.Jobs[3].Status == "empty" })
	if len(seen) != 1 {
		t.Fatal("resume lost a recording")
	}
	if in := <-seen; in.Name != "while-paused.mp4" || in.StoppedAtMs != 0 {
		t.Fatal("pause interval recording was eligible for automatic upload")
	}
	raw, err := os.ReadFile(h.queue.path)
	if err != nil || bytes.Contains(bytes.ToLower(raw), []byte("stoppedat")) {
		t.Fatal("automatic upload eligibility persisted", err)
	}
	h.launch(offlineNeverRun(t))
	for _, job := range done.Jobs {
		in, err := h.queue.Recording(job.ID, done.WatchRevision)
		if err != nil || in.StoppedAtMs != 0 || !in.Valid() {
			t.Fatal("invalid restart eligibility", job.Name, err)
		}
	}
}

func TestRecordingsSameMetadataReplacement(t *testing.T) {
	for _, change := range []string{"different-file", "same-file-middle", "same-file-start", "same-file-end"} {
		t.Run(change, func(t *testing.T) {
			h := newOfflineTest(t)
			path := h.add("same.mp4")
			h.launch(offlineNeverRun(t))
			snapshot := h.queue.TrayStatus()
			if len(snapshot.Jobs) != 1 {
				t.Fatal("missing history", snapshot)
			}
			id := snapshot.Jobs[0].ID
			in, err := h.queue.Recording(id, snapshot.WatchRevision)
			if err != nil || !in.Valid() {
				t.Fatal("invalid baseline", err)
			}
			// Windows may resolve the identity in os.Stat lazily, after replacement.
			file, err := os.Open(path)
			if err != nil {
				t.Fatal(err)
			}
			before, err := file.Stat()
			file.Close()
			if err != nil {
				t.Fatal(err)
			}
			if change == "different-file" {
				if err := os.Rename(path, path+".replaced"); err != nil {
					t.Fatal(err)
				}
				h.add("same.mp4")
			} else {
				// Corrupt one byte of a private copy, never the fixture.
				offset := map[string]int64{"same-file-middle": before.Size() / 2, "same-file-start": 0, "same-file-end": before.Size() - 1}[change]
				f, err := os.OpenFile(path, os.O_RDWR, 0)
				if err != nil {
					t.Fatal(err)
				}
				var one [1]byte
				if _, err := f.ReadAt(one[:], offset); err != nil {
					t.Fatal(err)
				}
				one[0] ^= 1
				if _, err := f.WriteAt(one[:], offset); err != nil {
					t.Fatal(err)
				}
				if err := f.Close(); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.Chtimes(path, before.ModTime(), before.ModTime()); err != nil {
				t.Fatal(err)
			}
			after, err := os.Stat(path)
			if err != nil || after.Size() != before.Size() || after.ModTime().UnixMilli() != before.ModTime().UnixMilli() || os.SameFile(before, after) != (change != "different-file") {
				t.Fatal("invalid substitution setup", err)
			}
			if in.Valid() {
				t.Fatal("stale input remained usable")
			}
			if change == "different-file" || change == "same-file-middle" {
				h.wait(func(s offlineStatus) bool { return len(s.Jobs) == 1 && s.Jobs[0].Status == "unavailable" })
			}
			srv := &Server{cfg: Config{Token: "tok-143"}, listenAddr: DefaultAddr, scopes: h.scopes, offline: h.queue}
			url := fmt.Sprintf("/local-api/recordings/%s/source?watchRevision=%d", id, snapshot.WatchRevision)
			for _, origin := range []string{"https://www.fpslocalcut.top", "https://review.fpslocalcut.top"} {
				resp := doReq(t, srv.Handler(), "GET", url, nil, map[string]string{"Origin": origin, "Range": "bytes=0-127"})
				if resp.Code != 409 || !strings.Contains(resp.Body.String(), "原录像不可用") {
					t.Fatalf("stale source %s: %d %s", origin, resp.Code, resp.Body)
				}
			}
			if s := h.queue.TrayStatus(); len(s.Jobs) != 1 || s.Jobs[0].Status != "unavailable" {
				t.Fatal("stale source retained", s)
			}
		})
	}
}
