package main

import (
	"context"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

type receivedLaserFrame struct {
	Type       string   `json:"type"`
	ClipID     string   `json:"clipId"`
	MemberID   string   `json:"memberId"`
	Color      string   `json:"color"`
	Name       string   `json:"name"`
	X          *float64 `json:"x"`
	Y          *float64 `json:"y"`
	ClientTime float64  `json:"clientTime"`
	Error      string   `json:"error"`
}

func readLaser(t *testing.T, ws *websocket.Conn, accepts func(receivedLaserFrame) bool) receivedLaserFrame {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	for {
		var frame receivedLaserFrame
		if err := wsjson.Read(ctx, ws, &frame); err != nil {
			t.Fatal(err)
		}
		if accepts(frame) {
			return frame
		}
	}
}

// assertNoLaserBeforePong sends a ping on ws and verifies that no laser or
// error frame arrives before its matching pong (deterministic FIFO barrier).
func assertNoLaserBeforePong(t *testing.T, ws *websocket.Conn, marker float64) {
	t.Helper()
	sendClipCommand(t, ws, map[string]any{"type": "ping", "clientTime": marker})
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	for {
		var frame receivedLaserFrame
		if err := wsjson.Read(ctx, ws, &frame); err != nil {
			t.Fatal(err)
		}
		switch frame.Type {
		case "laser_move", "laser_end", "error":
			t.Fatalf("unexpected frame before pong: %+v", frame)
		case "pong":
			if frame.ClientTime == marker {
				return
			}
		}
	}
}

func TestLaserMoveBroadcastsDuringPauseAndPlaybackWithoutMutatingBrushOrFrameVersion(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	hws := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	gws := f.connect(t, guest)
	roomState := readState(t, hws, host.Member, 2, 2)
	readState(t, gws, host.Member, 2, 2)

	clip := addClip(t, f, host, 10, "fight.mp4")
	initial := readBrush(t, hws, func(b receivedBrushFrame) bool { return b.Playback.ClipID == clip.ID })
	readBrush(t, gws, func(b receivedBrushFrame) bool { return b.Playback.ClipID == clip.ID })

	// Draw a paused-frame brush stroke first to verify laser never disturbs it.
	sendClipCommand(t, hws, map[string]any{
		"type": "stroke_start", "clipId": clip.ID, "frameVersion": initial.Playback.FrameVersion,
		"strokeId": "keep-me", "points": []map[string]float64{{"x": 0.2, "y": 0.3}},
	})
	readBrush(t, gws, func(b receivedBrushFrame) bool { return b.Type == "stroke_start" && b.Stroke.ID == "keep-me" })

	// Send laser_move while PAUSED (including exact 0 coordinate boundary!).
	sendClipCommand(t, hws, map[string]any{
		"type": "laser_move", "clipId": clip.ID, "x": 0.0, "y": 0.75,
	})
	move := readLaser(t, gws, func(l receivedLaserFrame) bool { return l.Type == "laser_move" })
	if move.ClipID != clip.ID || move.MemberID != host.Member ||
		move.Color != roomState.Members[0].Color || move.Name != "Host" ||
		move.X == nil || *move.X != 0.0 || move.Y == nil || *move.Y != 0.75 {
		t.Fatalf("incorrect paused laser_move broadcast: %+v", move)
	}
	// Sender does not receive its own laser echo.
	assertNoLaserBeforePong(t, hws, 1)

	// Laser must not persist in room snapshots or alter paused brush strokes or FrameVersion.
	late := f.join(t, host, "Late")
	lws := f.connect(t, late)
	rejoined := readBrush(t, lws, func(b receivedBrushFrame) bool { return b.Playback.ClipID == clip.ID })
	if rejoined.Playback.FrameVersion != initial.Playback.FrameVersion {
		t.Fatalf("laser mutated FrameVersion: got %d, want %d", rejoined.Playback.FrameVersion, initial.Playback.FrameVersion)
	}
	if len(rejoined.Strokes) != 1 || rejoined.Strokes[0].ID != "keep-me" {
		t.Fatalf("laser disturbed paused strokes: %+v", rejoined.Strokes)
	}

	// Start playback (force_play) and verify laser_move still works during playback!
	sendClipCommand(t, hws, map[string]any{"type": "force_play", "clipId": clip.ID})
	playing := readBrush(t, gws, func(b receivedBrushFrame) bool { return b.Playback.State == "playing" })
	readBrush(t, hws, func(b receivedBrushFrame) bool { return b.Playback.State == "playing" })

	sendClipCommand(t, gws, map[string]any{
		"type": "laser_move", "clipId": clip.ID, "x": 0.62, "y": 0.41,
	})
	duringPlay := readLaser(t, hws, func(l receivedLaserFrame) bool { return l.Type == "laser_move" })
	if duringPlay.MemberID != guest.Member || duringPlay.Color != roomState.Members[1].Color ||
		duringPlay.Name != "Guest" || duringPlay.X == nil || *duringPlay.X != 0.62 ||
		duringPlay.Y == nil || *duringPlay.Y != 0.41 {
		t.Fatalf("incorrect playing laser_move broadcast: %+v", duringPlay)
	}

	// FrameVersion must remain unchanged after laser moves during playback.
	sendClipCommand(t, gws, map[string]any{"type": "laser_end", "clipId": clip.ID})
	ended := readLaser(t, hws, func(l receivedLaserFrame) bool { return l.Type == "laser_end" })
	if ended.ClipID != clip.ID || ended.MemberID != guest.Member || ended.X != nil || ended.Y != nil {
		t.Fatalf("incorrect laser_end broadcast: %+v", ended)
	}
	sendClipCommand(t, hws, map[string]any{"type": "set_rate", "clipId": clip.ID, "playbackRate": 0.5})
	slow := readBrush(t, hws, func(b receivedBrushFrame) bool { return b.Playback.State == "playing" && b.Playback.FrameVersion == playing.Playback.FrameVersion })
	if slow.Playback.FrameVersion != playing.Playback.FrameVersion {
		t.Fatalf("laser altered FrameVersion during playback")
	}
}

func TestLaserIgnoresInvalidCoordinatesAndStaleClipsSilently(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	hws := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	gws := f.connect(t, guest)
	readState(t, hws, host.Member, 2, 2)
	readState(t, gws, host.Member, 2, 2)

	// No active clip yet -> silently ignored, no error.
	sendClipCommand(t, hws, map[string]any{"type": "laser_move", "clipId": "missing", "x": 0.5, "y": 0.5})
	assertNoLaserBeforePong(t, hws, 1)
	assertNoLaserBeforePong(t, gws, 2)

	clip := addClip(t, f, host, 8, "fight.mp4")
	readBrush(t, hws, func(b receivedBrushFrame) bool { return b.Playback.ClipID == clip.ID })
	readBrush(t, gws, func(b receivedBrushFrame) bool { return b.Playback.ClipID == clip.ID })

	invalid := []map[string]any{
		{"type": "laser_move", "clipId": "wrong-clip", "x": 0.5, "y": 0.5},
		{"type": "laser_move", "clipId": clip.ID, "x": -0.01, "y": 0.5},
		{"type": "laser_move", "clipId": clip.ID, "x": 1.01, "y": 0.5},
		{"type": "laser_move", "clipId": clip.ID, "x": 0.5, "y": -0.1},
		{"type": "laser_move", "clipId": clip.ID, "x": 0.5, "y": 1.2},
		{"type": "laser_move", "clipId": clip.ID, "x": 0.5}, // missing y
		{"type": "laser_move", "clipId": clip.ID, "y": 0.5}, // missing x
		{"type": "laser_end", "clipId": clip.ID},            // redundant end when not active
	}
	for _, cmd := range invalid {
		sendClipCommand(t, hws, cmd)
	}
	// Sync host first so all invalid commands have been processed before checking guest.
	assertNoLaserBeforePong(t, hws, 3)
	assertNoLaserBeforePong(t, gws, 4)

	// Valid corner (1, 1) must still be accepted immediately after invalid frames.
	sendClipCommand(t, hws, map[string]any{"type": "laser_move", "clipId": clip.ID, "x": 1.0, "y": 1.0})
	move := readLaser(t, gws, func(l receivedLaserFrame) bool { return l.Type == "laser_move" })
	if move.X == nil || *move.X != 1.0 || move.Y == nil || *move.Y != 1.0 {
		t.Fatalf("valid corner rejected: %+v", move)
	}
}

func TestLaserRateLimitDropsExcessMovesWhilePreservingEndAndNextWindow(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	hws := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	gws := f.connect(t, guest)
	readState(t, hws, host.Member, 2, 2)
	readState(t, gws, host.Member, 2, 2)

	clip := addClip(t, f, host, 8, "fight.mp4")
	readBrush(t, hws, func(b receivedBrushFrame) bool { return b.Playback.ClipID == clip.ID })
	readBrush(t, gws, func(b receivedBrushFrame) bool { return b.Playback.ClipID == clip.ID })

	// Send laserMaxPerWindow + 15 moves in the same second, draining guest as we go
	// so the channel never drops due to backpressure.
	received := 0
	for i := 0; i < laserMaxPerWindow; i++ {
		sendClipCommand(t, hws, map[string]any{
			"type": "laser_move", "clipId": clip.ID, "x": float64(i) / 100.0, "y": 0.5,
		})
		readLaser(t, gws, func(l receivedLaserFrame) bool { return l.Type == "laser_move" })
		received++
	}
	if received != laserMaxPerWindow {
		t.Fatalf("got %d moves, want %d", received, laserMaxPerWindow)
	}
	for i := 0; i < 15; i++ {
		sendClipCommand(t, hws, map[string]any{
			"type": "laser_move", "clipId": clip.ID, "x": 0.99, "y": 0.99,
		})
	}
	assertNoLaserBeforePong(t, hws, 10)
	assertNoLaserBeforePong(t, gws, 11)

	// laser_end MUST still pass through even while laser_move is rate-limited!
	sendClipCommand(t, hws, map[string]any{"type": "laser_end", "clipId": clip.ID})
	ended := readLaser(t, gws, func(l receivedLaserFrame) bool { return l.Type == "laser_end" })
	if ended.MemberID != host.Member {
		t.Fatalf("unexpected laser_end sender: %+v", ended)
	}
	// Duplicate laser_end is silently ignored.
	sendClipCommand(t, hws, map[string]any{"type": "laser_end", "clipId": clip.ID})
	assertNoLaserBeforePong(t, hws, 12)
	assertNoLaserBeforePong(t, gws, 13)

	// Advancing fake clock past laserRateWindow restores laser_move quota.
	f.clock.Add(int64(laserRateWindow))
	sendClipCommand(t, hws, map[string]any{"type": "laser_move", "clipId": clip.ID, "x": 0.42, "y": 0.24})
	resumed := readLaser(t, gws, func(l receivedLaserFrame) bool { return l.Type == "laser_move" })
	if resumed.X == nil || *resumed.X != 0.42 {
		t.Fatalf("laser_move did not resume after rate window: %+v", resumed)
	}
}

func TestLaserCleansUpOnDisconnectLeaveAndClipChange(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	hws := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	gws := f.connect(t, guest)
	readState(t, hws, host.Member, 2, 2)
	readState(t, gws, host.Member, 2, 2)

	first := addClip(t, f, host, 8, "first.mp4")
	second := addClip(t, f, host, 8, "second.mp4")
	readBrush(t, hws, func(b receivedBrushFrame) bool { return b.Playback.ClipID == first.ID })
	readBrush(t, gws, func(b receivedBrushFrame) bool { return b.Playback.ClipID == first.ID })

	// Guest emits laser then abruptly disconnects -> host gets laser_end cleanly.
	sendClipCommand(t, gws, map[string]any{"type": "laser_move", "clipId": first.ID, "x": 0.3, "y": 0.4})
	readLaser(t, hws, func(l receivedLaserFrame) bool { return l.Type == "laser_move" && l.MemberID == guest.Member })
	gws.CloseNow()
	ended := readLaser(t, hws, func(l receivedLaserFrame) bool { return l.Type == "laser_end" && l.MemberID == guest.Member })
	if ended.ClipID != first.ID {
		t.Fatalf("disconnect laser_end had wrong clipId: %+v", ended)
	}
	readState(t, hws, host.Member, 1, 1)

	// Guest reconnects, starts laser on clip 1, host switches to clip 2 -> stale clip 1 laser_move is dropped.
	gws = f.connect(t, guest)
	readState(t, hws, host.Member, 2, 2)
	readState(t, gws, host.Member, 2, 2)

	sendClipCommand(t, gws, map[string]any{"type": "laser_move", "clipId": first.ID, "x": 0.5, "y": 0.5})
	readLaser(t, hws, func(l receivedLaserFrame) bool { return l.Type == "laser_move" && l.ClipID == first.ID })

	sendClipCommand(t, hws, map[string]any{"type": "select_clip", "clipId": second.ID})
	readBrush(t, hws, func(b receivedBrushFrame) bool { return b.Playback.ClipID == second.ID })
	readBrush(t, gws, func(b receivedBrushFrame) bool { return b.Playback.ClipID == second.ID })

	// Stale clip 1 move and end from guest must be silently ignored.
	sendClipCommand(t, gws, map[string]any{"type": "laser_move", "clipId": first.ID, "x": 0.6, "y": 0.6})
	sendClipCommand(t, gws, map[string]any{"type": "laser_end", "clipId": first.ID})
	assertNoLaserBeforePong(t, gws, 20)
	assertNoLaserBeforePong(t, hws, 21)

	// Guest emits laser on clip 2 then leaves room -> host gets laser_end cleanly.
	sendClipCommand(t, gws, map[string]any{"type": "laser_move", "clipId": second.ID, "x": 0.8, "y": 0.2})
	readLaser(t, hws, func(l receivedLaserFrame) bool { return l.Type == "laser_move" && l.ClipID == second.ID })
	f.post(t, "/api/rooms/"+host.Room+"/leave", guest.Token, nil, 204)
	leaveEnd := readLaser(t, hws, func(l receivedLaserFrame) bool { return l.Type == "laser_end" && l.MemberID == guest.Member })
	if leaveEnd.ClipID != second.ID {
		t.Fatalf("leave laser_end had wrong clipId: %+v", leaveEnd)
	}
}

func TestLaserQueueBackpressureNeverDisconnectsSlowPeer(t *testing.T) {
	slow := &peer{updates: make(chan any, 32), ended: make(chan websocket.StatusCode, 1)}
	fast := &peer{updates: make(chan any, 32), ended: make(chan websocket.StatusCode, 1)}
	sender := &member{publicMember: publicMember{ID: "a", Name: "A", Color: colors[0]}, peer: fast}
	receiver := &member{publicMember: publicMember{ID: "b", Name: "B", Color: colors[1]}, peer: slow}
	r := &room{id: "r1", activeClip: "clip1", members: []*member{sender, receiver}}

	// Fill slow peer right up to the reserve threshold.
	for i := 0; i < cap(slow.updates)-laserQueueReserve; i++ {
		slow.updates <- struct{}{}
	}
	x, y := 0.5, 0.5
	r.applyLaserCommand(sender, roomCommand{Type: "laser_move", ClipID: "clip1", X: &x, Y: &y}, time.Unix(1, 0))

	if len(slow.updates) != cap(slow.updates)-laserQueueReserve {
		t.Fatalf("laser exceeded reserved queue headroom: len=%d", len(slow.updates))
	}
	select {
	case code := <-slow.ended:
		t.Fatalf("slow peer was disconnected by laser burst: code=%d", code)
	default:
	}
}

func TestLaserClearsStateWhenActiveClipIsDeleted(t *testing.T) {
	dir := t.TempDir()
	hostPeer := &peer{updates: make(chan any, 32), ended: make(chan websocket.StatusCode, 1)}
	guestPeer := &peer{updates: make(chan any, 32), ended: make(chan websocket.StatusCode, 1)}
	host := &member{publicMember: publicMember{ID: "m1", Name: "Host", Color: colors[0]}, token: "t1", peer: hostPeer}
	guest := &member{publicMember: publicMember{ID: "m2", Name: "Guest", Color: colors[1]}, token: "t2", peer: guestPeer}
	r := &room{
		id:         "r1",
		host:       host.ID,
		members:    []*member{host, guest},
		activeClip: "c1",
	}
	c1 := &clip{room: r, path: dir + "/c1.part", publicClip: publicClip{ID: "c1", Uploader: host.ID, Ready: []bool{true}, RelayNeeded: []bool{false}, Progress: map[string]float64{}, Routes: map[string]string{}}, writing: []bool{false}, deferred: map[string]bool{}, requests: map[string][]bool{}}
	c2 := &clip{room: r, path: dir + "/c2.part", publicClip: publicClip{ID: "c2", Uploader: host.ID, Ready: []bool{true}, RelayNeeded: []bool{false}, Progress: map[string]float64{}, Routes: map[string]string{}}, writing: []bool{false}, deferred: map[string]bool{}, requests: map[string][]bool{}}
	r.clips = []*clip{c1, c2}
	s := &server{rooms: map[string]*room{r.id: r}, root: dir, now: func() time.Time { return time.Unix(1, 0) }}
	c1.file = &clipFile{path: c1.path, size: c1.Size, source: c1.source, room: c1.room, owner: c1}
	c2.file = &clipFile{path: c2.path, size: c2.Size, source: c2.source, room: c2.room, owner: c2}
	s.reserveFileStorageLocked(c1.file)
	s.reserveFileStorageLocked(c2.file)

	x, y := 0.4, 0.5
	r.applyLaserCommand(guest, roomCommand{Type: "laser_move", ClipID: "c1", X: &x, Y: &y}, time.Unix(1, 0))
	if len(r.lasers) != 1 {
		t.Fatalf("expected 1 active laser entry before delete, got %d", len(r.lasers))
	}

	s.deleteClips(r, host, hostPeer, roomCommand{Type: "delete_clip", ClipID: "c1"})
	if r.activeClip != "c2" {
		t.Fatalf("expected activeClip to switch to c2, got %q", r.activeClip)
	}
	if len(r.lasers) != 0 {
		t.Fatalf("deleting active clip left %d stale laser entries: %+v", len(r.lasers), r.lasers)
	}
}
