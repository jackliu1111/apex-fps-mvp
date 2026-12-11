package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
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

func TestUploadRelaysImmediatelyWhilePlaybackClipRemainsDownloadFocus(t *testing.T) {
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
	clipRequest(t, f, "PUT", base+next.ID+"/chunks/0", guest.Token, []byte("next"), 409)
	clipRequest(t, f, "PUT", base+first.ID+"/chunks/0", host.Token, []byte("first"), 204)
	expectClipFocus(t, guestSocket, first.ID, next.ID, first.ID)
	clipRequest(t, f, "PUT", base+next.ID+"/chunks/0", guest.Token, []byte("next"), 204)
	clipRequest(t, f, "GET", base+next.ID+"/chunks/0", host.Token, nil, 409)
	sendClipCommand(t, guestSocket, map[string]any{"type": "media_progress", "clipId": first.ID, "progress": 1})
	expectClipFocus(t, hostSocket, first.ID, "", next.ID)
	clipRequest(t, f, "GET", base+next.ID+"/chunks/0", host.Token, nil, 200)
}

func TestSelectionAndPromotionPreemptBothDirections(t *testing.T) {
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
	sendClipCommand(t, hostSocket, map[string]any{"type": "select_clip", "clipId": first.ID})
	expectClipFocus(t, guestSocket, first.ID, first.ID, first.ID)
	sendClipCommand(t, guestSocket, map[string]any{"type": "reorder_clips", "clipIds": []string{next.ID, first.ID}})
	expectClipFocus(t, hostSocket, next.ID, next.ID, next.ID)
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
	if _, err := fmt.Fprintf(conn, "PUT %s HTTP/1.1\r\nHost: %s\r\nAuthorization: Bearer %s\r\nContent-Length: 5\r\n\r\na",
		path, strings.TrimPrefix(f.url, "http://"), host.Token); err != nil {
		t.Fatal(err)
	}
	// A deliberately short, chunked retry only gets "already uploading"
	// once the first request has obtained its stream lease from the server.
	deadline := time.Now().Add(clipTestTimeout)
	for {
		req, err := http.NewRequestWithContext(t.Context(), "PUT", f.url+path, io.NopCloser(strings.NewReader("xx")))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+host.Token)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode == http.StatusConflict {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("initial upload did not start")
		}
		time.Sleep(time.Millisecond)
	}

	sendClipCommand(t, ws, map[string]any{"type": "select_clip", "clipId": next.ID})
	expectClipFocus(t, ws, next.ID, next.ID, "")
	conn.SetReadDeadline(time.Now().Add(clipTestTimeout))
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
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
