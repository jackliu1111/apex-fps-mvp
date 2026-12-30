package helper

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

const testControl = "local-identity-control-test-0123456789"
const stageSource = "../../../tests/fixtures/recordings-v1/B.mp4"

type stageTest struct {
	t              *testing.T
	cfg            Config
	s              *Server
	h              http.Handler
	origin, source string
	info           os.FileInfo
	file           []byte
	key            stageKey
}

func newStageTest(t *testing.T) *stageTest {
	t.Helper()
	file, err := os.ReadFile(stageSource)
	if err != nil {
		t.Fatal(err)
	}
	f := &stageTest{
		t: t, origin: "http://127.0.0.1:8793", file: file, source: filepath.Join(t.TempDir(), "B.mp4"),
		cfg: Config{Token: "tok-143", ConfigPath: filepath.Join(t.TempDir(), "config.json"), RoomCacheDir: t.TempDir(), ExportDir: t.TempDir()},
		key: stageKey{RecordingID: "recording_1", WatchRevision: 3, RequestedRange: stageRange{1, 59}, TrackIndex: 0, ExportMode: "copy"},
	}
	if err = os.WriteFile(f.source, f.file, 0600); err != nil {
		t.Fatal(err)
	}
	if f.info, err = os.Stat(f.source); err != nil {
		t.Fatal(err)
	}
	f.start()
	t.Cleanup(func() {
		if f.s != nil {
			f.s.Close()
		}
	})
	return f
}

func (f *stageTest) start() {
	f.t.Helper()
	if f.s != nil {
		f.s.Close()
	}
	s, err := NewServer(f.cfg)
	if err != nil {
		f.t.Fatal(err)
	}
	if s.staging == nil {
		s.Close()
		f.t.Fatal("missing staging")
	}
	s.staging.valid = func(id string, revision uint64) bool {
		info, err := os.Stat(f.source)
		return err == nil && os.SameFile(info, f.info) && info.Size() == f.info.Size() && info.ModTime().Equal(f.info.ModTime()) && id == f.key.RecordingID && revision == f.key.WatchRevision
	}
	f.s = s
	f.h = s.Handler()
}

func (f *stageTest) call(method, path string, body any, status int, out any) {
	f.t.Helper()
	data, ok := body.([]byte)
	if !ok && body != nil {
		var err error
		data, err = json.Marshal(body)
		if err != nil {
			f.t.Fatal(err)
		}
	}
	r := doReq(f.t, f.h, method, stagingPath+path, data, map[string]string{"Origin": f.origin})
	if r.Code != status {
		f.t.Fatalf("%s %s = %d, wanted %d; %s", method, path, r.Code, status, r.Body.String())
	}
	if out != nil {
		if err := json.Unmarshal(r.Body.Bytes(), out); err != nil {
			f.t.Fatalf("%s: %v", path, err)
		}
	}
}

func (f *stageTest) begin(req stageWriteRequest) string {
	f.t.Helper()
	var response struct{ ID string }
	f.call("POST", "/writes", req, 201, &response)
	if !stageID.MatchString(response.ID) {
		f.t.Fatalf("bad session %q", response.ID)
	}
	return response.ID
}

func (f *stageTest) media() stageMedia {
	return stageMedia{Size: int64(len(f.file)), ActualRange: stageRange{0, 60}, Width: 320, Height: 180, FrameRate: 30}
}

func (f *stageTest) write(req stageWriteRequest) stageArtifact {
	f.t.Helper()
	id := f.begin(req)
	// Write the header last, as a seekable MP4 muxer does.
	for i := 100; i < len(f.file); i += uploadChunkSize {
		f.call("PUT", "/writes/"+id+"?offset="+strconv.Itoa(i), f.file[i:min(len(f.file), i+uploadChunkSize)], 200, nil)
	}
	f.call("PUT", "/writes/"+id+"?offset=0", f.file[:100], 200, nil)
	var artifact stageArtifact
	f.call("POST", "/writes/"+id+"/commit", f.media(), 200, &artifact)
	if artifact.ID != id || artifact.stageKey != req.stageKey || artifact.stageMedia != f.media() || artifact.Saved != (req.Scope == stageSaved) || artifact.Scope != req.Scope {
		f.t.Fatalf("wrong result %+v", artifact)
	}
	return artifact
}

func (f *stageTest) lookup(key stageKey, wantID string) {
	f.t.Helper()
	var result struct{ Artifact *stageArtifact }
	f.call("POST", "/lookup", key, 200, &result)
	if wantID == "" && result.Artifact != nil || wantID != "" && (result.Artifact == nil || result.Artifact.ID != wantID) {
		f.t.Fatalf("lookup %+v: %+v, want %q", key, result.Artifact, wantID)
	}
}

func (f *stageTest) assertFile(path string) {
	f.t.Helper()
	data, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(data, f.file) {
		f.t.Fatalf("file changed: %s, %v", path, err)
	}
}

func TestStagingReuseSaveAndRecovery(t *testing.T) {
	f := newStageTest(t)
	req := stageWriteRequest{f.key, stagePrivate, "B.mp4"}
	f.lookup(f.key, "")
	a := f.write(req)
	if a.Fingerprint != singleChunkFingerprint(t, f.file) {
		t.Fatalf("B.mp4 fingerprint %q", a.Fingerprint)
	}
	f.lookup(f.key, a.ID)
	if files, err := os.ReadDir(f.cfg.ExportDir); err != nil || len(files) != 0 {
		t.Fatal("staging created a saved file")
	}
	for _, field := range []string{"range", "track", "mode"} {
		key := f.key
		switch field {
		case "range":
			key.RequestedRange.Start += 0.001
		case "track":
			key.TrackIndex++
		case "mode":
			key.ExportMode = "transcode"
		}
		f.lookup(key, "")
	}
	rangeResponse := doReq(t, f.h, "GET", stagingPath+"/files/"+a.ID, nil, map[string]string{"Range": "bytes=5-103"})
	if rangeResponse.Code != 206 || !bytes.Equal(rangeResponse.Body.Bytes(), f.file[5:104]) {
		t.Fatal("bad read range")
	}
	var saved stageArtifact
	f.call("POST", "/files/"+a.ID+"/save", map[string]string{"name": "saved.mp4"}, 200, &saved)
	if saved.ID == a.ID || !saved.Saved || saved.Fingerprint != a.Fingerprint {
		t.Fatal("did not save the exact staged file")
	}
	f.assertFile(filepath.Join(f.cfg.ExportDir, "saved.mp4"))
	f.lookup(f.key, saved.ID)
	f.start()
	f.lookup(f.key, saved.ID)
	before, err := os.Stat(filepath.Join(f.cfg.ExportDir, "saved.mp4"))
	if err != nil {
		t.Fatal(err)
	}
	// Use a different catalog recording to replace the saved file.
	other, err := os.ReadFile("../../../tests/fixtures/recordings-v1/A.mp4")
	if err != nil {
		t.Fatal(err)
	}
	file, err := os.OpenFile(filepath.Join(f.cfg.ExportDir, "saved.mp4"), os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = file.WriteAt(other[200:1200], 200); err != nil {
		t.Fatal(err)
	}
	if err = file.Close(); err != nil {
		t.Fatal(err)
	}
	if err = os.Chtimes(file.Name(), before.ModTime(), before.ModTime()); err != nil {
		t.Fatal(err)
	}
	f.lookup(f.key, a.ID)
	mode := f.key
	mode.ExportMode = "transcode"
	fallback := f.write(stageWriteRequest{mode, stageSaved, "fallback.mp4"})
	mode.ExportMode = "auto"
	f.lookup(mode, fallback.ID)
	f.lookup(f.key, a.ID)
	if n := f.s.ClearIdleCache(); n != 1 {
		t.Fatalf("removed %d, want 1", n)
	}
	f.assertFile(filepath.Join(f.cfg.ExportDir, "fallback.mp4"))
	if _, err = os.Stat(file.Name()); err != nil {
		t.Fatal("manual cleanup touched saved file")
	}
	f.assertFile(f.source)
	f.lookup(f.key, "")
	f.lookup(mode, fallback.ID)
}

func TestStagingInterruptedWriteQuotaAndSourceLoss(t *testing.T) {
	f := newStageTest(t)
	req := stageWriteRequest{f.key, stagePrivate, "B.mp4"}
	id := f.begin(req)
	f.call("PUT", "/writes/"+id+"?offset=1", f.file[1:], 200, nil)
	var refused apiError
	f.call("POST", "/writes/"+id+"/commit", f.media(), 422, &refused)
	if !refused.WriteClosed || refused.Code != "incomplete" {
		t.Fatal("incomplete commit must consume the write", refused)
	}
	f.call("GET", "/files/"+id, nil, 404, nil)
	f.lookup(f.key, "")
	id = f.begin(req)
	var invalid, quota apiError
	f.call("POST", "/writes/"+id+"/commit", []byte("{"), 400, &invalid)
	if invalid.WriteClosed {
		t.Fatal("malformed request left the write open")
	}
	f.call("PUT", "/writes/"+id+"?offset=2000000000", f.file[:1], 507, &quota)
	if !quota.WriteClosed {
		t.Fatal("quota failure did not report the closed write")
	}
	f.call("GET", "/files/"+id, nil, 404, nil)
	id = f.begin(req)
	f.call("PUT", "/writes/"+id+"?offset=0", f.file[:100], 200, nil)
	f.call("DELETE", "/writes/"+id, nil, 200, nil)
	if f.s.staging.used != 0 {
		t.Fatal("aborted write leaked space")
	}
	a := f.write(req)
	id = f.begin(stageWriteRequest{f.key, stageSaved, "cancelled.mp4"})
	f.call("PUT", "/writes/"+id+"?offset=0", f.file, 200, nil)
	if err := os.Remove(f.source); err != nil {
		t.Fatal(err)
	}
	f.call("POST", "/writes/"+id+"/commit", f.media(), 410, nil)
	f.call("GET", "/files/"+a.ID, nil, 410, nil)
	f.call("POST", "/lookup", f.key, 410, nil)
	f.call("POST", "/files/"+a.ID+"/save", map[string]string{"name": "B.mp4"}, 410, nil)
	f.call("POST", "/deliveries", deliveryRequest{ArtifactID: a.ID, OperationID: "lost", ingestTarget: ingestTarget{Origin: f.origin, RoomID: "test", Name: "sender", Pass: "x"}}, 410, nil)
	if files, err := os.ReadDir(f.cfg.ExportDir); err != nil || len(files) != 0 {
		t.Fatal("incomplete output published")
	}
}

func TestStagingNoPublishBeforeClose(t *testing.T) {
	f := newStageTest(t)
	req := stageWriteRequest{f.key, stageSaved, "B.mp4"}
	id := f.begin(req)
	f.call("PUT", "/writes/"+id+"?offset=0", f.file, 200, nil)
	f.lookup(f.key, "")
	f.s.staging.mu.Lock()
	w := f.s.staging.writes[id]
	f.s.staging.mu.Unlock()
	if err := w.file.Close(); err != nil {
		t.Fatal(err)
	}
	f.call("POST", "/writes/"+id+"/commit", f.media(), 500, nil)
	f.lookup(f.key, "")
	if _, err := os.Stat(filepath.Join(f.cfg.ExportDir, "B.mp4")); !os.IsNotExist(err) {
		t.Fatal("failed output was saved")
	}
	target := filepath.Join(f.cfg.ExportDir, "B.mp4")
	if err := os.WriteFile(target, f.file, 0600); err != nil {
		t.Fatal(err)
	}
	f.call("POST", "/writes", req, 409, nil)
	f.assertFile(target)
}

func TestStagingLeaseAndMarkedExpiry(t *testing.T) {
	f := newStageTest(t)
	req := stageWriteRequest{f.key, stagePrivate, "B.mp4"}
	a := f.write(req)
	area := f.s.staging
	e, err := area.acquire(a.ID)
	if err != nil {
		t.Fatal(err)
	}
	if n := area.sweep(time.Now().Add(time.Hour), true); n != 0 {
		t.Fatal("removed a leased clip")
	}
	area.release(e)
	if n := area.sweep(time.Now().Add(9*time.Minute), false); n != 0 {
		t.Fatal("expired too early")
	}
	keep := filepath.Join(area.dir, "user.mp4")
	if err := os.WriteFile(keep, f.file, 0600); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-11 * time.Minute)
	if err = os.Chtimes(area.path(a.ID, ".json"), old, old); err != nil {
		t.Fatal(err)
	}
	f.start()
	f.lookup(f.key, "")
	if _, err = os.Stat(area.path(a.ID, ".mp4")); !os.IsNotExist(err) {
		t.Fatal("stale clip survived restart")
	}
	f.assertFile(keep)
	f.assertFile(f.source)
	req.Scope, req.Name = stageSaved, "keep.mp4"
	f.write(req)
	f.s.ClearIdleCache()
	f.assertFile(filepath.Join(f.cfg.ExportDir, "keep.mp4"))
}

func TestStagingOriginAndWorkerRestrictions(t *testing.T) {
	f := newStageTest(t)
	body, _ := json.Marshal(stageWriteRequest{f.key, stagePrivate, "B.mp4"})
	for _, row := range []struct {
		origin, token string
		want          int
	}{
		{"", "tok-143", 403}, {"https://invalid.example", "tok-143", 403}, {f.origin, "", 401},
	} {
		r := doReq(t, f.h, "POST", stagingPath+"/writes?token=tok-143", body, map[string]string{"Origin": row.origin, "X-Helper-Token": row.token})
		if r.Code != row.want {
			t.Fatalf("access: %d", r.Code)
		}
	}
	req := stageWriteRequest{f.key, stagePrivate, "../B.mp4"}
	f.call("POST", "/writes", req, 403, nil)
	req.Name = "B.mp4"
	id := f.begin(req)
	f.origin = "http://127.0.0.1:8799"
	f.call("DELETE", "/writes/"+id, nil, 404, nil)
	allowed := true
	f.h = f.s.staging.workerHandler(f.key.RecordingID, f.key.WatchRevision, func() bool { return allowed })
	f.call("DELETE", "/writes/"+id, nil, 404, nil)
	f.call("POST", "/deliveries", nil, 404, nil)
	f.call("GET", "/claims?roomId=a", nil, 404, nil)
	req.Scope = stageSaved
	f.call("POST", "/writes", req, 403, nil)
	req.Scope = stagePrivate
	req.WatchRevision++
	f.call("POST", "/writes", req, 400, nil)
	req.WatchRevision--
	a := f.write(req)
	allowed = false
	f.call("GET", "/files/"+a.ID, nil, 410, nil)
}

func TestStagingMarkerAndSymlinkSafety(t *testing.T) {
	f := newStageTest(t)
	a := f.write(stageWriteRequest{f.key, stagePrivate, "B.mp4"})
	area := f.s.staging
	if err := os.Remove(area.path(a.ID, ".mp4")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(f.source, area.path(a.ID, ".mp4")); err == nil {
		f.call("GET", "/files/"+a.ID, nil, 404, nil)
		f.s.ClearIdleCache()
		f.assertFile(f.source)
	}
	if err := os.Remove(filepath.Join(area.dir, stageMarker)); err != nil {
		t.Fatal(err)
	}
	f.call("POST", "/writes", stageWriteRequest{f.key, stagePrivate, "B.mp4"}, 400, nil)
}

func (f *stageTest) wait(id string, state uploadState) deliveryView {
	f.t.Helper()
	var last deliveryView
	for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		var ok bool
		last, ok = f.s.staging.delivery(id)
		if ok && last.State == state {
			return last
		}
		if last.State.terminal() {
			break
		}
	}
	f.t.Fatalf("want %s, last %+v", state, last)
	return last
}

func relayResponse(w http.ResponseWriter, status int, value any) {
	w.WriteHeader(status)
	if value != nil {
		_ = json.NewEncoder(w).Encode(value)
	}
}

func (f *stageTest) relay(handler http.HandlerFunc) ingestTarget {
	t := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/rooms/room1/viewer-check" {
			w.WriteHeader(404)
			return
		}
		if r.URL.Path == "/api/rooms/room1/ingest" {
			var body struct {
				Name, Pass string
				Assistant  bool
			}
			if json.NewDecoder(r.Body).Decode(&body) != nil || !body.Assistant || body.Name != "朋友" || body.Pass != "local-password" {
				w.WriteHeader(403)
				return
			}
			relayResponse(w, 201, map[string]string{"room": "room1", "pass": body.Pass, "token": "private_ingest", "claimToken": "private_claim"})
			return
		}
		if r.Header.Get("Authorization") != "Bearer private_ingest" {
			w.WriteHeader(401)
			return
		}
		switch r.URL.Path {
		case "/api/rooms/room1/leave", "/api/rooms/room1/ingest/pulse":
			w.WriteHeader(204)
		default:
			handler(w, r)
		}
	}))
	f.t.Cleanup(t.Close)
	return ingestTarget{Control: testControl, Origin: t.URL, RoomID: "room1", Name: "朋友", Pass: "local-password"}
}

func (f *stageTest) clip(w http.ResponseWriter, id string) {
	relayResponse(w, 201, ingestClip{ID: id, Size: int64(len(f.file)), ChunkSize: uploadChunkSize, Ready: make([]bool, (len(f.file)+uploadChunkSize-1)/uploadChunkSize)})
}

func readBody(r *http.Request) []byte {
	v, _ := io.ReadAll(r.Body)
	return v
}

func TestStagingReselectOutputDuringSave(t *testing.T) {
	f := newStageTest(t)
	id := f.begin(stageWriteRequest{f.key, stageSaved, "chosen.mp4"})
	f.call("PUT", "/writes/"+id+"?offset=0", f.file, 200, nil)
	if _, err := f.s.setScope(ScopeExport, f.cfg.ExportDir); err != nil {
		t.Fatal(err)
	}
	var artifact stageArtifact
	f.call("POST", "/writes/"+id+"/commit", f.media(), 200, &artifact)
	got, err := os.ReadFile(filepath.Join(f.cfg.ExportDir, artifact.Name))
	if err != nil || !artifact.Saved || !bytes.Equal(got, f.file) {
		t.Fatalf("selection interrupted the active save: %v", err)
	}
}

func TestOutputDirectoryRenamedDuringWrite(t *testing.T) {
	for _, action := range []string{"commit", "abort", "write", "legacy-commit", "legacy-abort"} {
		t.Run(action, func(t *testing.T) {
			f := newStageTest(t)
			var url string
			legacy := action == "legacy-commit" || action == "legacy-abort"
			if legacy {
				r := doReq(t, f.h, "POST", "/local-api/writes", []byte(`{"scope":"export","name":"chosen.mp4"}`), nil)
				var session struct{ ID string }
				if r.Code != 201 || json.Unmarshal(r.Body.Bytes(), &session) != nil || session.ID == "" {
					t.Fatalf("create legacy session: %d %s", r.Code, r.Body.String())
				}
				url = "/local-api/writes/" + session.ID
				if w := doReq(t, f.h, "PUT", url+"?offset=0", f.file, nil); w.Code != 200 {
					t.Fatalf("write legacy session: %d %s", w.Code, w.Body.String())
				}
			} else {
				url = "/writes/" + f.begin(stageWriteRequest{f.key, stageSaved, "chosen.mp4"})
				f.call("PUT", url+"?offset=0", f.file, 200, nil)
			}
			out, moved := f.cfg.ExportDir, filepath.Join(t.TempDir(), "Moved")
			files, err := os.ReadDir(out)
			if err != nil || len(files) != 1 || !IsInternalTempName(files[0].Name()) {
				t.Fatalf("staged output: %v %v", files, err)
			}
			name := files[0].Name()
			status, code := 403, "scope_read_only"
			if err := os.Rename(out, moved); err != nil {
				// On Windows the directory handle itself can prevent renaming.
				// Change the grant instead and verify the lock goes away on close.
				if runtime.GOOS != "windows" || !(os.IsPermission(err) || errors.Is(err, syscall.Errno(32))) {
					t.Fatal(err)
				}
				t.Logf("rename blocked by Windows, changing the output grant: %v", err)
				out, moved = t.TempDir(), out
				if _, err := f.s.setScope(ScopeExport, out); err != nil {
					t.Fatal(err)
				}
				status, code = 400, "invalid_directory"
			} else if err := os.Mkdir(out, 0700); err != nil {
				t.Fatal(err)
			}
			userFiles := []string{filepath.Join(out, name), filepath.Join(out, "chosen.mp4"), filepath.Join(moved, "chosen.mp4")}
			for _, path := range userFiles {
				if err := os.WriteFile(path, f.file, 0600); err != nil {
					t.Fatal(err)
				}
			}
			var failure apiError
			switch action {
			case "commit":
				f.call("POST", url+"/commit", f.media(), status, &failure)
			case "write":
				f.call("PUT", url+"?offset=0", f.file, status, &failure)
			case "abort":
				f.call("DELETE", url, nil, 200, nil)
			case "legacy-commit":
				if r := doReq(t, f.h, "POST", url+"/commit", nil, nil); r.Code != 403 {
					t.Fatalf("changed directory: %d %s", r.Code, r.Body.String())
				}
			case "legacy-abort":
				if r := doReq(t, f.h, "DELETE", url, nil, nil); r.Code != 200 {
					t.Fatalf("abort: %d %s", r.Code, r.Body.String())
				}
			}
			if (action == "write" || action == "commit") && (!failure.WriteClosed || failure.Code != code) {
				t.Fatalf("not a closed, reselectable directory error: %+v", failure)
			}
			if _, err := os.Lstat(filepath.Join(moved, name)); !os.IsNotExist(err) {
				t.Fatalf("temporary file left in renamed folder: %v", err)
			}
			for _, path := range userFiles {
				f.assertFile(path)
			}
			if err := os.Rename(moved, filepath.Join(t.TempDir(), "Closed")); err != nil {
				t.Fatalf("directory still locked after %s: %v", action, err)
			}
			f.lookup(f.key, "")
		})
	}
}

func denyCleanup(t *testing.T, out string) {
	t.Helper()
	if err := os.Chmod(out, 0500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(out, 0700) })
	if check, err := os.CreateTemp(out, "permission-check-*"); err == nil {
		check.Close()
		t.Skip("directory is writable despite mode bits")
	}
}

func TestStagingCleanupDenied(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires POSIX directory permissions")
	}
	for _, op := range []string{"abort", "conflict", "incomplete"} {
		t.Run(op, func(t *testing.T) {
			f := newStageTest(t)
			id := f.begin(stageWriteRequest{f.key, stageSaved, "chosen.mp4"})
			url, out := "/writes/"+id, f.cfg.ExportDir
			f.call("PUT", url+"?offset=0", f.file, 200, nil)
			media := f.media()
			original := ""
			target := filepath.Join(out, "chosen.mp4")
			if op == "conflict" {
				if err := os.WriteFile(target, f.file, 0600); err != nil {
					t.Fatal(err)
				}
				original = "同名成片已存在"
			}
			if op == "incomplete" {
				media.Size++
				original = errStageIncomplete.Error()
			}
			denyCleanup(t, out)
			var failure apiError
			if op == "abort" {
				f.call("DELETE", url, nil, 500, &failure)
			} else {
				f.call("POST", url+"/commit", media, 500, &failure)
			}
			temp := tempFilePrefix + id + tempFileSuffix
			f.assertFile(filepath.Join(out, temp))
			if op == "conflict" {
				f.assertFile(target)
			}
			if !failure.WriteClosed || failure.Code != "cleanup_failed" ||
				!strings.Contains(failure.Error, original) || !strings.Contains(failure.Error, "清理") ||
				!strings.Contains(failure.Error, "「"+filepath.Base(out)+"」") ||
				!strings.Contains(failure.Error, temp) || strings.Contains(failure.Error, "chosen.mp4") ||
				strings.Contains(failure.Error, out) || strings.Contains(failure.Error, f.cfg.Token) {
				t.Fatalf("unexpected cleanup status: %+v", failure)
			}
			f.call("DELETE", url, nil, 404, nil)
			f.lookup(f.key, "")
		})
	}
}

func TestStagingJointQuotaWithRoomCache(t *testing.T) {
	f := newStageTest(t)
	f.cfg.RoomCacheMaxBytes = MinRoomCacheMaxBytes // 1 MiB shared budget
	f.start()

	// Fill 768 KiB of the 1 MiB shared budget with RoomCache.
	const cachedSize = 768 * 1024
	if _, err := f.s.cache.Open("roomQ", "clipQ", "q.mp4", cachedSize, cachedSize, 1); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.cache.WriteChunk("roomQ", "clipQ", 0, bytes.NewReader(bytes.Repeat([]byte{0x11}, cachedSize))); err != nil {
		t.Fatal(err)
	}

	// Staging a file that exceeds the remaining 256 KiB must fail with 507 even though len(f.file) < 1 MiB.
	if int64(len(f.file)) <= MinRoomCacheMaxBytes-cachedSize || int64(len(f.file)) >= MinRoomCacheMaxBytes {
		t.Fatalf("unexpected fixture size %d for 1 MiB joint quota test", len(f.file))
	}
	id := f.begin(stageWriteRequest{f.key, stagePrivate, "B.mp4"})
	var quota apiError
	f.call("PUT", "/writes/"+id+"?offset=0", f.file, 507, &quota)
	if !quota.WriteClosed || quota.Code != "cache_quota_exceeded" {
		t.Fatalf("expected joint quota failure, got %+v", quota)
	}

	// Small staging write fitting inside the remaining 256 KiB succeeds.
	id2 := f.begin(stageWriteRequest{f.key, stagePrivate, "small.mp4"})
	f.call("PUT", "/writes/"+id2+"?offset=0", f.file[:128*1024], 200, nil)
	f.call("DELETE", "/writes/"+id2, nil, 200, nil)
}
