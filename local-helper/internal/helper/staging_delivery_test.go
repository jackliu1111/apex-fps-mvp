package helper

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func (f *stageTest) submit(a stageArtifact, target ingestTarget, op string) deliveryView {
	f.t.Helper()
	var d deliveryView
	f.call("POST", "/deliveries", deliveryRequest{ingestTarget: target, ArtifactID: a.ID, OperationID: op}, 202, &d)
	if d.ID == "" || d.RecordingID != a.RecordingID || d.ActualRange != a.ActualRange || d.RequestedRange != a.RequestedRange || d.ArtifactID != a.ID {
		f.t.Fatalf("wrong job %+v", d)
	}
	return d
}

func (f *stageTest) checkSecrets() {
	f.t.Helper()
	entries, err := os.ReadDir(f.s.staging.dir)
	if err != nil {
		f.t.Fatal(err)
	}
	check := func(body []byte) {
		for _, secret := range []string{"private_ingest", "private_claim", "local-password", "tok-143"} {
			if bytes.Contains(body, []byte(secret)) {
				f.t.Fatal("lease credentials leaked")
			}
		}
	}
	for _, entry := range entries {
		if filepath.Ext(entry.Name()) == ".mp4" {
			continue
		}
		body, err := os.ReadFile(filepath.Join(f.s.staging.dir, entry.Name()))
		if err != nil {
			f.t.Fatal(err)
		}
		check(body)
	}
	check(doReq(f.t, f.h, "GET", stagingPath+"/deliveries", nil, nil).Body.Bytes())
}

func TestStagingDeliveryRetryAndDedupe(t *testing.T) {
	f := newStageTest(t)
	var err error
	f.file, err = os.ReadFile("../../../site/demo-apex-clip.mp4")
	if err != nil {
		t.Fatal(err)
	}
	a := f.write(stageWriteRequest{f.key, stagePrivate, "demo.mp4"})
	if a.Fingerprint != demoFingerprint {
		t.Fatal("wrong demo content")
	}
	var registrations, first, second atomic.Int32
	block := make(chan struct{})
	accepted := make(chan struct{})
	target := f.relay(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/rooms/room1/clips":
			var input struct {
				OperationID, Fingerprint string
				AutoCut                  struct{ StartMS, EndMS, RequestedStartMS, RequestedEndMS int }
			}
			if json.NewDecoder(r.Body).Decode(&input) != nil || input.OperationID != "job_a" || input.Fingerprint != a.Fingerprint ||
				input.AutoCut.StartMS != 0 || input.AutoCut.EndMS != 60000 || input.AutoCut.RequestedStartMS != 1000 || input.AutoCut.RequestedEndMS != 59000 {
				t.Error("bad metadata")
			}
			if registrations.Add(1) == 1 {
				w.WriteHeader(502)
				return
			}
			f.clip(w, "clip1")
		case "/api/rooms/room1/clips/clip1/verify":
			var input struct{ Fingerprint string }
			if json.NewDecoder(r.Body).Decode(&input) != nil || input.Fingerprint != a.Fingerprint {
				t.Error("receipt not checked against original fingerprint")
			}
			w.WriteHeader(204)
		case "/api/rooms/room1/clips/clip1/chunks/0":
			if !bytes.Equal(readBody(r), f.file[:uploadChunkSize]) {
				t.Error("bad chunk 0")
			}
			if first.Add(1) == 1 {
				w.WriteHeader(409)
				return
			}
			w.WriteHeader(204)
		case "/api/rooms/room1/clips/clip1/chunks/1":
			if !bytes.Equal(readBody(r), f.file[uploadChunkSize:]) {
				t.Error("bad chunk 1")
			}
			if second.Add(1) == 1 {
				close(accepted)
				select {
				case <-block:
				case <-time.After(10 * time.Second):
					t.Error("blocked upload")
				}
			}
			w.WriteHeader(204)
		default:
			t.Errorf("unexpected %s", r.URL.Path)
			w.WriteHeader(400)
		}
	})
	d := f.submit(a, target, "job_a")
	select {
	case <-accepted:
	case <-time.After(20 * time.Second):
		t.Fatal("no second chunk")
	}
	f.origin = "http://127.0.0.1:8888"
	if other := f.submit(a, target, "job_b"); other.ID != d.ID {
		t.Fatal("duplicate delivery accepted")
	}
	if n := f.s.ClearIdleCache(); n != 0 {
		t.Fatal("cleared while uploading")
	}
	f.checkSecrets()
	var claims struct{ ClaimTokens []string }
	f.call("GET", "/claims?roomId=room1", nil, 200, &claims)
	if len(claims.ClaimTokens) != 0 {
		t.Fatal("other origin read claim")
	}
	f.origin = target.Origin
	f.call("GET", "/claims?roomId=room2", nil, 200, &claims)
	if len(claims.ClaimTokens) != 0 {
		t.Fatal("other room read claim")
	}
	f.call("GET", "/claims?roomId=room1", nil, 200, &claims)
	if len(claims.ClaimTokens) != 0 || !slices.Equal(f.s.staging.claims(target.address()), []string{"private_claim"}) {
		t.Fatal("unassigned claims must remain private")
	}
	close(block)
	view := f.wait(d.ID, uploadComplete)
	if view.ClipID != "clip1" || view.Sent != a.Size || registrations.Load() != 2 || first.Load() != 2 || second.Load() != 1 {
		t.Fatalf("bad completion: %+v", view)
	}
	f.checkSecrets()
	detach, err := f.s.cache.watchRoom("room1", "viewer1")
	if err != nil {
		t.Fatal(err)
	}
	if n := f.s.ClearIdleCache(); n != 0 {
		t.Fatal("removed a clip of the active room")
	}
	f.s.staging.disconnected("room1", detach)
	if n := f.s.staging.sweep(time.Now().Add(9*time.Minute), false); n != 0 {
		t.Fatal("disconnect grace period ignored")
	}
	f.start()
	f.call("GET", "/claims?roomId=room1", nil, 200, &claims)
	if len(claims.ClaimTokens) != 0 {
		t.Fatal("claim survived restart")
	}
	if later := f.submit(a, target, "job_c"); later.ID != d.ID || later.State != uploadComplete {
		t.Fatal("duplicate registration after restart")
	}
	f.call("POST", "/rooms/room1/closed", map[string]string{}, 200, nil)
	// Room association is restored from the completed delivery receipt.
	f.lookup(f.key, "")
}

func TestStagingDeliveryLimitsAndManualRetry(t *testing.T) {
	f := newStageTest(t)
	a := f.write(stageWriteRequest{f.key, stageSaved, "saved.mp4"})
	var registrations, withdraws atomic.Int32
	target := f.relay(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/rooms/room1/clips":
			if registrations.Add(1) == 1 {
				w.WriteHeader(507)
				return
			}
			f.clip(w, "clip1")
		case "/api/rooms/room1/cancel-upload":
			withdraws.Add(1)
			relayResponse(w, 200, map[string]bool{"completed": false})
		case "/api/rooms/room1/clips/clip1/chunks/0":
			if !bytes.Equal(readBody(r), f.file) {
				t.Error("saved bytes changed")
			}
			w.WriteHeader(204)
		default:
			t.Errorf("unexpected %s", r.URL.Path)
			w.WriteHeader(400)
		}
	})
	d := f.submit(a, target, "job")
	if failed := f.wait(d.ID, uploadFailed); failed.Error != uploadRoomFull || withdraws.Load() != 1 {
		t.Fatalf("unexpected failure %+v", failed)
	}
	var next deliveryView
	f.call("POST", "/deliveries/"+d.ID, map[string]string{"action": "retry", "control": testControl}, 202, &next)
	if next.ID == d.ID {
		t.Fatal("reused cancelled operation")
	}
	f.wait(next.ID, uploadComplete)
	f.s.ClearIdleCache()
	f.assertFile(filepath.Join(f.cfg.ExportDir, "saved.mp4"))
	f.checkSecrets()
}

func TestStagingRestoreResumesMissingChunks(t *testing.T) {
	f := newStageTest(t)
	var err error
	f.file, err = os.ReadFile("../../../site/demo-apex-clip.mp4")
	if err != nil {
		t.Fatal(err)
	}
	a := f.write(stageWriteRequest{f.key, stagePrivate, "demo.mp4"})
	var first, second, registered atomic.Int32
	active := make(chan struct{})
	allow := make(chan struct{})
	target := f.relay(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/rooms/room1/clips":
			registered.Add(1)
			f.clip(w, "clip1")
		case "/api/rooms/room1/clips/clip1/restore":
			if !strings.Contains(string(readBody(r)), a.Fingerprint) {
				t.Error("restore did not verify fingerprint")
			}
			relayResponse(w, 200, ingestClip{ID: "clip1", Size: a.Size, ChunkSize: uploadChunkSize, Ready: []bool{true, false}})
		case "/api/rooms/room1/clips/clip1/chunks/0":
			first.Add(1)
			w.WriteHeader(204)
		case "/api/rooms/room1/clips/clip1/chunks/1":
			if second.Add(1) == 2 {
				close(active)
				select {
				case <-allow:
				case <-time.After(10 * time.Second):
					t.Error("blocked restore")
				}
			}
			w.WriteHeader(204)
		default:
			t.Errorf("unexpected %s", r.URL.Path)
			w.WriteHeader(400)
		}
	})
	f.wait(f.submit(a, target, "initial").ID, uploadComplete)
	var restore deliveryView
	f.call("POST", "/deliveries", deliveryRequest{ingestTarget: target, ArtifactID: a.ID, OperationID: "restore", RestoreClipID: "clip1"}, 202, &restore)
	select {
	case <-active:
	case <-time.After(10 * time.Second):
		t.Fatal("missing restore PUT")
	}
	if n := f.s.ClearIdleCache(); n != 0 {
		t.Fatal("cleared a restoring clip")
	}
	close(allow)
	f.wait(restore.ID, uploadComplete)
	if registered.Load() != 1 || first.Load() != 1 || second.Load() != 2 {
		t.Fatal("duplicated completed chunk or clip")
	}
}

func TestStagingWithdrawBeforeLeave(t *testing.T) {
	for _, mode := range []string{"manual", "unbind", "ineligible", "source"} {
		t.Run(mode, func(t *testing.T) {
			f := newStageTest(t)
			a := f.write(stageWriteRequest{f.key, stagePrivate, "B.mp4"})
			var logMu sync.Mutex
			var calls []string
			entered := make(chan struct{})
			left := make(chan struct{})
			var once sync.Once
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				path := strings.TrimPrefix(r.URL.Path, "/api/rooms/room1/")
				logMu.Lock()
				calls = append(calls, path)
				logMu.Unlock()
				switch path {
				case "ingest":
					relayResponse(w, 201, map[string]string{"token": "private_ingest", "claimToken": "private_claim", "room": "room1"})
				case "clips":
					f.clip(w, "clip1")
				case "clips/clip1/chunks/0":
					once.Do(func() { close(entered) })
					w.WriteHeader(409)
				case "cancel-upload":
					if !strings.Contains(string(readBody(r)), "operation") {
						t.Error("missing operation")
					}
					relayResponse(w, 200, map[string]bool{"completed": false})
				case "leave":
					w.WriteHeader(204)
					close(left)
				default:
					t.Errorf("unexpected %s", path)
					w.WriteHeader(400)
				}
			}))
			defer server.Close()
			target := ingestTarget{Control: testControl, Origin: server.URL, RoomID: "room1", Name: "小林", Pass: "local-password"}
			var allowed atomic.Bool
			allowed.Store(true)
			var d deliveryView
			var session *ingestSession
			var err error
			if mode == "manual" {
				d = f.submit(a, target, "operation")
			} else {
				session, err = f.s.staging.joinIngest(context.Background(), target)
				if err != nil {
					t.Fatal(err)
				}
				d, err = f.s.staging.enqueue(context.Background(), session, a.ID, "operation", 0, allowed.Load)
				if err != nil {
					t.Fatal(err)
				}
				f.call("POST", "/deliveries/"+d.ID, map[string]string{"action": "retry", "control": testControl}, 403, nil)
			}
			select {
			case <-entered:
			case <-time.After(10 * time.Second):
				t.Fatal("no PUT")
			}
			if mode == "source" {
				if err := os.Remove(f.source); err != nil {
					t.Fatal(err)
				}
				f.wait(d.ID, uploadFailed)
			}
			if mode == "ineligible" {
				allowed.Store(false)
				f.wait(d.ID, uploadCancelled)
			}
			if session != nil {
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				if err := session.leave(ctx); err != nil {
					t.Fatal(err)
				}
			} else {
				f.call("POST", "/deliveries/"+d.ID, map[string]string{"action": "cancel", "control": testControl}, 202, nil)
			}
			select {
			case <-left:
			case <-time.After(10 * time.Second):
				t.Fatal("session not released")
			}
			if mode != "source" {
				f.wait(d.ID, uploadCancelled)
			}
			logMu.Lock()
			defer logMu.Unlock()
			if !slices.Equal(calls, []string{"ingest", "clips", "clips/clip1/chunks/0", "cancel-upload", "leave"}) {
				t.Fatalf("calls: %v", calls)
			}
		})
	}
}

func TestStagingDeliveryGuards(t *testing.T) {
	f := newStageTest(t)
	a := f.write(stageWriteRequest{f.key, stagePrivate, "B.mp4"})
	foreign := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Error("redirect followed") }))
	defer foreign.Close()
	redirect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, foreign.URL, 307) }))
	defer redirect.Close()
	req := deliveryRequest{ArtifactID: a.ID, OperationID: "operation", ingestTarget: ingestTarget{Control: testControl, Origin: redirect.URL, RoomID: "room1", Name: "小林", Pass: "local-password"}}
	f.call("POST", "/deliveries", req, 400, nil)
	req.BasePath = "/review/../x"
	f.call("POST", "/deliveries", req, 400, nil)
	req.BasePath = ""
	req.Pass = ""
	req.MemberToken = "member"
	f.call("POST", "/deliveries", req, 400, nil)
	req.MemberToken = ""
	req.Pass = "local-password"
	req.Origin = "https://invalid.example"
	f.call("POST", "/deliveries", req, 400, nil)
	_, err := f.s.staging.enqueue(context.Background(), nil, a.ID, "auto", 0, func() bool { return false })
	if !errors.Is(err, errStageUnavailable) {
		t.Fatal("unauthorized upload accepted")
	}
}

func TestStagingExportWatchIsolation(t *testing.T) {
	f := newStageTest(t)
	parent := t.TempDir()
	child := filepath.Join(parent, "child")
	if err := os.Mkdir(child, 0700); err != nil {
		t.Fatal(err)
	}
	req := stageWriteRequest{f.key, stageSaved, "B.mp4"}
	for _, dirs := range [][2]string{{parent, parent}, {parent, child}, {child, parent}} {
		if _, err := f.s.scopes.Set(ScopeWatch, dirs[0]); err != nil {
			t.Fatal(err)
		}
		if _, err := f.s.scopes.Set(ScopeExport, dirs[1]); err != nil {
			t.Fatal(err)
		}
		f.call("POST", "/writes", req, 403, nil)
	}
	if _, err := f.s.scopes.Set(ScopeExport, f.cfg.ExportDir); err != nil {
		t.Fatal(err)
	}
	id := f.begin(req)
	var problem apiError
	f.call("POST", "/writes", req, 409, &problem)
	if problem.Code != "file_exists" {
		t.Fatalf("wrong duplicate message %+v", problem)
	}
	f.call("PUT", "/writes/"+id+"?offset=0", f.file, 200, nil)
	if _, err := f.s.scopes.Set(ScopeWatch, f.cfg.ExportDir); err != nil {
		t.Fatal(err)
	}
	f.call("POST", "/writes/"+id+"/commit", f.media(), 403, nil)
	if _, err := os.Stat(filepath.Join(f.cfg.ExportDir, "B.mp4")); !os.IsNotExist(err) {
		t.Fatal("wrote to the watch directory")
	}
}

func TestStagingRealReadLeaseAndInterruptedWriter(t *testing.T) {
	f := newStageTest(t)
	req := stageWriteRequest{f.key, stagePrivate, "B.mp4"}
	a := f.write(req)
	started, release := make(chan struct{}), make(chan struct{})
	body := &blockingStageResponse{ResponseRecorder: httptest.NewRecorder(), started: started, release: release}
	r := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18794"+stagingPath+"/files/"+a.ID, nil)
	r.Header.Set("Origin", f.origin)
	r.Header.Set("X-Helper-Token", f.cfg.Token)
	done := make(chan struct{})
	go func() { f.h.ServeHTTP(body, r); close(done) }()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("missing media response")
	}
	if removed := f.s.ClearIdleCache(); removed != 0 {
		t.Error("removed an active read")
	}
	close(release)
	<-done
	if body.Code != 200 || !bytes.Equal(body.Body.Bytes(), f.file) {
		t.Fatal("read interrupted")
	}
	if n := f.s.ClearIdleCache(); n != 1 {
		t.Fatal("released read was not reclaimed")
	}
	id := f.begin(req)
	f.call("PUT", "/writes/"+id+"?offset=0", f.file[:1000], 200, nil)
	f.s.staging.sweep(time.Now().Add(11*time.Minute), false)
	f.call("POST", "/writes/"+id+"/commit", f.media(), 404, nil)
	if _, err := os.Stat(f.s.staging.path(id, ".part")); !os.IsNotExist(err) {
		t.Fatal("expired upload still on disk")
	}
	retry := f.write(req)
	f.lookup(f.key, retry.ID)
}

type blockingStageResponse struct {
	*httptest.ResponseRecorder
	started, release chan struct{}
	once             sync.Once
}

func (w *blockingStageResponse) Write(buf []byte) (int, error) {
	w.once.Do(func() { close(w.started); <-w.release })
	return w.ResponseRecorder.Write(buf)
}

func TestStagingBoundManualIsIndependent(t *testing.T) {
	f := newStageTest(t)
	a := f.write(stageWriteRequest{f.key, stagePrivate, "B.mp4"})
	var registrations atomic.Int32
	target := f.relay(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/rooms/room1/clips":
			registrations.Add(1)
			f.clip(w, "clip1")
		case "/api/rooms/room1/clips/clip1/chunks/0":
			if !bytes.Equal(readBody(r), f.file) {
				t.Error("wrong clip bytes")
			}
			w.WriteHeader(204)
		default:
			t.Errorf("unexpected %s", r.URL.Path)
			w.WriteHeader(400)
		}
	})
	session, err := f.s.staging.joinIngest(context.Background(), target)
	if err != nil {
		t.Fatal(err)
	}
	f.s.staging.boundTarget = func(room roomAddress, generation uint64) (ingestTarget, bool) {
		return session.manualTarget, room == session.roomAddress && generation == 42
	}
	var d deliveryView
	req := deliveryRequest{ArtifactID: a.ID, OperationID: "bound", ingestTarget: ingestTarget{Control: testControl, Origin: target.Origin, RoomID: "room2"}}
	f.call("POST", "/deliveries", req, 410, nil)
	req.RoomID = target.RoomID
	req.BytesPerSec = 500000
	f.call("POST", "/deliveries", req, 410, nil)
	req.BindingGeneration = 41
	f.call("POST", "/deliveries", req, 410, nil)
	req.BindingGeneration = 42
	f.call("POST", "/deliveries", req, 202, &d)
	if d.Automatic {
		t.Fatal("manual transfer was attached to the binding")
	}
	if err = session.leave(context.Background()); err != nil {
		t.Fatal(err)
	}
	f.wait(d.ID, uploadComplete)
	if registrations.Load() != 1 {
		t.Fatal("manual delivery duplicated")
	}
}

func TestStagingRateExcludesRestoredBytesAndInitialSocketBurst(t *testing.T) {
	start := time.Now()
	j := deliveryJob{deliveryView: deliveryView{State: uploading, Sent: 7_000_000}, sendBase: 5_000_000, sendStart: start, lastSent: start}
	for _, tc := range []struct {
		elapsed time.Duration
		want    int64
	}{
		{time.Millisecond, 0}, {time.Second, 2_000_000}, {2 * time.Second, 1_000_000}, {4 * time.Second, 0},
	} {
		if got := j.snapshot(start.Add(tc.elapsed)).BytesPerSec; got != tc.want {
			t.Fatalf("rate after %v: %d, want %d", tc.elapsed, got, tc.want)
		}
	}
}

func TestStagingFinalLeaveAllowsOnlyRegisteredManualDrain(t *testing.T) {
	for _, mode := range []string{"manual", "registration-response-in-flight", "unregistered", "expired", "automatic"} {
		t.Run(mode, func(t *testing.T) {
			f := newStageTest(t)
			a := f.write(stageWriteRequest{f.key, stagePrivate, "B.mp4"})
			entered, release := make(chan struct{}), make(chan struct{})
			hold := func() { close(entered); <-release }
			var registrations, puts atomic.Int32
			relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch strings.TrimPrefix(r.URL.Path, "/api/rooms/room1/") {
				case "ingest":
					var body struct{ Manual bool }
					if json.NewDecoder(r.Body).Decode(&body) != nil || body.Manual != (mode != "automatic") {
						t.Error("wrong ingest mode")
					}
					relayResponse(w, 201, map[string]string{"token": "private_ingest", "claimToken": "private_claim", "room": "room1"})
				case "clips":
					if registrations.Add(1) == 1 && (mode == "registration-response-in-flight" || mode == "unregistered") {
						hold()
						if mode == "unregistered" {
							w.WriteHeader(503)
							return
						}
					}
					f.clip(w, "clip1")
				case "clips/clip1/chunks/0":
					if !bytes.Equal(readBody(r), f.file) {
						t.Error("unexpected chunk bytes")
					}
					if puts.Add(1) == 1 && mode != "registration-response-in-flight" && mode != "unregistered" {
						hold()
					}
					if mode == "expired" {
						w.WriteHeader(401)
						return
					}
					w.WriteHeader(204)
				case "ingest/pulse", "cancel-upload":
					w.WriteHeader(404)
				case "leave":
					w.WriteHeader(204)
				default:
					t.Errorf("unexpected route %s", r.URL.Path)
					w.WriteHeader(400)
				}
			}))
			defer relay.Close()
			defer func() {
				select {
				case <-release:
				default:
					close(release)
				}
			}()
			target := ingestTarget{Control: testControl, Origin: relay.URL, RoomID: "room1", Name: "小林", Pass: "local-password"}
			area := f.s.staging
			var session *ingestSession
			var d deliveryView
			var err error
			if mode == "automatic" {
				session, err = area.joinIngest(t.Context(), target)
				if err == nil {
					d, err = area.enqueue(t.Context(), session, a.ID, "operation", 0, func() bool { return true })
				}
				if err != nil {
					t.Fatal(err)
				}
			} else {
				d = f.submit(a, target, "operation")
				area.deliveries.manualMu.Lock()
				session = area.deliveries.manual[target].ingestSession
				area.deliveries.manualMu.Unlock()
			}
			select {
			case <-entered:
			case <-time.After(5 * time.Second):
				t.Fatal("no active transfer")
			}
			if !errors.Is(session.pulse(t.Context()), errUploadGone) {
				t.Fatal("lease unexpectedly renewed")
			}
			close(release)
			want := uploadComplete
			if mode == "automatic" {
				want = uploadCancelled
			}
			if mode == "expired" || mode == "unregistered" {
				want = uploadFailed
			}
			f.wait(d.ID, want)
			wantPuts := int32(1)
			if mode == "unregistered" {
				wantPuts = 0
			}
			if registrations.Load() != 1 || puts.Load() != wantPuts {
				t.Fatal("unexpected registrations or chunks", registrations.Load(), puts.Load())
			}
		})
	}
}

func TestAutomaticAckAfterCancellationNeedsReconciliation(t *testing.T) {
	f := newStageTest(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	transfer := deliveryTransfer{ctx: ctx, area: f.s.staging, job: &deliveryJob{deliveryView: deliveryView{Automatic: true}},
		entry: &stageEntry{stageArtifact: stageArtifact{stageKey: f.key}}}
	err := transfer.attempt(0, uploading, func() error {
		cancel() // Room closed while the last successful PUT response was in flight.
		return nil
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("late ACK bypassed room reconciliation: %v", err)
	}
}

func TestRecordingRegistrationOrderWhileUploading(t *testing.T) {
	f := newStageTest(t)
	a := f.write(stageWriteRequest{f.key, stagePrivate, "clip-a.mp4"})
	second := f.key
	second.RequestedRange = stageRange{2, 58}
	b := f.write(stageWriteRequest{second, stagePrivate, "clip-b.mp4"})
	firstRequest := make(chan struct{})
	allowRetry := make(chan struct{})
	allowChunk := make(chan struct{})
	secondRegistered := make(chan struct{}, 1)
	f.s.staging.taskInfo = func(string, uint64) offlineJob {
		return offlineJob{Name: "20261226 亡灵.mp4"}
	}
	var retry atomic.Bool
	var order []string
	var mu sync.Mutex
	target := f.relay(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/rooms/room1/clips":
			var input struct{ OperationID, RecordingName, Name string }
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
				t.Error(err)
				w.WriteHeader(400)
				return
			}
			if input.RecordingName != "20261226 亡灵.mp4" || input.Name == input.RecordingName {
				t.Errorf("wrong source %q for %q", input.RecordingName, input.Name)
			}
			if input.OperationID == "first" && !retry.Swap(true) {
				close(firstRequest)
				<-allowRetry
				w.WriteHeader(502)
				return
			}
			mu.Lock()
			order = append(order, input.OperationID)
			mu.Unlock()
			f.clip(w, input.OperationID)
			if input.OperationID == "second" {
				secondRegistered <- struct{}{}
			}
		case "/api/rooms/room1/clips/first/chunks/0":
			readBody(r)
			<-allowChunk
			w.WriteHeader(204)
		case "/api/rooms/room1/clips/second/chunks/0":
			readBody(r)
			w.WriteHeader(204)
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
			w.WriteHeader(400)
		}
	})
	unblock := sync.OnceFunc(func() { close(allowRetry) })
	finish := sync.OnceFunc(func() { close(allowChunk) })
	defer unblock()
	defer finish()
	first := f.submit(a, target, "first")
	select {
	case <-firstRequest:
	case <-time.After(10 * time.Second):
		t.Fatal("first registration never reached room")
	}
	next := f.submit(b, target, "second")
	unblock()
	select {
	case <-secondRegistered:
	case <-time.After(10 * time.Second):
		t.Fatal("second registration blocked on first transfer")
	}
	finish()
	f.wait(first.ID, uploadComplete)
	f.wait(next.ID, uploadComplete)
	mu.Lock()
	defer mu.Unlock()
	if !slices.Equal(order, []string{"first", "second"}) {
		t.Fatalf("room numbered clips in %v order", order)
	}
}

func TestRecordingBatchSurvivesSeparateInvitationTransfers(t *testing.T) {
	f := newStageTest(t)
	f.s.staging.taskInfo = func(string, uint64) offlineJob {
		return offlineJob{Name: "训练场.mp4"}
	}
	batches := make(chan string, 3)
	target := f.relay(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/rooms/room1/clips" {
			var input struct{ OperationID, RecordingBatch string }
			data := readBody(r)
			if json.Unmarshal(data, &input) != nil || bytes.Contains(data, []byte(testControl)) {
				t.Error("unexpected recording metadata")
			}
			select {
			case batches <- input.RecordingBatch:
			default:
				t.Error("unexpected extra registration")
			}
			f.clip(w, input.OperationID)
			return
		}
		readBody(r)
		w.WriteHeader(204)
	})
	invitation := target.invitationID()
	for i, op := range []string{"one", "two", "three"} {
		if i == 2 {
			target.Control = strings.Repeat("z", 32)
		}
		key := f.key
		key.RequestedRange.Start += float64(i)
		a := f.write(stageWriteRequest{key, stagePrivate, op + ".mp4"})
		f.wait(f.submit(a, target, op).ID, uploadComplete)
	}
	if len(batches) != 3 {
		t.Fatal("missing recording registrations")
	}
	first, second, other := <-batches, <-batches, <-batches
	if len(first) != 64 || first != second || first == other || first == invitation {
		t.Fatal("same invitation must keep one group, separate invitations must not share it")
	}
}
