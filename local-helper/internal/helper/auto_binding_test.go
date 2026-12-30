package helper

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

const autoPath = "/local-api/auto-upload"

func autoTest(t *testing.T) *stageTest {
	t.Helper()
	f := newStageTest(t)
	f.cfg.WatchDir = filepath.Dir(f.source)
	f.start()
	return f
}

func (f *stageTest) bind(target ingestTarget) AutoUploadStatus {
	f.t.Helper()
	before := f.s.AutoUploadStatus()
	err := f.s.binding.start(context.Background(), target, before.Generation)
	if err != nil {
		f.t.Fatal(err)
	}
	got := f.s.AutoUploadStatus()
	if !got.Active || got.Generation == before.Generation || got.RoomID != target.RoomID || got.Origin != target.Origin || got.Name != target.Name {
		f.t.Fatal("wrong binding", got)
	}
	return got
}

func TestAutoUploadScopeAndControl(t *testing.T) {
	f := newStageTest(t)
	target := f.relay(func(w http.ResponseWriter, r *http.Request) { t.Error("unrequested transfer") })
	post := func(body any, want int) {
		t.Helper()
		b, _ := json.Marshal(body)
		reply := doReq(t, f.h, "POST", autoPath, b, map[string]string{"Origin": f.origin})
		if reply.Code != want {
			t.Fatalf("status %d want %d", reply.Code, want)
		}
		for _, v := range []string{"private_ingest", "private_claim", "local-password", "member_token"} {
			if bytes.Contains(reply.Body.Bytes(), []byte(v)) {
				t.Fatal("exposed session")
			}
		}
	}
	request := map[string]any{"action": "start", "control": testControl, "pass": target.Pass, "name": target.Name, "origin": target.Origin, "roomId": target.RoomID}
	post(request, 400)
	request["generation"] = f.s.AutoUploadStatus().Generation
	post(request, 409) // No watch folder.
	f.cfg.WatchDir = filepath.Dir(f.source)
	f.start()
	first := f.s.AutoUploadStatus()
	request["generation"] = first.Generation
	delete(request, "pass")
	request["memberToken"] = "member_token"
	post(request, 400)
	delete(request, "memberToken")
	request["pass"] = target.Pass
	request["origin"] = "https://invalid.example"
	post(request, 400)
	request["origin"] = target.Origin
	post(request, 200)
	bound := f.s.AutoUploadStatus()
	if !bound.Active || bound.RoomID != target.RoomID {
		t.Fatal(bound)
	}
	for _, headers := range []map[string]string{{"X-Helper-Token": "stale"}, {"Origin": "https://invalid.example"}} {
		if doReq(t, f.h, "GET", autoPath, nil, headers).Code < 400 {
			t.Fatal("unpaired access")
		}
	}
	post(request, 409)
	post(map[string]any{"action": "stop", "generation": first.Generation}, 409)
	if !f.s.AutoUploadStatus().Active {
		t.Fatal("stale page revoked binding")
	}
	if _, ok := f.s.staging.boundTarget(roomAddress{target.Origin, "", "other"}, bound.Generation); ok {
		t.Fatal("cross-room authority")
	}
	if copy, ok := f.s.staging.boundTarget(target.address(), bound.Generation); !ok || copy != target {
		t.Fatal("same-room manual target unavailable")
	}
	post(map[string]any{"action": "stop", "generation": bound.Generation, "control": testControl}, 200)
	if f.s.AutoUploadStatus().Active {
		t.Fatal("still active after stop")
	}
	second := f.bind(target)
	if _, ok := f.s.staging.boundTarget(target.address(), bound.Generation); ok {
		t.Fatal("pending manual cut borrowed a later binding to the same room")
	}
	if err := f.s.StopAutoUpload(bound.Generation); !errors.Is(err, errBindingChanged) {
		t.Fatal("same-room stale stop", err)
	}
	if !f.s.AutoUploadStatus().Active {
		t.Fatal("new binding revoked")
	}
	f.checkSecrets()
	f.start()
	if after := f.s.AutoUploadStatus(); after.Active || after.Generation == second.Generation {
		t.Fatal("restarted with old authority")
	}
	if _, ok := f.s.staging.boundTarget(target.address(), bound.Generation); ok {
		t.Fatal("manual target survived restart")
	}
}

func TestAutoUploadStopOvertakesJoin(t *testing.T) {
	f := autoTest(t)
	entered, release := make(chan struct{}), make(chan struct{})
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/rooms/room1/ingest":
			if attempts.Add(1) == 1 {
				close(entered)
			}
			<-release
			relayResponse(w, 201, map[string]string{"room": "room1", "token": "private_ingest", "claimToken": "private_claim"})
		default:
			w.WriteHeader(204)
		}
	}))
	defer server.Close()
	defer close(release)
	gen := f.s.AutoUploadStatus().Generation
	start := func() error {
		return f.s.StartAutoUpload(context.Background(), server.URL, "", "room1", "朋友", "pass", gen)
	}
	result := make(chan error, 1)
	go func() { result <- start() }()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("join not sent")
	}
	if !errors.Is(start(), errBindingChanged) {
		t.Fatal("same-generation concurrent start")
	}
	if err := f.s.StopAutoUpload(f.s.AutoUploadStatus().Generation); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-result:
		if err == nil {
			t.Fatal("stale join activated")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("join held control lock")
	}
	if attempts.Load() != 1 || f.s.AutoUploadStatus().Active {
		t.Fatal("obsolete binding")
	}
}

func TestAutoUploadStopEvidence(t *testing.T) {
	f := autoTest(t)
	target := f.relay(func(w http.ResponseWriter, r *http.Request) { t.Error("unexpected delivery") })
	active := f.bind(target)
	b := f.s.binding
	q := f.s.offline
	view := q.TrayStatus()
	in, err := q.Recording(view.Jobs[0].ID, view.WatchRevision)
	if err != nil {
		t.Fatal(err)
	}
	if b.plan(in) != nil {
		t.Fatal("history received authority")
	}
	b.mu.Lock()
	enabled := b.current.startedMs
	b.mu.Unlock()
	// Exercise the stop-time boundary separately from file identity. Readiness
	// is deliberately delayed until after activation in every row.
	for time.Now().UnixMilli() <= enabled+1 {
		time.Sleep(time.Millisecond)
	}
	now := time.Now().UnixMilli()
	for _, tc := range []struct {
		name                      string
		stop, modified, completed int64
		revision                  uint64
		accepted                  bool
	}{
		{"before", enabled - 1, enabled - 1, now, in.WatchRevision, false},
		{"same millisecond", enabled, enabled, now, in.WatchRevision, false},
		{"unknown", 0, now, now, in.WatchRevision, false},
		{"changed version", now, enabled, now, in.WatchRevision, false},
		{"inconsistent observation", now, now, enabled, in.WatchRevision, false},
		{"future", now + 60000, now + 60000, now + 60000, in.WatchRevision, false},
		{"changed grant", now, now, now, in.WatchRevision + 1, false},
		{"new", now, now, now, in.WatchRevision, true},
	} {
		e := in
		e.StoppedAtMs, e.ModTimeMs, e.CompletedAt, e.WatchRevision = tc.stop, tc.modified, tc.completed, tc.revision
		if (b.plan(e) != nil) != tc.accepted {
			t.Fatal(tc.name)
		}
	}
	if err = f.s.StopAutoUpload(active.Generation); err != nil {
		t.Fatal(err)
	}
	f.bind(target)
	in.StoppedAtMs, in.ModTimeMs, in.CompletedAt = now, now, now
	if b.plan(in) != nil {
		t.Fatal("same-room reactivation sent an old stop")
	}
	if err = q.TrayStop(); err != nil {
		t.Fatal(err)
	}
	if f.s.AutoUploadStatus().Active {
		t.Fatal("watch grant revoked but upload remained active")
	}
}

func TestAutoUploadExpiredRoom(t *testing.T) {
	f := autoTest(t)
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/rooms/room1/ingest":
			relayResponse(w, 201, map[string]string{"token": "private_ingest", "claimToken": "private_claim", "room": "room1"})
		case "/api/rooms/room1/ingest/pulse":
			calls.Add(1)
			w.WriteHeader(http.StatusGone)
		case "/api/rooms/room1/leave":
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Error("transfer after room expiration")
			w.WriteHeader(http.StatusGone)
		}
	}))
	defer server.Close()
	target := ingestTarget{Origin: server.URL, RoomID: "room1", Name: "朋友", Pass: "local-password"}
	f.bind(target)
	b := f.s.binding
	b.mu.Lock()
	l := b.current
	b.mu.Unlock()
	if !errors.Is(l.session.pulse(l.ctx), errUploadGone) {
		t.Fatal("expiration not noticed")
	}
	if calls.Load() != 1 || f.s.AutoUploadStatus().Active || l.ctx.Err() == nil || len(f.s.staging.claims(target.address())) != 0 {
		t.Fatal("expired room retained authority")
	}
}

func TestAutoUploadDeletedClipDoesNotExpireRoom(t *testing.T) {
	f := autoTest(t)
	target := f.relay(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	})
	bound := f.bind(target)
	b := f.s.binding
	b.mu.Lock()
	session := b.current.session
	b.mu.Unlock()
	for _, path := range []string{"/clips", "/clips/gone/chunks/0", "/clips/gone/restore"} {
		err := session.send(t.Context(), http.MethodPost, path, nil, 0, nil, http.StatusOK)
		if !errors.Is(err, errReceiptMissing) {
			t.Fatalf("%s: %v", path, err)
		}
		if status := f.s.AutoUploadStatus(); !status.Active || status.Generation != bound.Generation {
			t.Fatalf("deleted clip revoked other transfers: %+v", status)
		}
	}
}
