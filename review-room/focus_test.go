package main

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

const clipTestTimeout = 3 * time.Second

type clipFocus struct {
	UploadFocus   string `json:"uploadFocus"`
	DownloadFocus string `json:"downloadFocus"`
	ActiveClip    string `json:"activeClip"`
}

func expectClipFocus(t *testing.T, ws *websocket.Conn, active, up, down string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), clipTestTimeout)
	defer cancel()
	for {
		var state clipFocus
		if err := wsjson.Read(ctx, ws, &state); err != nil {
			t.Fatalf("waiting for active %q, upload %q, download %q; last focus %+v: %v", active, up, down, state, err)
		}
		if state.ActiveClip == active && state.UploadFocus == up && state.DownloadFocus == down {
			return
		}
	}
}

func TestConcurrentUploadersRelayBeforeFirstClipFinishes(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	hostSocket := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	guestSocket := f.connect(t, guest)
	readState(t, hostSocket, host.Member, 2, 2)
	readState(t, guestSocket, host.Member, 2, 2)

	first := addClip(t, f, host, 5, "first.mp4")
	next := addClip(t, f, guest, 4, "next.mp4")
	base := "/api/rooms/" + host.Room + "/clips/"
	expectClipFocus(t, hostSocket, first.ID, first.ID, first.ID)
	clipRequest(t, f, "PUT", base+next.ID+"/chunks/0", guest.Token, []byte("next"), 204)
	clipRequest(t, f, "GET", base+next.ID+"/chunks/0", host.Token, nil, 200)
	clipRequest(t, f, "PUT", base+first.ID+"/chunks/0", host.Token, []byte("first"), 204)
	sendClipCommand(t, guestSocket, map[string]any{"type": "media_progress", "clipId": first.ID, "progress": 1})
	expectClipFocus(t, hostSocket, first.ID, "", next.ID)
	clipRequest(t, f, "GET", base+next.ID+"/chunks/0", host.Token, nil, 200)
}

func TestFourMembersUploadAndCrossDownloadConcurrently(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	members := []admission{host}
	sockets := []*websocket.Conn{f.connect(t, host)}
	for i := 1; i < 4; i++ {
		guest := f.join(t, host, fmt.Sprintf("Member-%d", i))
		members = append(members, guest)
		sockets = append(sockets, f.connect(t, guest))
	}
	for _, ws := range sockets {
		readState(t, ws, host.Member, 4, 4)
	}

	clips := make([]receivedClip, 4)
	for i, m := range members {
		clips[i] = addClip(t, f, m, chunkBytes+1, fmt.Sprintf("clip-%d.mp4", i))
	}
	wantParallel := []string{clips[1].ID, clips[2].ID, clips[3].ID}
	slices.Sort(wantParallel)

	ctx, cancel := context.WithTimeout(t.Context(), clipTestTimeout)
	defer cancel()
	for {
		var state snapshot
		if err := wsjson.Read(ctx, sockets[0], &state); err != nil {
			t.Fatalf("waiting for 4 parallel upload/download lanes: %v", err)
		}
		if state.UploadFocus == clips[0].ID &&
			slices.Equal(state.ParallelUploads, wantParallel) &&
			state.DownloadFocus == clips[0].ID &&
			slices.Equal(state.ParallelDownloads, wantParallel) {
			break
		}
	}

	base := "/api/rooms/" + host.Room + "/clips/"
	// While member 0 has uploaded nothing yet, members 1..3 upload tail chunks concurrently
	// and member 0 cross-downloads their committed chunks in parallel.
	doChunk := func(method, path, token string, body []byte, want int) ([]byte, error) {
		req, err := http.NewRequestWithContext(t.Context(), method, f.url+path, bytes.NewReader(body))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return nil, err
		}
		defer resp.Body.Close()
		data, err := io.ReadAll(resp.Body)
		if err != nil {
			return nil, err
		}
		if resp.StatusCode != want {
			return nil, fmt.Errorf("%s %s: got %d (%s), want %d", method, path, resp.StatusCode, data, want)
		}
		return data, nil
	}
	errs := make(chan error, 3)
	var wg sync.WaitGroup
	for i := 1; i < 4; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			payload := []byte{byte(10 + i)}
			if _, err := doChunk("PUT", base+clips[i].ID+"/chunks/1", members[i].Token, payload, 204); err != nil {
				errs <- err
				return
			}
			got, err := doChunk("GET", base+clips[i].ID+"/chunks/1", members[0].Token, nil, 200)
			if err != nil {
				errs <- err
				return
			}
			if !bytes.Equal(got, payload) {
				errs <- fmt.Errorf("clip %d chunk 1: got %v, want %v", i, got, payload)
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}

	// Member 0 can upload concurrently alongside members 1..3 without losing focus.
	clipRequest(t, f, "PUT", base+clips[0].ID+"/chunks/1", members[0].Token, []byte{99}, 204)
	for i := 1; i < 4; i++ {
		clipRequest(t, f, "GET", base+clips[0].ID+"/chunks/1", members[i].Token, nil, 200)
	}
}

func TestExplicitSelectionPreemptsBothDirectionsButReorderDoesNot(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	hostSocket := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	guestSocket := f.connect(t, guest)
	readState(t, hostSocket, host.Member, 2, 2)
	readState(t, guestSocket, host.Member, 2, 2)

	first := addClip(t, f, host, 5, "first.mp4")
	next := addClip(t, f, guest, 4, "next.mp4")
	expectClipFocus(t, guestSocket, first.ID, first.ID, first.ID)
	sendClipCommand(t, guestSocket, map[string]any{"type": "select_clip", "clipId": next.ID})
	expectClipFocus(t, hostSocket, next.ID, next.ID, next.ID)
	// Registration also published the first clip. Consume the selection
	// on both sockets before waiting for the return to that same ID.
	expectClipFocus(t, guestSocket, next.ID, next.ID, next.ID)
	sendClipCommand(t, hostSocket, map[string]any{"type": "select_clip", "clipId": first.ID})
	expectClipFocus(t, guestSocket, first.ID, first.ID, first.ID)
	sendClipCommand(t, guestSocket, map[string]any{"type": "reorder_clips", "clipIds": []string{next.ID, first.ID}})
	// Read past all earlier selection messages before checking the leases.
	ctx, cancel := context.WithTimeout(t.Context(), clipTestTimeout)
	defer cancel()
	for {
		var state snapshot
		if err := wsjson.Read(ctx, hostSocket, &state); err != nil {
			t.Fatal(err)
		}
		if len(state.Clips) != 2 || state.Clips[0].ID != next.ID {
			continue
		}
		if state.ActiveClip != first.ID || state.UploadFocus != first.ID || state.DownloadFocus != first.ID {
			t.Fatalf("reorder interrupted the active transfer: %+v", state)
		}
		break
	}
}

func TestAStalledUploadIsInterruptedWhenFocusMoves(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	first := addClip(t, f, host, 5, "first.mp4")
	next := addClip(t, f, host, 4, "next.mp4")
	expectClipFocus(t, ws, first.ID, first.ID, "")
	path := "/api/rooms/" + host.Room + "/clips/" + first.ID + "/chunks/0"

	conn, err := net.DialTimeout("tcp", strings.TrimPrefix(f.url, "http://"), clipTestTimeout)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err := fmt.Fprintf(conn, "PUT %s HTTP/1.1\r\nHost: %s\r\nAuthorization: Bearer %s\r\nContent-Length: 5\r\nExpect: 100-continue\r\n\r\n",
		path, strings.TrimPrefix(f.url, "http://"), host.Token); err != nil {
		t.Fatal(err)
	}
	// net/http sends 100 Continue on the handler's first body read, after it
	// reserves the chunk. Racing a second PUT against that reservation can
	// otherwise let the retry win and reject the stalled request itself.
	conn.SetReadDeadline(time.Now().Add(clipTestTimeout))
	reader := bufio.NewReader(conn)
	ready, err := http.ReadResponse(reader, nil)
	if err != nil {
		t.Fatal(err)
	}
	ready.Body.Close()
	if ready.StatusCode != http.StatusContinue {
		t.Fatalf("initial upload returned %d, want 100", ready.StatusCode)
	}
	if _, err := conn.Write([]byte("a")); err != nil {
		t.Fatal(err)
	}
	clipRequest(t, f, "PUT", path, host.Token, []byte("retry"), 409)

	sendClipCommand(t, ws, map[string]any{"type": "select_clip", "clipId": next.ID})
	expectClipFocus(t, ws, next.ID, next.ID, "")
	conn.SetReadDeadline(time.Now().Add(clipTestTimeout))
	resp, err := http.ReadResponse(reader, nil)
	if err != nil {
		t.Fatalf("stalled stream did not end after focus changed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("preempted stream returned %d, want 409", resp.StatusCode)
	}
	sendClipCommand(t, ws, map[string]any{"type": "select_clip", "clipId": first.ID})
	expectClipFocus(t, ws, first.ID, first.ID, "")
	clipRequest(t, f, "PUT", path, host.Token, []byte("first"), 204)
}

func TestDuplexFocusIsExclusiveAcrossRoomsAndSelectionPreempts(t *testing.T) {
	f := setup(t, "")
	hosts := []admission{f.create(t, ""), f.create(t, "")}
	peers := make([]admission, 2)
	sockets := make([]*websocket.Conn, 2)
	clips := make([]receivedClip, 2)
	paths := make([]string, 2)
	for i, host := range hosts {
		sockets[i] = f.connect(t, host)
		peers[i] = f.join(t, host, "Guest")
		guestWS := f.connect(t, peers[i])
		readState(t, guestWS, host.Member, 2, 2)
		clips[i] = addClip(t, f, host, chunkBytes+1, "fight.mp4")
		paths[i] = "/api/rooms/" + host.Room + "/clips/" + clips[i].ID + "/chunks/"
	}
	expectClipFocus(t, sockets[0], clips[0].ID, clips[0].ID, clips[0].ID)
	expectClipFocus(t, sockets[1], clips[1].ID, "", "")
	clipRequest(t, f, "PUT", paths[1]+"1", hosts[1].Token, []byte{2}, 409)
	clipRequest(t, f, "PUT", paths[0]+"1", hosts[0].Token, []byte{1}, 204)
	clipRequest(t, f, "GET", paths[0]+"1", peers[0].Token, nil, 200)

	sendClipCommand(t, sockets[1], map[string]any{"type": "select_clip", "clipId": clips[1].ID})
	expectClipFocus(t, sockets[1], clips[1].ID, clips[1].ID, clips[1].ID)
	expectClipFocus(t, sockets[0], clips[0].ID, "", "")
	clipRequest(t, f, "GET", paths[0]+"1", peers[0].Token, nil, 409)
	clipRequest(t, f, "PUT", paths[1]+"1", hosts[1].Token, []byte{2}, 204)
	clipRequest(t, f, "GET", paths[1]+"1", peers[1].Token, nil, 200)
}

func TestPeersCanCacheAvailableChunksOfInterruptedClipWithoutHoldingFocus(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	hostWS := f.connect(t, host)
	readState(t, hostWS, host.Member, 1, 1)
	clip := addClip(t, f, host, chunkBytes+1, "interrupted.mp4")
	path := "/api/rooms/" + host.Room + "/clips/" + clip.ID + "/chunks/1"
	clipRequest(t, f, "PUT", path, host.Token, []byte{9}, 204)
	hostWS.CloseNow()
	reloaded := f.connect(t, host)
	readClips(t, reloaded, func(state receivedClips) bool {
		return len(state.Clips) == 1 && state.Clips[0].Interrupted
	})

	peer := f.join(t, host, "Late guest")
	peerWS := f.connect(t, peer)
	expectClipFocus(t, peerWS, clip.ID, "", clip.ID)
	clipRequest(t, f, "GET", path, peer.Token, nil, 200)
	sendClipCommand(t, peerWS, map[string]any{"type": "media_progress", "clipId": clip.ID, "progress": 1.0 / (chunkBytes + 1)})
	expectClipFocus(t, peerWS, clip.ID, "", "")
}

func TestDownloadFocusMovesAfterAnotherRoomPreemptsPartialUpload(t *testing.T) {
	f := setup(t, "")
	seed := f.create(t, "")
	seedWS := f.connect(t, seed)
	readState(t, seedWS, seed.Member, 1, 1)
	seedClip := addClip(t, f, seed, 1, "seed.mp4")
	seedPath := "/api/rooms/" + seed.Room + "/clips/" + seedClip.ID + "/chunks/0"
	clipRequest(t, f, "PUT", seedPath, seed.Token, []byte{8}, 204)

	first := f.create(t, "")
	firstWS := f.connect(t, first)
	firstPeer := f.join(t, first, "First guest")
	firstPeerWS := f.connect(t, firstPeer)
	readState(t, firstPeerWS, first.Member, 2, 2)
	partial := addClip(t, f, first, chunkBytes+1, "partial.mp4")
	partialPath := "/api/rooms/" + first.Room + "/clips/" + partial.ID + "/chunks/1"
	clipRequest(t, f, "PUT", partialPath, first.Token, []byte{5}, 204)
	clipRequest(t, f, "GET", partialPath, firstPeer.Token, nil, 200)
	available := 1.0 / (chunkBytes + 1)
	sendClipCommand(t, firstPeerWS, map[string]any{"type": "media_progress", "clipId": partial.ID, "progress": available})
	readClips(t, firstWS, func(state receivedClips) bool {
		return len(state.Clips) == 1 && state.Clips[0].Progress[firstPeer.Member] == available
	})
	expectClipFocus(t, firstPeerWS, partial.ID, partial.ID, partial.ID)

	seedPeer := f.join(t, seed, "Waiting guest")
	seedPeerWS := f.connect(t, seedPeer)
	expectClipFocus(t, seedPeerWS, seedClip.ID, "", "")
	clipRequest(t, f, "GET", seedPath, seedPeer.Token, nil, 409)

	second := f.create(t, "")
	secondWS := f.connect(t, second)
	readState(t, secondWS, second.Member, 1, 1)
	preempt := addClip(t, f, second, 1, "preempt.mp4")
	sendClipCommand(t, secondWS, map[string]any{"type": "select_clip", "clipId": preempt.ID})
	expectClipFocus(t, secondWS, preempt.ID, preempt.ID, "")
	expectClipFocus(t, seedPeerWS, seedClip.ID, "", seedClip.ID)
	clipRequest(t, f, "GET", seedPath, seedPeer.Token, nil, 200)
}
func TestCompetingRoomsRotateWithoutSelectionOrCompletedClip(t *testing.T) {
	f := setup(t, "")
	var clips []receivedClip
	var sockets []*websocket.Conn
	for i := 0; i < 3; i++ {
		host := f.create(t, "")
		ws := f.connect(t, host)
		sockets = append(sockets, ws)
		guest := f.join(t, host, "Watcher")
		readState(t, f.connect(t, guest), host.Member, 2, 2)
		clips = append(clips, addClip(t, f, host, 5, "pending.mp4"))
	}
	expectClipFocus(t, sockets[0], clips[0].ID, clips[0].ID, clips[0].ID)
	for i := 1; i < 3; i++ {
		expectClipFocus(t, sockets[i], clips[i].ID, "", "")
	}
	// The ordinary expiry sweep also has to unstick an idle lease.
	f.clock.Add(int64(10 * time.Second))
	expectClipFocus(t, sockets[0], clips[0].ID, "", "")
	f.clock.Add(int64(10 * time.Second))
	for i := 1; i < 3; i++ {
		expectClipFocus(t, sockets[i], clips[i].ID, clips[i].ID, clips[i].ID)
	}
	f.clock.Add(int64(10 * time.Second))
	expectClipFocus(t, sockets[0], clips[0].ID, clips[0].ID, clips[0].ID)
}

func TestRoomTurnSurvivesPlaylistChangesAndRepeatedSelection(t *testing.T) {
	now := time.Unix(0, 0)
	s := &server{rooms: map[string]*room{}, now: func() time.Time { return now }}
	newRoom := func(id string) *room {
		r := &room{id: id, active: now, activeClip: "a", members: []*member{
			{publicMember: publicMember{ID: "sender"}, peer: &peer{updates: make(chan any, 32)}},
			{publicMember: publicMember{ID: "guest"}, peer: &peer{updates: make(chan any, 32)}},
		}}
		for _, name := range []string{"a", "b"} {
			r.clips = append(r.clips, &clip{publicClip: publicClip{ID: name, Uploader: "sender", Ready: []bool{false}, HasSource: true}})
		}
		s.rooms[id] = r
		s.publishLocked(r, false)
		return r
	}
	first, second := newRoom("first"), newRoom("second")
	check := func(want *room) {
		t.Helper()
		if s.uploadRoom != want || s.downloadRoom != want {
			t.Errorf("at %s, want both lanes assigned to %s, upload matches=%t, download matches=%t", now, want.id, s.uploadRoom == want, s.downloadRoom == want)
		}
	}
	check(first)
	now = now.Add(5 * time.Second)
	first.activeClip = "b"
	s.publishLocked(first, true)
	check(first)
	now = now.Add(4 * time.Second)
	s.sweepLocked()
	check(second)
	s.publishLocked(first, true)
	check(second)
	now = now.Add(9 * time.Second)
	s.sweepLocked()
	check(first)
	// A room stuck without an upload must let a queued background clip run.
	second.activeClip = ""
	now = now.Add(9 * time.Second)
	s.sweepLocked()
	check(second)
	now = now.Add(time.Second)
	s.sweepLocked()
	check(second)
}

func TestFirstChunkHasTimeToCompleteAndOldLeaseCannotAffectNewOne(t *testing.T) {
	now := time.Unix(0, 0)
	var f transferFocus
	f.assign("a", now)
	old := f.begin()
	if f.due(now.Add(15*time.Second)) || !f.due(now.Add(2*time.Minute)) {
		t.Fatal("need a bounded grace period for slow first chunks")
	}
	f.assign("b", now)
	current := f.begin()
	f.finish(old, true)
	if f.inFlight != 1 || f.served || old.Err() == nil {
		t.Fatal("late completion changed the new lease")
	}
	f.finish(current, true)
	if !f.due(now.Add(10 * time.Second)) {
		t.Fatal("completed transfer should allow rotation")
	}
}

// A successful Write to the proxy does not imply a durable browser chunk.
// Rotating at that point cancels the receiver's stream on every slow turn.
func TestSlowReceiverKeepsTurnUntilFirstDurableChunk(t *testing.T) {
	f := setup(t, "")
	makeRoom := func() (admission, admission, *websocket.Conn, receivedClip) {
		host := f.create(t, "")
		owner := f.connect(t, host)
		readState(t, owner, host.Member, 1, 1)
		guest := f.join(t, host, "Watcher")
		viewer := f.connect(t, guest)
		readState(t, viewer, host.Member, 2, 2)
		item := addClip(t, f, host, 5, "slow.mp4")
		path := "/api/rooms/" + host.Room + "/clips/" + item.ID + "/chunks/0"
		clipRequest(t, f, "PUT", path, host.Token, []byte("video"), 204)
		return host, guest, viewer, item
	}
	first, recipient, viewer, item := makeRoom()
	clipRequest(t, f, "GET", "/api/rooms/"+first.Room+"/clips/"+item.ID+"/chunks/0", recipient.Token, nil, 200)
	_, _, next, queued := makeRoom()
	expectClipFocus(t, next, queued.ID, "", "")
	f.clock.Add(int64(9 * time.Second))
	witness := f.connect(t, f.join(t, first, "Observer"))
	var state snapshot
	ctx, cancel := context.WithTimeout(t.Context(), clipTestTimeout)
	defer cancel()
	if err := wsjson.Read(ctx, witness, &state); err != nil {
		t.Fatal(err)
	}
	if state.DownloadFocus != item.ID {
		t.Fatal("HTTP write rotated the lease before browser commit")
	}
	sendClipCommand(t, viewer, map[string]any{"type": "media_progress", "clipId": item.ID, "progress": 1})
	expectClipFocus(t, next, queued.ID, "", queued.ID)
}
