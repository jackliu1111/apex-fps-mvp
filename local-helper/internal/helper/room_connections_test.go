package helper

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestTrayRoomSelection(t *testing.T) {
	f := autoTest(t)
	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		relayResponse(w, 200, map[string]any{"member": strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer private-grant"), "name": "同名", "epoch": 1})
	}))
	defer relay.Close()
	var calls []string
	opts := testTray(t, f.s, &calls)
	opts.Pages, _ = NewLaunchPages(f.origin, relay.URL)
	f.s.cfg.Pages = opts.Pages
	post := func(member, instance, action string) {
		data, _ := json.Marshal(map[string]string{"action": action, "origin": relay.URL, "roomId": "ROOM1234", "member": member, "instance": instance, "memberToken": "private-grant" + member, "name": "同名"})
		res := doReq(t, f.h, "POST", "/local-api/room-viewer", data, map[string]string{"Origin": relay.URL})
		if res.Code != 200 {
			t.Fatalf("registration status %d", res.Code)
		}
	}
	post("member-A", "tab-a", "announce")
	items := opts.items(t.Context())
	room := items[0].children[0]
	if !strings.Contains(room.title, "ROOM1234") || !strings.Contains(room.title, "同名") {
		t.Fatal("online viewer missing before binding", room.title)
	}
	runTrayItem(t, items[1].children[0])
	runTrayItem(t, room)
	workspace, _ := url.Parse(calls[0])
	back, _ := url.Parse(calls[1])
	if workspace.Query().Get("recording") != f.s.offline.TrayStatus().Jobs[0].ID {
		t.Fatal("room selection did not open the requested recording")
	}
	if workspace.Query().Get("seat") != "member-A" || workspace.Query().Get("room") != "ROOM1234" || back.Query().Get("room") != "ROOM1234" || !strings.HasPrefix(back.Fragment, "viewer=") || strings.Contains(strings.Join(calls, " "), "private-grant") {
		t.Fatal("wrong tray links")
	}
	post("member-B", "tab-b", "announce")
	items = opts.items(t.Context())
	recent := items[1].children
	all := recent[len(recent)-1]
	for _, item := range []trayItem{items[0], recent[0], all, items[3]} {
		if item.run != nil || len(item.children) < 2 || item.children[0].title == item.children[1].title {
			t.Fatal("ambiguous tray item", item.title)
		}
	}
	runTrayItem(t, all.children[1])
	if !strings.Contains(calls[2], "seat=member-B") {
		t.Fatal(calls[2])
	}
	post("member-A", "tab-a", "forget")
	if room.run() == nil {
		t.Fatal("stale menu opened another seat")
	}
}

func TestRoomEventsShareRecordingStream(t *testing.T) {
	f := autoTest(t)
	f.cfg.Pages, _ = NewLaunchPages(f.origin, "http://127.0.0.1:18811/")
	f.start()
	srv := httptest.NewServer(f.h)
	defer srv.Close()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", srv.URL+"/local-api/recordings/events", nil)
	req.Host = f.s.ListenAddr()
	req.Header.Set("Origin", f.origin)
	req.Header.Set("X-Helper-Token", f.s.Token())
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatal(res.Status)
	}
	events := make(chan string, 20)
	go func() {
		defer close(events)
		scanner := bufio.NewScanner(res.Body)
		for scanner.Scan() {
			if scanner.Text() == "event: room-change" && scanner.Scan() {
				select {
				case events <- scanner.Text():
				case <-ctx.Done():
					return
				}
			}
		}
	}()
	expect := func() {
		t.Helper()
		select {
		case data := <-events:
			if data != "data: {}" {
				t.Fatal("room event must not contain credentials", data)
			}
		case <-time.After(4 * time.Second):
			t.Fatal("missing room invalidation")
		}
	}
	v := &f.s.viewers
	seat := roomViewer{roomAddress: roomAddress{Origin: "http://127.0.0.1:18811", RoomID: "ROOM1234"}, Member: "member-A", Name: "玩家", CreationID: "opaque"}
	id, status := v.register(seat, "tab", "grant", "", 1)
	if status != 200 || id.ViewerID == "" {
		t.Fatal("registration failed")
	}
	expect()
	pending := v.subscribe()
	v.register(seat, "tab", "grant", "", 1)
	if v.subscribe() != pending {
		t.Fatal("heartbeat triggered unnecessary change")
	}
	v.mu.Lock()
	v.seats[0].until = time.Now().Add(10 * time.Millisecond)
	v.scheduleExpiryLocked()
	v.mu.Unlock()
	expect()
	if len(f.s.workspaceViewers(f.origin)) != 0 {
		t.Fatal("expired seat still visible")
	}
	v.register(seat, "tab", "grant", "", 1)
	expect()
	v.forget(seat, "tab", "grant", false)
	expect()
	target := f.relay(func(w http.ResponseWriter, r *http.Request) { t.Error("unexpected request") })
	generation := f.bind(target).Generation
	expect()
	done := v.subscribe()
	if err := f.s.StopAutoUpload(generation); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	default:
		t.Fatal("stop did not invalidate room status")
	}
}

func TestRoomClaimScopedToBoundGuest(t *testing.T) {
	f := autoTest(t)
	var admitCount atomic.Int32
	var originalAttempt atomic.Value
	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/rooms/room1/viewer-check":
			relayResponse(w, 200, map[string]any{"member": "A", "name": "朋友", "epoch": 1})
		case "/api/rooms/room1/ingest":
			relayResponse(w, 201, map[string]string{"room": "room1", "token": "private_ingest", "claimToken": "private_claim", "pass": "private_pass"})
		case "/api/rooms/room1/clips":
			f.clip(w, "guestClip")
		case "/api/rooms/room1/join":
			var body struct{ Pass, ClaimToken, Attempt string }
			if json.NewDecoder(r.Body).Decode(&body) != nil || body.Pass != "private_pass" || body.ClaimToken != "private_claim" {
				t.Error("wrong invitation claim")
			}
			if len(body.Attempt) < 16 {
				t.Error("missing guest attempt")
			}
			if admitCount.Add(1) == 1 {
				originalAttempt.Store(body.Attempt)
			} else if originalAttempt.Load() != body.Attempt {
				t.Error("rotated same admission attempt")
			}
			member := "A"
			if admitCount.Load() == 1 {
				member = "expired"
			}
			relayResponse(w, 201, map[string]any{"room": "room1", "member": member, "token": "private_seat", "epoch": 0})
		default:
			w.WriteHeader(204)
		}
	}))
	defer relay.Close()
	f.s.cfg.Pages, _ = NewLaunchPages(f.origin, relay.URL)
	binding := f.bind(ingestTarget{Control: testControl, Origin: relay.URL, RoomID: "room1", Pass: "private_pass", Name: "朋友"})
	artifact := f.write(stageWriteRequest{f.key, stagePrivate, "B.mp4"})
	f.s.binding.mu.Lock()
	session := f.s.binding.current.session
	f.s.binding.mu.Unlock()
	job, err := f.s.staging.enqueue(t.Context(), session, artifact.ID, "invitation", 0, func() bool { return true })
	if err != nil || job.Member != "" || job.InvitationID == "" {
		t.Fatal("missing unclaimed job", err)
	}
	f.wait(job.ID, uploadComplete)
	v, status := f.s.viewers.register(roomViewer{roomAddress: roomAddress{Origin: relay.URL, RoomID: "room1"}, Member: "A", Name: "朋友"}, "tab", "grant", "", 1)
	if status != 200 {
		t.Fatal(status)
	}
	claims := func(member string, want int) {
		t.Helper()
		body, _ := json.Marshal(map[string]string{"member": member, "control": v.control, "roomId": "room1"})
		res := doReq(t, f.h, "POST", stagingPath+"/claims", body, map[string]string{"Origin": relay.URL})
		if member != "A" && res.Code == 403 {
			return
		}
		var out struct{ ClaimTokens []string }
		if res.Code != 200 || json.Unmarshal(res.Body.Bytes(), &out) != nil || len(out.ClaimTokens) != want {
			t.Fatal("wrong claim visibility", member, res.Code)
		}
	}
	claims("A", 0)
	input, _ := json.Marshal(map[string]any{"origin": relay.URL, "roomId": "room1", "generation": binding.Generation, "control": testControl})
	for _, want := range []int{200, 200} {
		res := doReq(t, f.h, "POST", "/local-api/bound-room", input, map[string]string{"Origin": relay.URL})
		var seat struct{ Epoch *uint64 }
		if res.Code != want || json.Unmarshal(res.Body.Bytes(), &seat) != nil || seat.Epoch == nil || *seat.Epoch != 0 {
			t.Fatal("bad return status or epoch", res.Code)
		}
		if f.s.AutoUploadStatus().Member != "" {
			t.Fatal("reservation claimed before first socket")
		}
	}
	claims("A", 0)
	body, _ := json.Marshal(map[string]string{"action": "announce", "origin": relay.URL, "roomId": "room1", "name": "朋友", "member": "A", "memberToken": "grant", "instance": "tab"})
	if doReq(t, f.h, "POST", "/local-api/room-viewer", body, map[string]string{"Origin": relay.URL}).Code != 200 || f.s.AutoUploadStatus().Member != "A" {
		t.Fatal("missing confirmation")
	}
	claims("A", 1)
	if delivered, ok := f.s.staging.delivery(job.ID); !ok || delivered.Member != "A" || delivered.InvitationID != "" {
		t.Fatal("invitation receipt lost its author")
	}
	claims("B", 0)
	if admitCount.Load() != 2 {
		t.Fatal("missing idempotent admission retry")
	}
}
