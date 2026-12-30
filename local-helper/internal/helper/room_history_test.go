package helper

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestRoomHistoryPrunesVerifiedOfflineOnly(t *testing.T) {
	f := autoTest(t)
	var mu sync.Mutex
	var checked []string
	seen := make(chan struct{})
	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input map[string]string
		if r.Method != "POST" || r.URL.Path != "/api/rooms/room1/viewer-status" || r.URL.RawQuery != "" || r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" ||
			json.NewDecoder(r.Body).Decode(&input) != nil || len(input) != 1 || input["member"] == "" {
			t.Error("unexpected status request")
			w.WriteHeader(400)
			return
		}
		member := input["member"]
		mu.Lock()
		checked = append(checked, member)
		mu.Unlock()
		if member != "proxy" {
			w.Header().Set("X-Room-Status", "1")
		}
		switch member {
		case "gone", "proxy":
			w.WriteHeader(404)
		case "revoked":
			w.WriteHeader(410)
		case "unavailable":
			w.WriteHeader(503)
		case "present":
			w.WriteHeader(204)
		case "offline":
			close(seen)
			w.WriteHeader(204)
		default:
			t.Error("unexpected member", member)
		}
	}))
	defer relay.Close()
	f.cfg.Pages, _ = NewLaunchPages(f.origin, relay.URL)
	room := roomAddress{Origin: relay.URL, RoomID: "room1"}
	for _, member := range []string{"offline", "present", "proxy", "unavailable", "revoked", "gone"} {
		_, status := f.s.viewers.register(roomViewer{roomAddress: room, Member: member, Name: "同名"}, member, "private_"+member, "", 1)
		if status != 200 {
			t.Fatal(status)
		}
	}
	f.start()
	select {
	case <-seen:
	case <-time.After(2 * time.Second):
		t.Fatal("helper restart did not check recent members")
	}
	mu.Lock()
	defer mu.Unlock()
	if len(checked) != 6 {
		t.Fatal("unexpected probes", checked)
	}
	var kept []string
	for _, r := range f.s.recentRooms(f.origin) {
		kept = append(kept, r.Member)
	}
	slices.Sort(kept)
	if strings.Join(kept, ",") != "offline,present,proxy,unavailable" {
		t.Fatal("wrong retained history", kept)
	}
}

func TestRoomHistoryIgnoresLateStatusAndSkipsOnline(t *testing.T) {
	f := autoTest(t)
	checking, respond := make(chan struct{}), make(chan struct{})
	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var in struct{ Member string }
		if json.NewDecoder(r.Body).Decode(&in) != nil || in.Member != "returning" {
			t.Error("probe included online identity", in)
			w.WriteHeader(400)
			return
		}
		close(checking)
		<-respond
		w.Header().Set("X-Room-Status", "1")
		w.WriteHeader(410)
	}))
	defer relay.Close()
	release := sync.OnceFunc(func() { close(respond) })
	defer release()
	f.s.cfg.Pages, _ = NewLaunchPages(f.origin, relay.URL)
	room := roomAddress{Origin: relay.URL, RoomID: "room1"}
	member := roomViewer{roomAddress: room, Member: "returning", Name: "玩家"}
	v := &f.s.viewers
	v.register(roomViewer{roomAddress: room, Member: "active", Name: "玩家"}, "tab", "activeGrant", "", 1)
	v.register(member, "old", "oldGrant", "", 1)
	v.forget(member, "old", "oldGrant", false)
	done := make(chan struct{})
	go func() { defer close(done); f.s.checkRecent(t.Context(), 0) }()
	select {
	case <-checking:
	case <-time.After(2 * time.Second):
		t.Fatal("no history probe")
	}
	if _, status := v.register(member, "new", "newGrant", "", 2); status != 200 {
		t.Fatal(status)
	}
	release()
	<-done
	if len(f.s.workspaceViewers("")) != 2 {
		t.Fatal("viewer removed")
	}
	v.forget(member, "new", "newGrant", false)
	if history := f.s.recentRooms(""); len(history) != 1 || history[0].Member != "returning" {
		t.Fatal("stale result removed newer identity", history)
	}
}

func TestRoomHistoryCancelsStartupOnClose(t *testing.T) {
	f := autoTest(t)
	started, cancelled := make(chan struct{}), make(chan struct{})
	release := make(chan struct{})
	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = readBody(r)
		close(started)
		select {
		case <-r.Context().Done():
			close(cancelled)
		case <-release:
		}
	}))
	defer relay.Close()
	defer close(release)
	f.cfg.Pages, _ = NewLaunchPages(f.origin, relay.URL)
	f.s.viewers.register(roomViewer{roomAddress: roomAddress{Origin: relay.URL, RoomID: "room1"}, Member: "returning", Name: "玩家"}, "tab", "grant", "", 1)
	f.start()
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("no startup check")
	}
	f.s.Close()
	f.s = nil
	select {
	case <-cancelled:
	case <-time.After(time.Second):
		t.Fatal("probe not cancelled on close")
	}
}

func TestRoomHistoryRotatesBoundedBatches(t *testing.T) {
	f := autoTest(t)
	var mu sync.Mutex
	probes := map[string]int{}
	count := 0
	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var in struct{ Member string }
		if json.NewDecoder(r.Body).Decode(&in) != nil {
			t.Error("invalid body")
		}
		mu.Lock()
		probes[in.Member]++
		count++
		mu.Unlock()
		w.Header().Set("X-Room-Status", "1")
		w.WriteHeader(204)
	}))
	defer relay.Close()
	f.s.cfg.Pages, _ = NewLaunchPages(f.origin, relay.URL)
	room := roomAddress{Origin: relay.URL, RoomID: "room1"}
	for i := 0; i < historyBatch+2; i++ {
		member := string(rune('a' + i))
		view := roomViewer{roomAddress: room, Member: member, Name: "同名"}
		f.s.viewers.register(view, "tab", "grant", "", 1)
		f.s.viewers.forget(view, "tab", "grant", false)
	}
	for i := 0; i < 5; i++ {
		f.s.recentRooms("")
	}
	cursor := f.s.checkRecent(t.Context(), 0)
	mu.Lock()
	first := count
	mu.Unlock()
	if first != historyBatch {
		t.Fatal("wrong probe count", first)
	}
	f.s.checkRecent(t.Context(), cursor)
	mu.Lock()
	defer mu.Unlock()
	if count != 2*historyBatch || len(probes) != historyBatch+2 {
		t.Fatal("starved older identities or overran budget", probes)
	}
}
