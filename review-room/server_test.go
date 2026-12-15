package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

type fixture struct {
	url, root string
	clock     atomic.Int64
}

func setup(t *testing.T, key string) *fixture {
	t.Helper()
	return setupWithStorage(t, key, 0, 10*time.Millisecond)
}

func setupWithStorage(t *testing.T, key string, storageLimit int64, sweepInterval time.Duration) *fixture {
	t.Helper()
	f := &fixture{root: t.TempDir()}
	limits, err := newStorageLimits(storageLimit)
	if err != nil {
		t.Fatal(err)
	}
	s := &server{
		limits:        limits,
		root:          f.root,
		key:           key,
		rooms:         map[string]*room{},
		now:           func() time.Time { return time.Unix(0, f.clock.Load()) },
		sweepInterval: sweepInterval,
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); s.reap(ctx) }()
	h := httptest.NewServer(s.handler())
	f.url = h.URL
	t.Cleanup(func() { cancel(); <-done; h.Close() })
	return f
}

func (f *fixture) post(t *testing.T, path, token string, fields map[string]string, want int) admission {
	t.Helper()
	body, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequest("POST", f.url+path, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != want {
		t.Fatalf("%s: got %d (%s), want %d", path, resp.StatusCode, data, want)
	}
	var a admission
	if want == 201 {
		if err := json.Unmarshal(data, &a); err != nil {
			t.Fatal(err)
		}
		if a.Token == "" || a.Member == "" || a.Pass == "" || a.Room == "" || a.Invite != "/?room="+a.Room {
			t.Fatalf("incomplete admission: %s", data)
		}
	} else if want >= 400 {
		var failure struct{ Error string }
		if json.Unmarshal(data, &failure) != nil || failure.Error == "" {
			t.Fatal("missing error message")
		}
	}
	return a
}

func (f *fixture) create(t *testing.T, key string) admission {
	return f.post(t, "/api/rooms", "", map[string]string{"name": "Host", "key": key}, 201)
}

func (f *fixture) join(t *testing.T, a admission, name string) admission {
	return f.post(t, "/api/rooms/"+a.Room+"/join", "", map[string]string{"name": name, "pass": a.Pass}, 201)
}

func (f *fixture) connect(t *testing.T, a admission, sourceClipIDs ...string) *websocket.Conn {
	t.Helper()
	return f.connectMode(t, a, nil, sourceClipIDs...)
}

func (f *fixture) connectMode(t *testing.T, a admission, mode *bool, sourceClipIDs ...string) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(f.url, "http")+"/api/rooms/"+a.Room+"/socket", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ws.CloseNow() })
	auth := map[string]any{"token": a.Token, "sourceClipIds": sourceClipIDs}
	if mode != nil {
		auth["p2p"] = *mode
	}
	if err = wsjson.Write(ctx, ws, auth); err != nil {
		t.Fatal(err)
	}
	return ws
}

func readState(t *testing.T, ws *websocket.Conn, host string, online, total int) snapshot {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	for {
		var state snapshot
		if err := wsjson.Read(ctx, ws, &state); err != nil {
			t.Fatal(err)
		}
		onlineCount := 0
		for _, m := range state.Members {
			if m.Online {
				onlineCount++
			}
		}
		if state.Host == host && onlineCount == online && len(state.Members) == total {
			return state
		}
	}
}

func closed(t *testing.T, ws *websocket.Conn, want websocket.StatusCode) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	for {
		_, _, err := ws.Read(ctx)
		if err == nil {
			continue
		}
		if websocket.CloseStatus(err) != want {
			t.Fatalf("close: got %v, want %d", err, want)
		}
		break
	}
}

func checkRemoved(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("%s still present or inaccessible: %v", path, err)
	}
}

func TestAdmissionPresenceAndSuccession(t *testing.T) {
	f := setup(t, "secret")
	f.post(t, "/api/rooms", "", map[string]string{"name": "   ", "key": "secret"}, 400)
	f.post(t, "/api/rooms", "", map[string]string{"name": strings.Repeat("队", 33), "key": "secret"}, 400)
	f.post(t, "/api/rooms", "", map[string]string{"name": "Host"}, 403)
	host := f.create(t, "secret")
	if strings.ContainsAny(host.Pass, "-_0O1lI") {
		t.Fatalf("passcode contains ambiguous characters: %q", host.Pass)
	}
	path := "/api/rooms/" + host.Room
	f.post(t, path+"/join", "", map[string]string{"name": "Guest", "pass": "bad"}, 403)
	unauthorized := host
	unauthorized.Token = "invalid"
	closed(t, f.connect(t, unauthorized), sessionEnded)
	f.post(t, path+"/leave", "invalid", nil, 401)
	hws := f.connect(t, host)
	readState(t, hws, host.Member, 1, 1)
	var guests []admission
	var sockets []*websocket.Conn
	for i := 0; i < 5; i++ {
		pass := host.Pass
		if i == 0 {
			pass = "  " + host.Pass + " \n"
		}
		guest := f.post(t, path+"/join", "", map[string]string{"name": fmt.Sprint("Guest ", i), "pass": pass}, 201)
		guests = append(guests, guest)
		ws := f.connect(t, guest)
		sockets = append(sockets, ws)
		readState(t, ws, host.Member, i+2, i+2)
	}
	state := readState(t, hws, host.Member, 6, 6)
	colors := map[string]bool{}
	for _, m := range state.Members {
		if m.Color == "" || colors[m.Color] {
			t.Fatal("members must have distinct colors")
		}
		colors[m.Color] = true
	}
	f.post(t, path+"/join", "", map[string]string{"name": "Seventh", "pass": host.Pass}, 409)
	sockets[0].CloseNow()
	disconnected := readState(t, hws, host.Member, 5, 6)
	if disconnected.Members[1].Online || disconnected.Members[1].Pending {
		t.Fatal("disconnected member should be marked offline (not pending) during grace window")
	}
	f.clock.Add(int64(29 * time.Second))
	sockets[0] = f.connect(t, guests[0])
	state2 := readState(t, sockets[0], host.Member, 6, 6)
	if state.Members[1] != state2.Members[1] {
		t.Fatal("reconnect changed identity or color")
	}
	// Replacing a live transport must survive the old handler's delayed teardown.
	newHost := f.connect(t, host)
	closed(t, hws, socketReplaced)
	readState(t, newHost, host.Member, 6, 6)
	f.post(t, path+"/leave", host.Token, nil, 204)
	for _, ws := range sockets {
		readState(t, ws, guests[0].Member, 5, 5)
	}
	// Chained host succession when the second host also leaves.
	f.post(t, path+"/leave", guests[0].Token, nil, 204)
	for _, ws := range sockets[1:] {
		readState(t, ws, guests[1].Member, 4, 4)
	}
	for _, g := range guests[1:] {
		f.post(t, path+"/leave", g.Token, nil, 204)
	}
	checkRemoved(t, filepath.Join(f.root, host.Room))
	f.post(t, path+"/join", "", map[string]string{"name": "Guest", "pass": host.Pass}, 404)
}

func TestIdleExpiryWithoutTraffic(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	dir := filepath.Join(f.root, host.Room)
	if err := os.WriteFile(filepath.Join(dir, "clip.part"), []byte("data"), 0600); err != nil {
		t.Fatal(err)
	}
	f.clock.Add(int64(59 * time.Minute))
	guest := f.join(t, host, "Guest")
	gws := f.connect(t, guest)
	readState(t, gws, host.Member, 2, 2)
	f.clock.Add(int64(time.Hour - time.Nanosecond))
	// A reconnect is transport maintenance and should not reset the idle clock.
	replacement := f.connect(t, guest)
	readState(t, replacement, host.Member, 2, 2)
	f.clock.Add(1)
	closed(t, ws, roomExpired)
	closed(t, replacement, roomExpired)
	checkRemoved(t, dir)
	closed(t, f.connect(t, host), roomExpired)
}

func TestDisconnectGraceAndAbandonedAdmissions(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	hws := f.connect(t, host)
	readState(t, hws, host.Member, 1, 1)
	pending := f.join(t, host, "No socket")
	// An unconnected seat counts toward the cap, so it must be visible to everyone.
	withPending := readState(t, hws, host.Member, 1, 2)
	if p := withPending.Members[1]; p.ID != pending.Member || p.Online || !p.Pending {
		t.Fatalf("unconnected admission should be published as pending: %+v", p)
	}
	guest := f.join(t, host, "Online")
	gws := f.connect(t, guest)
	both := readState(t, gws, host.Member, 2, 3)
	if g := both.Members[2]; g.ID != guest.Member || g.Pending {
		t.Fatalf("connected guest should not be pending: %+v", g)
	}
	hws.CloseNow()
	offlineHost := readState(t, gws, host.Member, 1, 3)
	if offlineHost.Members[0].ID != host.Member || offlineHost.Members[0].Online {
		t.Fatal("host should remain visible as offline during grace window")
	}
	// Still alive at 29s: neither pending admission nor disconnected host expired yet.
	f.clock.Add(int64(29 * time.Second))
	time.Sleep(40 * time.Millisecond)
	dir := filepath.Join(f.root, host.Room)
	if _, err := os.Stat(dir); err != nil {
		t.Fatalf("room dir removed early: %v", err)
	}
	f.clock.Add(int64(time.Second))
	readState(t, gws, guest.Member, 1, 1)
	closed(t, f.connect(t, pending), sessionEnded)
	closed(t, f.connect(t, host), sessionEnded)
	gws.Close(websocket.StatusNormalClosure, "bye")
	// Wait until the last transport's disconnect deadline has been recorded and swept.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		f.clock.Add(int64(30 * time.Second))
		if _, err := os.Stat(dir); os.IsNotExist(err) {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatal("empty room directory still exists")
}

func TestSoleHostLeaveDestroysRoomImmediately(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	hws := f.connect(t, host)
	readState(t, hws, host.Member, 1, 1)
	dir := filepath.Join(f.root, host.Room)
	f.post(t, "/api/rooms/"+host.Room+"/leave", host.Token, nil, 204)
	closed(t, hws, sessionEnded)
	checkRemoved(t, dir)
	f.post(t, "/api/rooms/"+host.Room+"/leave", host.Token, nil, 404)
}

func TestEmbeddedEntryAndGateConfiguration(t *testing.T) {
	for _, key := range []string{"", "private"} {
		f := setup(t, key)
		resp, err := http.Get(f.url + "/api/config")
		if err != nil {
			t.Fatal(err)
		}
		var cfg struct{ KeyRequired bool }
		err = json.NewDecoder(resp.Body).Decode(&cfg)
		resp.Body.Close()
		if err != nil || cfg.KeyRequired != (key != "") {
			t.Fatalf("config: %v, %v", cfg, err)
		}
		for _, path := range []string{
			"/?room=example", "/room.css", "/room.js", "/silence.wav",
			"/arena.css", "/flow.js", "/preview.mjs", "/replay.mp4", "/replay-poster.jpg", "/replay-strip.jpg",
		} {
			resp, err := http.Get(f.url + path)
			if err != nil {
				t.Fatal(err)
			}
			data, err := io.ReadAll(resp.Body)
			cc := resp.Header.Get("Cache-Control")
			etag := resp.Header.Get("ETag")
			resp.Body.Close()
			if err != nil || resp.StatusCode != 200 || len(data) == 0 {
				t.Fatalf("missing embedded resource %s: %d, %v", path, resp.StatusCode, err)
			}
			if !strings.Contains(cc, "no-cache") {
				t.Fatalf("embedded resource %s Cache-Control = %q, want no-cache", path, cc)
			}
			if etag == "" {
				t.Fatalf("embedded resource %s missing ETag", path)
			}
			req, err := http.NewRequest("GET", f.url+path, nil)
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("If-None-Match", etag)
			reval, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			revalBody, err := io.ReadAll(reval.Body)
			reval.Body.Close()
			if err != nil || reval.StatusCode != http.StatusNotModified || len(revalBody) != 0 {
				t.Fatalf("conditional GET %s = %d (%d bytes), want 304 empty", path, reval.StatusCode, len(revalBody))
			}
		}
	}
}
