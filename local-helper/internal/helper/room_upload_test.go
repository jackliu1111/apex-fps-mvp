package helper

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

const (
	jobsURL         = "/local-api/room-uploads"
	relayPath       = "/review/api/rooms/friends/clips/clip1/handoff"
	testTicket      = "up_0123456789abcde0123456789abcde0123456789abc"
	testFingerprint = "25f5cac501cb0507e7cd5e9be5946a1d63772ea3cd4a33e8afd04986e7d9057b"
	demoFingerprint = "779821188248696b091e7ce0408bc55a5d142b2579625e34491ceba524c6d3ed"
)

type receivedJob struct {
	ID, Room, Clip, Name, OperationID, State, Error string
	Size, Sent                                      int64
}

type uploadTest struct {
	t       *testing.T
	cfg     Config
	root    string
	server  *Server
	h       http.Handler
	origin  string
	args    map[string]any
	expires int64
	file    []byte
}

func startUploadTest(t *testing.T, relay http.HandlerFunc) *uploadTest {
	t.Helper()
	ts := httptest.NewServer(relay)
	t.Cleanup(ts.Close)
	f := &uploadTest{
		t: t, origin: ts.URL, expires: time.Now().Add(6 * time.Hour).UnixMilli(),
		cfg: Config{Token: "tok-143", ConfigPath: filepath.Join(t.TempDir(), "helper.json"), RoomAutoCutDir: t.TempDir()},
	}
	f.root = f.cfg.RoomAutoCutDir
	f.start()
	t.Cleanup(func() { f.stop() })
	return f
}

func (f *uploadTest) stop() {
	if f.server != nil {
		f.server.Close()
		f.server = nil
	}
}

func (f *uploadTest) start() {
	var err error
	f.server, err = NewServer(f.cfg)
	if err != nil {
		f.t.Fatal(err)
	}
	f.h = f.server.Handler()
	f.cfg.RoomAutoCutDir = ""
}

func (f *uploadTest) api(method, path string, body any) *httptest.ResponseRecorder {
	f.t.Helper()
	b, err := json.Marshal(body)
	if err != nil {
		f.t.Fatal(err)
	}
	return doReq(f.t, f.h, method, path, b, map[string]string{"Origin": f.origin})
}

func (f *uploadTest) save(name string, demo bool) {
	f.t.Helper()
	path, fp := "../../../tests/fixtures/recordings-v1/B.mp4", testFingerprint
	if demo {
		path, fp = "../../../site/demo-apex-clip.mp4", demoFingerprint
	}
	data, err := os.ReadFile(path)
	if err != nil {
		f.t.Fatal(err)
	}
	f.file = data
	rec := f.api("POST", "/local-api/writes", map[string]string{
		"scope": "room-auto-cut", "relPath": "ApexLocalCut/today/" + name,
	})
	var staged struct{ ID string }
	if rec.Code != 201 || json.Unmarshal(rec.Body.Bytes(), &staged) != nil {
		f.t.Fatalf("create %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(f.t, f.h, "PUT", "/local-api/writes/"+staged.ID+"?offset=0", data, map[string]string{"Origin": f.origin})
	if rec.Code != 200 {
		f.t.Fatal(rec.Body.String())
	}
	rec = f.api("POST", "/local-api/writes/"+staged.ID+"/commit", nil)
	var saved CommitResult
	if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &saved) != nil {
		f.t.Fatal(rec.Body.String())
	}
	if !saved.RoomUploadReady {
		f.t.Fatal("committed clip was not available for handoff")
	}
	f.args = map[string]any{
		"room": "friends", "clip": "clip1", "operationId": "op_1", "basePath": "/review",
		"name": saved.Name, "size": len(data), "fingerprint": fp, "fileToken": saved.Token,
		"ticket": testTicket, "expiresAt": f.expires, "paused": false, "bytesPerSec": 0,
	}
}

func (f *uploadTest) job(url string, args any) receivedJob {
	f.t.Helper()
	rec := f.api("POST", url, args)
	var job receivedJob
	if (rec.Code != 202 && rec.Code != 200) || json.Unmarshal(rec.Body.Bytes(), &job) != nil || job.ID == "" {
		f.t.Fatalf("POST %s: %d %s", url, rec.Code, rec.Body.String())
	}
	f.checkPrivate(rec.Body.String())
	return job
}

func (f *uploadTest) checkPrivate(body string) {
	f.t.Helper()
	for _, s := range []string{testTicket, "today", filepath.Dir(f.cfg.ConfigPath), "tok-143", "ticket", "fileToken", "ApexLocalCut", "fingerprint"} {
		if strings.Contains(body, s) {
			f.t.Fatal("response exposed private data")
		}
	}
}

func (f *uploadTest) jobs() []receivedJob {
	f.t.Helper()
	rec := f.api("GET", jobsURL, nil)
	f.checkPrivate(rec.Body.String())
	var list struct{ Jobs []receivedJob }
	if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &list) != nil || list.Jobs == nil {
		f.t.Fatalf("GET jobs: %d %s", rec.Code, rec.Body.String())
	}
	return list.Jobs
}

func (f *uploadTest) wait(id, state string) receivedJob {
	f.t.Helper()
	var last []receivedJob
	for deadline := time.Now().Add(15 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		last = f.jobs()
		for _, j := range last {
			if j.ID == id && j.State == state {
				return j
			}
			if j.ID == id && j.State == "failed" {
				f.t.Fatalf("unexpected failed job: %+v", j)
			}
		}
	}
	f.t.Fatalf("no %s job, got %+v", state, last)
	return receivedJob{}
}

func relayState(w http.ResponseWriter, state string, expires int64, ready ...bool) {
	_ = json.NewEncoder(w).Encode(map[string]any{
		"state": state, "ready": ready, "canUpload": state == "active", "chunkSize": 4194304, "expiresAt": expires,
	})
}

func TestRoomUploadHandoffAndRestart(t *testing.T) {
	var claimed, paused, complete atomic.Bool
	var puts atomic.Int32
	var f *uploadTest
	initialized := make(chan struct{})
	f = startUploadTest(t, func(w http.ResponseWriter, r *http.Request) {
		<-initialized
		if r.Header.Get("Authorization") != "Bearer "+testTicket || r.URL.RawQuery != "" {
			t.Error("incorrect authentication")
			w.WriteHeader(403)
			return
		}
		switch r.Method + " " + r.URL.Path {
		case "POST " + relayPath + "/claim":
			var body struct {
				Fingerprint string
				Size        int
				Paused      bool
				ChunkHashes []string
			}
			if json.NewDecoder(r.Body).Decode(&body) != nil || body.Fingerprint != demoFingerprint || body.Size != len(f.file) || !body.Paused ||
				len(body.ChunkHashes) != 2 || body.ChunkHashes[0] != "d22a8f3e03113439d6e258eee0d452cf49d2ae604681bf2b772379547047b334" ||
				body.ChunkHashes[1] != "b2b986428a44752e0bfa00b2787d5685a5fad24c1b7a67596bf4e8c9547beaca" {
				t.Error("claim differs from browser's file fingerprint or pause request")
			}
			paused.Store(true)
			claimed.Store(true)
		case "GET " + relayPath:
		case "POST " + relayPath + "/pause":
			var b struct{ Paused bool }
			if json.NewDecoder(r.Body).Decode(&b) != nil {
				t.Error("invalid pause request")
			}
			paused.Store(b.Paused)
		case "PUT " + relayPath + "/chunks/1":
			got, err := io.ReadAll(r.Body)
			if err != nil || !bytes.Equal(got, f.file[4194304:]) || r.ContentLength != int64(len(got)) || paused.Load() {
				t.Error("unexpected chunk data or paused transfer")
			}
			puts.Add(1)
			complete.Store(true)
			w.WriteHeader(503)
			return
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(404)
			return
		}
		state := "active"
		switch {
		case complete.Load():
			state = "complete"
		case !claimed.Load():
			state = "pending"
		case paused.Load():
			state = "paused"
		}
		relayState(w, state, f.expires, true, complete.Load())
	})
	f.save("fight.mp4", true)
	close(initialized)
	f.args["paused"] = true
	job := f.job(jobsURL, f.args)
	if repeated := f.job(jobsURL, f.args); repeated.ID != job.ID {
		t.Fatal("duplicate handoff")
	}
	if j := f.wait(job.ID, "paused"); j.Sent != 4194304 || j.Size != int64(len(f.file)) || j.Name != "fight.mp4" || j.Room != "friends" || j.Clip != "clip1" || j.OperationID != "op_1" {
		t.Fatalf("bad job %+v", j)
	}
	f.stop()
	f.start()
	f.wait(job.ID, "paused")
	f.job(jobsURL+"/"+job.ID, map[string]string{"action": "resume"})
	if j := f.wait(job.ID, "complete"); j.Sent != int64(len(f.file)) || puts.Load() != 1 || len(f.jobs()) != 1 {
		t.Fatalf("wrong completion %+v, sent %d times", j, puts.Load())
	}
	f.stop()
	f.start()
	if j := f.job(jobsURL, f.args); j.ID != job.ID || j.State != "complete" || puts.Load() != 1 {
		t.Fatal("completion did not survive restart")
	}
}

func TestRoomUploadRejectsUntrustedInputs(t *testing.T) {
	var calls atomic.Int32
	f := startUploadTest(t, func(w http.ResponseWriter, r *http.Request) { calls.Add(1); w.WriteHeader(401) })
	f.save("first.mp4", false)
	rec := f.api("GET", "/local-api/health", nil)
	if !strings.Contains(rec.Body.String(), `"room-upload"`) || !strings.Contains(rec.Body.String(), `"0.6.0"`) {
		t.Fatal("missing capability or version")
	}
	for _, origin := range []string{"", "https://other.example", "http://127.0.0.1?", "https://www.fpslocalcut.top/"} {
		res := doReq(t, f.h, "GET", jobsURL, nil, map[string]string{"Origin": origin})
		if res.Code != 403 {
			t.Errorf("GET from %q returned %d", origin, res.Code)
		}
	}
	if res := doReq(t, f.h, "GET", jobsURL+"?token=tok-143", nil, map[string]string{"X-Helper-Token": "", "Origin": f.origin}); res.Code != 401 {
		t.Errorf("accepted query authentication, %d", res.Code)
	}
	for _, tc := range []struct {
		key   string
		value any
	}{
		{"url", "https://other.example"}, {"basePath", "/review/.."}, {"basePath", "//127.0.0.1:18944/"},
		{"clip", "x?ticket=value"}, {"room", "x/y"}, {"operationId", "../id"},
		{"fileToken", EncodeRelPathToken("raw.mp4")}, {"fileToken", EncodeRelPathToken("ApexLocalCut/../first.mp4")},
		{"name", "/tmp/first.mp4"}, {"name", "other.mp4"}, {"size", 0}, {"ticket", "watcher-token"},
		{"fingerprint", "xyz"}, {"bytesPerSec", -1}, {"expiresAt", time.Now().Add(-time.Second).UnixMilli()},
	} {
		prev, exists := f.args[tc.key]
		f.args[tc.key] = tc.value
		res := f.api("POST", jobsURL, f.args)
		if res.Code < 400 || res.Code >= 500 {
			t.Errorf("accepted invalid %s with %d", tc.key, res.Code)
		}
		f.checkPrivate(res.Body.String())
		if exists {
			f.args[tc.key] = prev
		} else {
			delete(f.args, tc.key)
		}
	}
	f.args["bytesPerSec"] = 1
	if res := f.api("POST", jobsURL, f.args); res.Code != 422 || !strings.Contains(res.Body.String(), "限速") {
		t.Fatal("impossible upload rate reached the relay")
	}
	f.args["bytesPerSec"] = 0
	oldOrigin := f.origin
	f.origin = "http://127.0.0.1:18944"
	if rec := f.api("POST", jobsURL, f.args); rec.Code < 400 {
		t.Error("another origin reused a commit")
	}
	f.origin = oldOrigin
	if len(f.jobs()) != 0 || calls.Load() != 0 {
		t.Fatal("invalid data started a handoff")
	}
}

func TestRoomUploadWaitsForClaimAndFiltersOrigin(t *testing.T) {
	var accepted atomic.Bool
	var attempts atomic.Int32
	expires := time.Now().Add(time.Hour).UnixMilli()
	f := startUploadTest(t, func(w http.ResponseWriter, r *http.Request) {
		if !accepted.Load() {
			attempts.Add(1)
			w.WriteHeader(503)
			return
		}
		if r.Method == "DELETE" {
			w.WriteHeader(204)
			return
		}
		relayState(w, "paused", expires, false)
	})
	f.save("fight.mp4", false)
	f.args["paused"] = true
	job := f.job(jobsURL, f.args)
	for end := time.Now().Add(4 * time.Second); attempts.Load() == 0 && time.Now().Before(end); {
		time.Sleep(10 * time.Millisecond)
	}
	if attempts.Load() == 0 || f.jobs()[0].State != "preparing" {
		t.Fatal("announced ownership before claim")
	}
	accepted.Store(true)
	f.wait(job.ID, "paused")
	origin := f.origin
	f.origin = "http://127.0.0.1:18944"
	if len(f.jobs()) > 0 || f.api("POST", jobsURL+"/"+job.ID, map[string]string{"action": "cancel"}).Code != 404 {
		t.Fatal("exposed another origin's jobs")
	}
	f.origin = origin
	if j := f.job(jobsURL+"/"+job.ID, map[string]string{"action": "cancel"}); j.State != "cancelled" {
		t.Fatalf("not cancelled %+v", j)
	}
}

func TestRoomUploadStoreFull(t *testing.T) {
	var calls atomic.Int32
	f := startUploadTest(t, func(w http.ResponseWriter, r *http.Request) { calls.Add(1); w.WriteHeader(410) })
	f.save("fight.mp4", false)
	f.stop()
	f.cfg.ReplaceFunc = func(src, dst string) error { return syscall.ENOSPC }
	f.start()
	res := f.api("POST", jobsURL, f.args)
	f.checkPrivate(res.Body.String())
	if res.Code != 507 || len(f.jobs()) != 0 || calls.Load() != 0 {
		t.Fatal("storage failure must not leave ownership with the helper")
	}
	f.stop()
	f.cfg.ReplaceFunc = nil
	f.start()
	if len(f.jobs()) != 0 || calls.Load() != 0 {
		t.Fatal("a failed transaction survived restart")
	}
}

func TestRoomUploadRequiresMatchingCommitAndRoot(t *testing.T) {
	deleted := make(chan struct{}, 1)
	expires := time.Now().Add(time.Hour).UnixMilli()
	f := startUploadTest(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case "DELETE":
			w.WriteHeader(204)
			select {
			case deleted <- struct{}{}:
			default:
			}
		case "GET":
			relayState(w, "paused", expires, false)
		default:
			t.Error("unexpected file transfer")
		}
	})
	f.save("first.mp4", false)
	exists := "/local-api/room-auto-cut/exists?path=ApexLocalCut/today/"
	if !strings.Contains(f.api("GET", exists+"first.mp4", nil).Body.String(), `"roomUploadReady":true`) {
		t.Fatal("missing commit marker")
	}
	copied := filepath.Join(f.root, "ApexLocalCut", "today", "manual.mp4")
	if err := os.WriteFile(copied, f.file, 0600); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(f.api("GET", exists+"manual.mp4", nil).Body.String(), `"roomUploadReady":true`) {
		t.Fatal("a manual copy was considered a commit")
	}
	token := f.args["fileToken"]
	f.args["fileToken"] = EncodeRelPathToken("ApexLocalCut/today/manual.mp4")
	f.args["name"] = "manual.mp4"
	if f.api("POST", jobsURL, f.args).Code != 403 {
		t.Error("accepted a foreign file")
	}
	f.args["fileToken"], f.args["name"], f.args["paused"] = token, "first.mp4", true
	job := f.job(jobsURL, f.args)
	f.wait(job.ID, "paused")
	for _, root := range []string{t.TempDir(), f.root} {
		res := f.api("POST", "/local-api/scopes/room-auto-cut", map[string]string{"path": root})
		if res.Code != 200 {
			t.Fatal("scope not changed")
		}
	}
	if j := f.wait(job.ID, "failed"); j.Error == "" {
		t.Error("missing scope change reason")
	}
	select {
	case <-deleted:
	case <-time.After(5 * time.Second):
		t.Fatal("server not released on scope change")
	}
	f.stop()
	f.start()
	f.wait(job.ID, "failed")
	got, err := os.ReadFile(filepath.Join(f.root, "ApexLocalCut", "today", "first.mp4"))
	if err != nil || !bytes.Equal(got, f.file) {
		t.Fatal("saved clip was removed or changed")
	}
}

func TestRoomUploadRechecksBytesAtRestart(t *testing.T) {
	expires := time.Now().Add(time.Hour).UnixMilli()
	var read atomic.Int32
	f := startUploadTest(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case "DELETE":
			w.WriteHeader(204)
		case "GET":
			read.Add(1)
			relayState(w, "paused", expires, false)
		default:
			t.Error("sent a changed file")
		}
	})
	f.save("fight.mp4", false)
	f.args["paused"] = true
	job := f.job(jobsURL, f.args)
	f.wait(job.ID, "paused")
	f.stop()
	previous := read.Load()
	path := filepath.Join(f.root, "ApexLocalCut", "today", "fight.mp4")
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	file, err := os.OpenFile(path, os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, err = file.WriteAt([]byte{f.file[10] ^ 1}, 10)
	if file.Close() != nil || err != nil {
		t.Fatal("could not change the saved file")
	}
	if err := os.Chtimes(path, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	f.start()
	if j := f.wait(job.ID, "failed"); j.Error == "" || previous != read.Load() {
		t.Error("restart accepted a same-size clip with a different fingerprint")
	}
}

func TestRoomUploadRejectsRedirectAndExpiredRoom(t *testing.T) {
	var redirects atomic.Int32
	next := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { redirects.Add(1); w.WriteHeader(204) }))
	defer next.Close()
	for _, code := range []int{307, 410, 422, 507} {
		t.Run(http.StatusText(code), func(t *testing.T) {
			f := startUploadTest(t, func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Location", next.URL)
				w.WriteHeader(code)
				_, _ = io.WriteString(w, testTicket)
			})
			f.save("fight.mp4", false)
			job := f.job(jobsURL, f.args)
			if j := f.wait(job.ID, "failed"); j.Error == "" || redirects.Load() != 0 {
				t.Fatal("unsafe redirect or missing error")
			}
		})
	}
}

func TestRoomUploadLostClaimAndOfflineRestart(t *testing.T) {
	var claimed, online, complete atomic.Bool
	var claims, puts atomic.Int32
	expires := time.Now().Add(time.Hour).UnixMilli()
	f := startUploadTest(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "GET " + relayPath:
			switch {
			case !claimed.Load():
				relayState(w, "pending", expires, false)
			case complete.Load():
				relayState(w, "complete", expires, true)
			case puts.Load() > 0 && !online.Load():
				w.WriteHeader(503)
			default:
				relayState(w, "active", expires, false)
			}
		case "POST " + relayPath + "/claim":
			claims.Add(1)
			claimed.Store(true)
			w.WriteHeader(503)
		case "PUT " + relayPath + "/chunks/0":
			puts.Add(1)
			if !online.Load() {
				w.WriteHeader(503)
				return
			}
			n, err := io.Copy(io.Discard, r.Body)
			if err != nil || n != 659726 {
				t.Error("missing content on retry")
			}
			complete.Store(true)
			w.WriteHeader(204)
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
			w.WriteHeader(410)
		}
	})
	f.save("fight.mp4", false)
	job := f.job(jobsURL, f.args)
	if j := f.wait(job.ID, "retrying"); j.Sent != 0 || j.Error == "" {
		t.Fatal("offline progress includes unconfirmed bytes or has no explanation")
	}
	f.stop()
	online.Store(true)
	f.start()
	f.wait(job.ID, "complete")
	if puts.Load() != 2 || claims.Load() != 1 {
		t.Fatalf("after restart saw %d claim(s) and %d put(s)", claims.Load(), puts.Load())
	}
}

func TestRoomUploadPauseAndCancelDuringTransfer(t *testing.T) {
	var paused, online atomic.Bool
	var puts atomic.Int32
	expires := time.Now().Add(time.Hour).UnixMilli()
	started, stopped := make(chan struct{}, 2), make(chan int64, 2)
	pauseAck, release := make(chan struct{}, 2), make(chan bool, 2)
	f := startUploadTest(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case "DELETE":
			if online.Load() {
				w.WriteHeader(204)
				release <- true
			} else {
				w.WriteHeader(503)
				release <- false
			}
			return
		case "PUT":
			puts.Add(1)
			first := make([]byte, 1)
			if _, err := io.ReadFull(r.Body, first); err != nil {
				t.Error("missing initial bytes")
				return
			}
			started <- struct{}{}
			n, _ := io.Copy(io.Discard, r.Body)
			stopped <- n + 1
			w.WriteHeader(409)
			return
		case "POST":
			var b struct{ Paused bool }
			if r.URL.Path != relayPath+"/pause" || json.NewDecoder(r.Body).Decode(&b) != nil || !b.Paused {
				t.Error("bad pause request")
			}
			paused.Store(true)
			pauseAck <- struct{}{}
		}
		if paused.Load() {
			relayState(w, "paused", expires, false)
		} else {
			relayState(w, "active", expires, false)
		}
	})
	f.save("fight.mp4", false)
	f.args["bytesPerSec"] = 16 << 10
	job := f.job(jobsURL, f.args)
	select {
	case <-started:
	case <-time.After(15 * time.Second):
		t.Fatal("no upload started")
	}
	path := jobsURL + "/" + job.ID
	if j := f.job(path, map[string]string{"action": "pause"}); j.State != "paused" {
		t.Fatalf("not paused %+v", j)
	}
	select {
	case n := <-stopped:
		if n >= int64(len(f.file)) {
			t.Error("upload ignored throttling or pause")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("in-flight bytes continued after pause")
	}
	select {
	case <-pauseAck:
	case <-time.After(10 * time.Second):
		t.Fatal("did not yield focus to another sender")
	}
	f.stop()
	f.start()
	f.wait(job.ID, "paused")
	menu := f.server.RoomUploads().list("")
	if len(menu) != 1 || !strings.Contains(menu[0].trayLabel(), "friends") || !strings.Contains(menu[0].trayLabel(), "fight.mp4") || !strings.Contains(menu[0].trayLabel(), "已暂停") {
		t.Fatal("tray missing room, name or paused state")
	}
	actions := menu[0].trayActions()
	if len(actions) != 2 || actions[0].action != "resume" || actions[1].action != "cancel" {
		t.Fatal("missing tray controls")
	}
	if j, code := f.server.RoomUploads().action("", actions[1].id, actions[1].action); code != 200 || j.State != uploadCancelled {
		t.Error("tray did not cancel the job")
	}
	select {
	case ok := <-release:
		if ok {
			t.Error("unexpected online release")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no remote release attempted")
	}
	f.stop()
	online.Store(true)
	f.start()
	f.wait(job.ID, "cancelled")
	select {
	case ok := <-release:
		if !ok {
			t.Error("could not release after restart")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("missing retry of remote cancellation")
	}
	if puts.Load() != 1 {
		t.Fatal("unexpected new upload after cancellation")
	}
}

func TestRoomUploadWaitingForFocusDoesNotBlockOtherJobs(t *testing.T) {
	var complete atomic.Bool
	expires := time.Now().Add(time.Hour).UnixMilli()
	f := startUploadTest(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "DELETE" {
			w.WriteHeader(204)
			return
		}
		if r.URL.Path == relayPath && r.Method == "GET" {
			_ = json.NewEncoder(w).Encode(map[string]any{"state": "active", "chunkSize": 4194304, "ready": []bool{false}, "canUpload": false, "expiresAt": expires})
			return
		}
		if strings.Contains(r.URL.Path, "/clips/clip2/") {
			if r.Method == "PUT" {
				_, _ = io.Copy(io.Discard, r.Body)
				complete.Store(true)
				w.WriteHeader(204)
				return
			}
			if complete.Load() {
				relayState(w, "complete", expires, true)
			} else {
				relayState(w, "active", expires, false)
			}
			return
		}
		t.Error("sent an ineligible chunk")
		w.WriteHeader(403)
	})
	f.save("first.mp4", false)
	one := f.job(jobsURL, f.args)
	f.wait(one.ID, "uploading")
	f.args["clip"] = "clip2"
	f.args["operationId"] = "op_2"
	f.args["ticket"] = testTicket[:len(testTicket)-1] + "x"
	two := f.job(jobsURL, f.args)
	f.wait(two.ID, "complete")
	if j := f.wait(one.ID, "uploading"); j.Sent != 0 {
		t.Fatalf("reported unconfirmed progress %+v", j)
	}
	f.job(jobsURL+"/"+one.ID, map[string]string{"action": "cancel"})
}

func TestRoomUploadRejectsFileSubstitutionAndMissingMarker(t *testing.T) {
	var calls atomic.Int32
	f := startUploadTest(t, func(w http.ResponseWriter, r *http.Request) { calls.Add(1); w.WriteHeader(401) })
	f.save("fight.mp4", false)
	output := filepath.Join(f.root, "ApexLocalCut")
	committed := filepath.Join(output, "today", "fight.mp4")
	original, err := os.Stat(committed)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.Rename(committed, committed+".saved"); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(committed, f.file, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Chtimes(committed, original.ModTime(), original.ModTime()); err != nil {
		t.Fatal(err)
	}
	if r := f.api("POST", jobsURL, f.args); r.Code != 403 {
		t.Fatal("a substituted file reused the commit record")
	}
	if err = os.Rename(committed, committed+".copy"); err != nil {
		t.Fatal(err)
	}
	if err = os.Rename(committed+".saved", committed); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(output, RoomAutoCutMarkerName)
	if err = os.Rename(marker, marker+".missing"); err != nil {
		t.Fatal(err)
	}
	if r := f.api("POST", jobsURL, f.args); r.Code != 403 {
		t.Fatal("an output without the room marker was accepted")
	}
	if len(f.jobs()) != 0 || calls.Load() != 0 {
		t.Fatal("unsafe source reached the relay")
	}
}

func TestRoomUploadStorageLostDuringClaim(t *testing.T) {
	var full atomic.Bool
	released := make(chan struct{}, 1)
	expires := time.Now().Add(time.Hour).UnixMilli()
	f := startUploadTest(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case "GET":
			relayState(w, "pending", expires, false)
		case "POST":
			full.Store(true)
			relayState(w, "active", expires, false)
		case "DELETE":
			w.WriteHeader(204)
			released <- struct{}{}
		default:
			t.Error("started transfer before confirmed state was durable")
		}
	})
	f.save("fight.mp4", false)
	f.stop()
	f.cfg.ReplaceFunc = func(src, dst string) error {
		if full.Load() {
			return syscall.ENOSPC
		}
		return atomicReplace(src, dst)
	}
	f.start()
	job := f.job(jobsURL, f.args)
	j := f.wait(job.ID, "failed")
	if !strings.Contains(j.Error, "磁盘") || j.Sent != 0 {
		t.Fatal("lost storage on claim, expected explicit error and zero bytes")
	}
	select {
	case <-released:
	case <-time.After(10 * time.Second):
		t.Fatal("failed claim retained permission")
	}
	f.stop()
	full.Store(false)
	f.start()
	if len(f.jobs()) != 0 {
		t.Fatal("a failed claim was eligible for resume")
	}
}

func TestRoomUploadPrivateRecordsAreNotFileTokens(t *testing.T) {
	expires := time.Now().Add(time.Hour).UnixMilli()
	f := startUploadTest(t, func(w http.ResponseWriter, r *http.Request) { relayState(w, "paused", expires, false) })
	f.save("fight.mp4", false)
	f.args["paused"] = true
	job := f.job(jobsURL, f.args)
	f.wait(job.ID, "paused")
	dir := f.cfg.ConfigPath + ".room-uploads"
	if res := f.api("POST", "/local-api/scopes/export", map[string]string{"path": dir}); res.Code != 200 {
		t.Fatal("test could not assign export directory")
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) == 0 {
		t.Fatal("expected private state on disk")
	}
	for _, entry := range entries {
		res := f.api("GET", "/local-api/files/"+EncodeFileToken(entry.Name())+"?scope=export", nil)
		if res.Code != 403 {
			t.Fatal("queue file was readable over the regular export API")
		}
		if res := f.api("POST", "/local-api/writes", map[string]string{"scope": "export", "name": entry.Name()}); res.Code != 403 {
			t.Fatal("queue file was writable over the regular export API")
		}
	}
	if strings.Contains(f.api("GET", "/local-api/files?scope=export", nil).Body.String(), job.ID) {
		t.Fatal("queue filename exposed in directory listing")
	}
}
