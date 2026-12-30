package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackliu1111/apex-fps-mvp/review-room/internal/rollout"
)

func TestRollingSlotsShareTheDefaultStorageBudget(t *testing.T) {
	t.Setenv("REVIEW_ROOM_STORAGE_LIMIT_BYTES", "")
	for slot, expected := range map[string]int64{"": defaultStorageLimit, "a": defaultStorageLimit / 2, "b": defaultStorageLimit / 2} {
		if limit, err := instanceStorageLimit(slot); err != nil || limit != expected {
			t.Errorf("slot %q got %d (%v), want %d", slot, limit, err, expected)
		}
	}
	t.Setenv("REVIEW_ROOM_STORAGE_LIMIT_BYTES", "12345")
	if limit, err := instanceStorageLimit("b"); err != nil || limit != 12345 {
		t.Fatalf("explicit per-process budget got %d (%v)", limit, err)
	}
	t.Setenv("REVIEW_ROOM_STORAGE_LIMIT_BYTES", "-20")
	if _, err := instanceStorageLimit("b"); err == nil {
		t.Fatal("accepted a negative storage limit")
	}
}

func TestDrainWaitsForAPendingCreate(t *testing.T) {
	state := filepath.Join(t.TempDir(), "active")
	if err := os.WriteFile(state, []byte("a\n"), 0600); err != nil {
		t.Fatal(err)
	}
	s := newWorkspaceTestServer(t, "")
	s.slot, s.slotState = "a", state
	a := httptest.NewServer(s.handler())
	t.Cleanup(a.Close)
	b := httptest.NewServer(http.NotFoundHandler())
	t.Cleanup(b.Close)
	g, err := rollout.NewGateway(a.Listener.Addr().String(), b.Listener.Addr().String(), state, false)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	reader, writer := io.Pipe()
	defer writer.Close()
	started := make(chan struct{})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.URL+"/api/rooms/workspace", reader)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Expect", "100-continue")
	trace := &httptrace.ClientTrace{Got100Continue: func() { close(started) }}
	done := make(chan int, 1)
	go func() {
		resp, err := http.DefaultClient.Do(req.WithContext(httptrace.WithClientTrace(ctx, trace)))
		if err != nil {
			done <- 0
			return
		}
		resp.Body.Close()
		done <- resp.StatusCode
	}()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("workspace did not begin reading the request body")
	}
	if err := os.WriteFile(state, []byte("b\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if g.Drained("a") == nil {
		t.Fatal("unregistered workspace accepted before cutover ignored by drain")
	}
	writer.Close()
	if status := <-done; status != 400 {
		t.Fatalf("empty create request returned %d", status)
	}
	if err := g.Drained("a"); err != nil {
		t.Fatal(err)
	}
}

func newRolloutTestGateway(t *testing.T) (*rollout.Gateway, *fixture, *fixture) {
	t.Helper()
	state := filepath.Join(t.TempDir(), "active")
	start := func(slot string) *httptest.Server {
		s := newWorkspaceTestServer(t, "")
		s.slot, s.slotState = slot, state
		up := httptest.NewServer(s.handler())
		t.Cleanup(up.Close)
		return up
	}
	a, b := start("a"), start("b")
	g, err := rollout.NewGateway(a.Listener.Addr().String(), b.Listener.Addr().String(), state, false)
	if err != nil {
		t.Fatal(err)
	}
	edge := httptest.NewServer(g)
	t.Cleanup(edge.Close)
	return g, &fixture{url: edge.URL}, &fixture{url: a.URL}
}

func TestSlotSwitchKeepsExistingRooms(t *testing.T) {
	g, f, a := newRolloutTestGateway(t)
	switchTo := func(slot string) {
		t.Helper()
		if err := g.Activate(slot); err != nil {
			t.Fatal(err)
		}
	}
	switchTo("a")
	host := f.create(t, "")
	if len(host.Room) != 16 || host.Room[0] != 'a' {
		t.Fatal("old room did not get slot A")
	}
	original := f.connect(t, host)
	readState(t, original, host.Member, 1, 1)
	media, err := os.ReadFile("../tests/fixtures/recordings-v1/B.mp4")
	if err != nil {
		t.Fatal(err)
	}
	clip := addClip(t, f, host, int64(len(media)), "B.mp4")
	path := "/api/rooms/" + host.Room
	chunk := path + "/clips/" + clip.ID + "/chunks/0"
	switchTo("b")
	switchTo("b")
	if g.Drained("a") == nil || g.Drained("b") == nil {
		t.Fatal("active or occupied slot reported drained")
	}
	for _, route := range []string{"/api/rooms", "/api/rooms/workspace"} {
		a.post(t, route, "", map[string]string{"name": "Stale"}, 503)
	}
	later := f.create(t, "")
	if len(later.Room) != 16 || later.Room[0] != 'b' {
		t.Fatal("new room did not get slot B")
	}
	readState(t, f.connect(t, later), later.Member, 1, 1)
	for route, want := range map[string]string{"/api/version": "b", path + "/version": "a"} {
		var version rollout.Version
		if err := json.Unmarshal(clipRequest(t, f, "GET", route, "", nil, 200), &version); err != nil || version.Slot != want {
			t.Fatalf("%s returned %+v, expected %s: %v", route, version, want, err)
		}
	}

	guest := f.join(t, host, "Guest")
	gws := f.connect(t, guest)
	readState(t, original, host.Member, 2, 2)
	readState(t, gws, host.Member, 2, 2)
	clipRequest(t, f, "PUT", chunk, host.Token, media, 204)
	if !bytes.Equal(clipRequest(t, f, "GET", chunk, guest.Token, nil, 200), media) {
		t.Fatal("switched room lost the original recording")
	}
	sendClipCommand(t, original, map[string]any{"type": "seek", "clipId": clip.ID, "mediaTime": 1.25})
	readArrangement(t, gws, func(s snapshot) bool { return s.Playback.Action == "seek" && s.Playback.MediaTime == 1.25 })
	readState(t, f.connect(t, host), host.Member, 2, 2)
	ingest := f.post(t, path+"/ingest", "", map[string]string{"name": "Workbench", "pass": host.Pass}, 201)
	for _, member := range []admission{ingest, guest, host} {
		f.post(t, path+"/leave", member.Token, nil, 204)
	}
	if err := g.Drained("a"); err != nil {
		t.Fatal(err)
	}

	var work workspaceAdmission
	body := clipRequest(t, f, "POST", "/api/rooms/workspace", "", []byte(`{"name":"Alice"}`), 201)
	if err := json.Unmarshal(body, &work); err != nil || !strings.HasPrefix(work.Room, "b") {
		t.Fatal("workspace did not use the active slot")
	}
	switchTo("a")
	f.post(t, "/api/rooms/"+later.Room+"/leave", later.Token, nil, 204)
	f.post(t, "/api/rooms/"+work.Room+"/leave", work.Token, nil, 204)
	if g.Drained("b") == nil {
		t.Fatal("unclaimed workspace handoff ignored by drain")
	}
	claimed := f.post(t, "/api/rooms/"+work.Room+"/handoff", "", map[string]string{"code": work.Handoff}, 201)
	readState(t, f.connect(t, claimed), claimed.Member, 1, 1)
	f.post(t, "/api/rooms/"+work.Room+"/leave", claimed.Token, nil, 204)
	if err := g.Drained("b"); err != nil {
		t.Fatal(err)
	}
}

func TestReleaseConfiguration(t *testing.T) {
	for _, tc := range []struct{ slot, state, addr string }{
		{"x", t.TempDir(), "127.0.0.1:8080"},
		{"a", "", "127.0.0.1:8080"},
		{"", t.TempDir(), "127.0.0.1:8080"},
		{"a", t.TempDir(), "0.0.0.0:9090"},
	} {
		if validateSlot(tc.slot, tc.state, tc.addr) == nil {
			t.Fatalf("accepted invalid slot config %v", tc)
		}
	}
	if err := validateSlot("", "", "0.0.0.0:8080"); err != nil {
		t.Fatal("unexpected change to standalone mode", err)
	}
	for _, name := range []string{"", "a"} {
		s := newWorkspaceTestServer(t, "")
		s.slot, s.slotState = name, t.TempDir()
		backend := httptest.NewServer(s.handler())
		t.Cleanup(backend.Close)
		req, _ := http.NewRequest(http.MethodGet, backend.URL+rollout.StatusPath, nil)
		if name == "" {
			req.Header.Set(rollout.StatusHeader, "1")
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound {
			t.Fatal("operator status exposed to regular requests")
		}
	}
}

func TestDeferredPageKeepsItsAssetsAcrossCutover(t *testing.T) {
	g, f, a := newRolloutTestGateway(t)
	get := func(path string) []byte {
		t.Helper()
		return clipRequest(t, f, "GET", path, "", nil, 200)
	}
	openPage := func(slot string) string {
		t.Helper()
		if err := g.Activate(slot); err != nil {
			t.Fatal(err)
		}
		var version rollout.Version
		if err := json.Unmarshal(get("/api/version"), &version); err != nil {
			t.Fatal(err)
		}
		prefix := "/_web/" + slot + "/" + version.Web + "/"
		page := string(get("/"))
		if !strings.Contains(page, `src="`+prefix+`room.js"`) || !strings.Contains(page, `href="`+prefix+`room.css"`) {
			t.Fatalf("page missing release-specific entry assets for %s", prefix)
		}
		return prefix
	}
	old := openPage("a")
	current := openPage("b")
	for _, name := range []string{
		"room.js", "room.css", "opfs-worker.mjs", "upload-worker.mjs",
		"cut/local-helper-client.mjs", "cut/recording-client.mjs",
		"cut/recording-delivery-status.mjs", "cut/media-time.mjs", "cut/ui-feedback.mjs",
	} {
		if !bytes.Equal(get(old+name), get(current+name)) {
			t.Errorf("the same build served different %s", name)
		}
	}
	clipRequest(t, a, "GET", current+"room.js", "", nil, 404)
	for _, path := range []string{
		"/_web/a/retired/room.js", "/_web/x/version/room.js", old + "api/version",
		old + "internal/review-slot", old + "index.html", old + "cut%2Finference-worker.js",
		old + "manual-cut-engine.mjs", old + "auto-cut-engine.mjs",
		old + "cut/inference-worker.js", old + "assets/efficientsed/model.json",
	} {
		clipRequest(t, f, "GET", path, "", nil, 404)
	}
}
