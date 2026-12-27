package main

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

type directState struct {
	snapshot
	Type, From, Error string
	Signal            json.RawMessage
}

func waitDirect(t *testing.T, ws *websocket.Conn, match func(directState) bool) directState {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), clipTestTimeout)
	defer cancel()
	var last directState
	for {
		var state directState
		if err := wsjson.Read(ctx, ws, &state); err != nil {
			t.Fatalf("last frame %+v: %v", last, err)
		}
		if match(state) {
			return state
		}
		last = state
	}
}

func directClip(t *testing.T, f *fixture, a admission) string {
	t.Helper()
	data := clipRequest(t, f, "POST", "/api/rooms/"+a.Room+"/clips", a.Token,
		[]byte(`{"name":"match.mkv","size":4194305,"duration":2.5,"width":3840,"height":2160,"preferDirect":true}`), 201)
	var clip struct{ ID string }
	if err := json.Unmarshal(data, &clip); err != nil {
		t.Fatal(err)
	}
	return clip.ID
}

func TestDirectWaitsForDemandAndRelaysJustMissingChunks(t *testing.T) {
	f := setup(t, "")
	on, off := true, false
	host := f.create(t, "")
	ws := f.connectMode(t, host, &on)
	initial := waitDirect(t, ws, func(s directState) bool { return len(s.Members) == 1 })
	if !initial.Members[0].P2P || initial.StunURLs == nil || len(initial.StunURLs) != 0 {
		t.Errorf("missing P2P capability or default STUN list: %+v", initial)
	}
	id := directClip(t, f, host)
	first := waitDirect(t, ws, func(s directState) bool { return len(s.Clips) == 1 })
	if first.UploadFocus != "" || first.DownloadFocus != "" || !first.Clips[0].PreferDirect || first.Clips[0].Interrupted ||
		!slices.Equal(first.Clips[0].RelayNeeded, []bool{false, false}) {
		t.Fatalf("a direct source alone should be idle and available: %+v", first)
	}

	guest := f.join(t, host, "Guest")
	gws := f.connectMode(t, guest, &off)
	state := waitDirect(t, gws, func(s directState) bool { return len(s.Clips) == 1 })
	if state.UploadFocus != "" || state.DownloadFocus != "" {
		t.Fatal("relay-only peers still announce their missing indices")
	}
	sendClipCommand(t, gws, map[string]any{"type": "media_progress", "clipId": id, "progress": float64(chunkBytes) / (chunkBytes + 1), "route": "direct"})
	sendClipCommand(t, gws, map[string]any{"type": "relay_need", "clipId": id, "indices": []int{1}})
	active := waitDirect(t, ws, func(s directState) bool { return s.UploadFocus == id })
	if !slices.Equal(active.Clips[0].RelayNeeded, []bool{false, true}) || active.Clips[0].Routes[guest.Member] != "direct" {
		t.Fatalf("bad request or last committed route: %+v", active)
	}
	path := "/api/rooms/" + host.Room + "/clips/" + id + "/chunks/"
	clipRequest(t, f, "PUT", path+"0", host.Token, make([]byte, chunkBytes), 409)
	clipRequest(t, f, "PUT", path+"1", host.Token, []byte{7}, 204)
	allocated := waitDirect(t, gws, func(s directState) bool { return s.DownloadFocus == id && s.Clips[0].Ready[1] })
	if active.Clips[0].CloudGen != allocated.Clips[0].CloudGen || allocated.Clips[0].CloudGen == 0 {
		t.Fatalf("first relay allocation invalidated concurrent chunk keys: %d -> %d", active.Clips[0].CloudGen, allocated.Clips[0].CloudGen)
	}
	if got := clipRequest(t, f, "GET", path+"1", guest.Token, nil, 200); !slices.Equal(got, []byte{7}) {
		t.Fatal("missing tail")
	}
	sendClipCommand(t, gws, map[string]any{"type": "media_progress", "clipId": id, "progress": 1, "route": "relay"})
	done := waitDirect(t, ws, func(s directState) bool { return len(s.Clips) > 0 && s.Clips[0].Progress[guest.Member] == 1 })
	if done.UploadFocus != "" || done.DownloadFocus != "" || done.Clips[0].Interrupted ||
		done.Clips[0].Routes[guest.Member] != "relay" || slices.Contains(done.Clips[0].RelayNeeded, true) {
		t.Fatalf("completed partial relay still has work: %+v", done)
	}
}

func TestDirectSignalsArePrivateAndSocketBound(t *testing.T) {
	f := setup(t, "")
	mode := true
	host := f.create(t, "")
	hws := f.connectMode(t, host, &mode)
	guest := f.join(t, host, "Guest")
	gws := f.connectMode(t, guest, &mode)
	observer := f.join(t, host, "Observer")
	ows := f.connectMode(t, observer, &mode)
	for _, ws := range []*websocket.Conn{hws, gws, ows} {
		readState(t, ws, host.Member, 3, 3)
	}
	stranger := f.create(t, "")
	outside := f.connectMode(t, stranger, &mode)
	readState(t, outside, stranger.Member, 1, 1)
	send := func(to, signal string) {
		t.Helper()
		sendClipCommand(t, hws, map[string]any{"type": "rtc_signal", "to": to, "from": observer.Member, "signal": json.RawMessage(signal)})
	}
	const offer = `{"description":{"type":"offer","sdp":"v=0"}}`
	const candidate = `{"candidate":{"candidate":"candidate:1 1 udp","sdpMid":"0","sdpMLineIndex":0,"usernameFragment":"abcd"}}`
	const fallback = `{"fallback":true}`
	send(stranger.Member, offer)
	send(host.Member, offer)
	for _, invalid := range []string{
		`{"description":{"type":"invalid","sdp":"v=0"}}`,
		`{"description":{"type":"offer","sdp":"v=0"},"fallback":true}`,
		`{"description":{"type":"answer","sdp":"` + strings.Repeat("v", 17000) + `"}}`,
		`{"candidate":{"candidate":"` + strings.Repeat("x", 4100) + `"}}`,
		`{"fallback":true,"junk":true}`,
	} {
		send(guest.Member, invalid)
	}
	for _, payload := range []string{offer, candidate, fallback} {
		send(guest.Member, payload)
		got := waitDirect(t, gws, func(s directState) bool { return s.Type == "rtc_signal" })
		if got.From != host.Member || string(got.Signal) != payload {
			t.Fatalf("received untrusted identity or signal: %q %s", got.From, got.Signal)
		}
	}
	// A change from the same sender acts as an ordering barrier.
	sendClipCommand(t, hws, map[string]any{"type": "p2p_mode", "p2p": false})
	for _, ws := range []*websocket.Conn{hws, ows, gws} {
		waitDirect(t, ws, func(s directState) bool {
			if s.Type == "rtc_signal" {
				t.Fatal("direct signal leaked or duplicated")
			}
			return len(s.Members) == 3 && !s.Members[0].P2P
		})
	}
	sendClipCommand(t, outside, map[string]any{"type": "ping"})
	waitDirect(t, outside, func(s directState) bool {
		if s.Type == "rtc_signal" {
			t.Fatal("signal crossed rooms")
		}
		return s.Type == "pong"
	})
	send(guest.Member, offer)
	sendClipCommand(t, hws, map[string]any{"type": "p2p_mode", "p2p": true})
	waitDirect(t, gws, func(s directState) bool {
		if s.Type == "rtc_signal" {
			t.Fatal("disabled sender could negotiate")
		}
		return len(s.Members) == 3 && s.Members[0].P2P
	})
	gws.CloseNow()
	state := readState(t, hws, host.Member, 2, 2)
	if state.Members[1].ID != observer.Member {
		t.Fatal("offline member still advertises a peer")
	}
	legacy := f.connect(t, guest)
	if readState(t, legacy, host.Member, 3, 3).Members[1].P2P {
		t.Fatal("mode leaked across reconnect")
	}
	send(guest.Member, offer)
	sendClipCommand(t, hws, map[string]any{"type": "p2p_mode", "p2p": false})
	waitDirect(t, legacy, func(s directState) bool {
		if s.Type == "rtc_signal" {
			t.Fatal("disabled receiver got a signal")
		}
		return len(s.Members) == 3 && !s.Members[0].P2P
	})
}

func TestRelayDemandUnionAndCleanup(t *testing.T) {
	f := setup(t, "")
	on := true
	host := f.create(t, "")
	ws := f.connectMode(t, host, &on)
	readState(t, ws, host.Member, 1, 1)
	id := directClip(t, f, host)
	first := f.join(t, host, "First")
	one := f.connectMode(t, first, &on)
	second := f.join(t, host, "Second")
	two := f.connectMode(t, second, &on)
	readState(t, ws, host.Member, 3, 3)
	ask := func(socket *websocket.Conn, indices ...int) {
		t.Helper()
		sendClipCommand(t, socket, map[string]any{"type": "relay_need", "clipId": id, "indices": append([]int{}, indices...)})
	}
	wait := func(bits ...bool) directState {
		t.Helper()
		return waitDirect(t, ws, func(s directState) bool { return len(s.Clips) == 1 && slices.Equal(s.Clips[0].RelayNeeded, bits) })
	}
	ask(one, 0)
	wait(true, false)
	ask(two, 1)
	wait(true, true)
	for _, indices := range [][]int{{0, 0}, {2}, {-1}, {0, 1, 2}} {
		ask(one, indices...)
		waitDirect(t, one, func(s directState) bool { return s.Type == "error" && s.Error != "" })
	}
	ask(two)
	wait(true, false)
	ask(one, 1)
	wait(false, true)
	one.CloseNow()
	offline := wait(false, false)
	if offline.UploadFocus != "" || offline.DownloadFocus != "" {
		t.Fatal("offline demand held a lease")
	}
	old := f.connect(t, first)
	wait(true, true)
	f.post(t, "/api/rooms/"+host.Room+"/leave", first.Token, nil, 204)
	closed(t, old, sessionEnded)
	wait(false, false)
	ask(two, 0)
	wait(true, false)
	replacement := f.connectMode(t, second, &on)
	closed(t, two, socketReplaced)
	wait(false, false)
	ask(replacement, 1)
	wait(false, true)
	for _, route := range []string{"relay", "direct", ""} {
		sendClipCommand(t, replacement, map[string]any{"type": "media_progress", "clipId": id, "progress": 0.25, "route": route})
		waitDirect(t, ws, func(s directState) bool {
			return len(s.Clips) == 1 && s.Clips[0].Progress[second.Member] == 0.25 && s.Clips[0].Routes[second.Member] == route
		})
	}
	sendClipCommand(t, replacement, map[string]any{"type": "media_progress", "clipId": id, "progress": 1, "route": "unknown"})
	waitDirect(t, replacement, func(s directState) bool { return s.Type == "error" })
	sendClipCommand(t, replacement, map[string]any{"type": "media_progress", "clipId": id, "progress": 1, "route": "direct"})
	done := wait(false, false)
	if done.UploadFocus != "" || done.DownloadFocus != "" {
		t.Fatal("direct completion held a lease")
	}
	ask(replacement, 0)
	sendClipCommand(t, replacement, map[string]any{"type": "p2p_mode", "p2p": false})
	late := waitDirect(t, ws, func(s directState) bool { return len(s.Members) == 2 && !s.Members[1].P2P })
	if !late.Clips[0].PreferDirect || slices.Contains(late.Clips[0].RelayNeeded, true) {
		t.Fatal("stale relay request or mode change modified a complete transfer")
	}
	ws.CloseNow()
	remaining := readState(t, replacement, host.Member, 1, 1)
	if remaining.Clips[0].HasSource || remaining.Clips[0].Interrupted || remaining.Clips[0].Progress[second.Member] != 1 {
		t.Fatal("a complete direct cache should stay available after the uploader goes offline")
	}
}

func TestDirectOnlyRoomDoesNotPreemptRelayLeases(t *testing.T) {
	f := setup(t, "")
	on := true
	direct := f.create(t, "")
	dws := f.connectMode(t, direct, &on)
	other := f.join(t, direct, "Local")
	local := f.connectMode(t, other, &on)
	readState(t, local, direct.Member, 2, 2)
	id := directClip(t, f, direct)

	cloud := f.create(t, "")
	cws := f.connect(t, cloud)
	remote := f.join(t, cloud, "Remote")
	f.connect(t, remote)
	readState(t, cws, cloud.Member, 2, 2)
	clip := addClip(t, f, cloud, 1, "relay.mp4")
	expectClipFocus(t, cws, clip.ID, clip.ID, clip.ID)
	readState(t, dws, direct.Member, 2, 2)
	sendClipCommand(t, dws, map[string]any{"type": "select_clip", "clipId": id})
	state := waitDirect(t, dws, func(s directState) bool { return s.Playback.Action == "select_clip" })
	if state.UploadFocus != "" || state.DownloadFocus != "" {
		t.Fatal("an idle direct room preempted a relay")
	}
	path := "/api/rooms/" + cloud.Room + "/clips/" + clip.ID + "/chunks/0"
	clipRequest(t, f, "PUT", path, cloud.Token, []byte{9}, 204)
	clipRequest(t, f, "GET", path, remote.Token, nil, 200)
}

func TestSignalBudgetAndSTUNConfiguration(t *testing.T) {
	var limit signalLimit
	now := time.Unix(1, 0)
	for i := 0; i < 128; i++ {
		if !limit.allow(now, 100) {
			t.Fatalf("rejected signal %d", i)
		}
	}
	if limit.allow(now, 1) || !limit.allow(now.Add(10*time.Second), 100) {
		t.Fatal("signal count budget or refill failed")
	}
	var bytes signalLimit
	for i := 0; i < 16; i++ {
		if !bytes.allow(now, 16*1024) {
			t.Fatal("premature byte limit")
		}
	}
	if bytes.allow(now, 1) {
		t.Fatal("missing per-connection byte limit")
	}
	got, err := parseSTUNURLs(" stun:discovery.local:3478, stun:[::1]:3478,stun:discovery.local:3478 ")
	if err != nil || !slices.Equal(got, []string{"stun:discovery.local:3478", "stun:[::1]:3478"}) {
		t.Fatalf("parse STUN addresses: %+v, %v", got, err)
	}
	for _, bad := range []string{"turn:server:3478", "stun:user:password@server", "stun:", "stun:host:0", "stun:host:65536", "stun:server/path", "stun://server", "stun:server?transport=tcp"} {
		if _, err := parseSTUNURLs(bad); err == nil {
			t.Errorf("accepted disallowed STUN URL %q", bad)
		}
	}
}

func TestRetrySignalEnvelope(t *testing.T) {
	for _, example := range []struct {
		raw string
		ok  bool
	}{
		{`{"retry":true}`, false},
		{`{"retry":true,"generation":7}`, true},
		{`{"retry":true,"generation":7,"fallback":true}`, false},
		{`{"retry":true,"generation":7,"candidate":{"candidate":"a"}}`, false},
		{`{"generation":7,"description":{"type":"offer","sdp":"o"}}`, true},
		{`{"generation":7,"fallback":true}`, true},
		{`{"generation":7}`, false},
	} {
		var s rtcSignal
		if err := json.Unmarshal([]byte(example.raw), &s); err != nil || s.valid() != example.ok {
			t.Errorf("signal: %s", example.raw)
		}
	}
}
