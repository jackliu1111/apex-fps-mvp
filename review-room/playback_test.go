package main

import (
	"context"
	"encoding/json"
	"math"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

type receivedPlayback struct {
	ClipID       string  `json:"clipId"`
	State        string  `json:"state"`
	MediaTime    float64 `json:"mediaTime"`
	PlaybackRate float64 `json:"playbackRate"`
	ServerTime   int64   `json:"serverTime"`
	Version      uint64  `json:"version"`
	FrameVersion uint64  `json:"frameVersion"`
	Action       string  `json:"action"`
	Actor        string  `json:"actor"`
}

type playbackMessage struct {
	Type       string           `json:"type"`
	Error      string           `json:"error"`
	Playback   receivedPlayback `json:"playback"`
	Strokes    []receivedStroke `json:"strokes"`
	ClientTime float64          `json:"clientTime"`
	ServerTime int64            `json:"serverTime"`
}

func readPlayback(t *testing.T, ws *websocket.Conn, match func(playbackMessage) bool) playbackMessage {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	for {
		var msg playbackMessage
		if err := wsjson.Read(ctx, ws, &msg); err != nil {
			t.Fatal(err)
		}
		if match(msg) {
			return msg
		}
	}
}

func playbackAction(t *testing.T, ws *websocket.Conn, action string) receivedPlayback {
	t.Helper()
	return readPlayback(t, ws, func(msg playbackMessage) bool {
		return msg.Type == "" && msg.Playback.Action == action
	}).Playback
}

func TestRoomPlaybackWaitsForOnlineMembersUnlessForced(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	hws := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	gws := f.connect(t, guest)
	readState(t, hws, host.Member, 2, 2)
	readState(t, gws, host.Member, 2, 2)

	clip := addClip(t, f, host, 4, "match.mp4")
	readClips(t, gws, func(s receivedClips) bool { return s.ActiveClip == clip.ID })
	sendClipCommand(t, hws, map[string]any{"type": "media_progress", "clipId": clip.ID, "progress": 1})
	readClips(t, gws, func(s receivedClips) bool {
		return len(s.Clips) == 1 && s.Clips[0].Progress[host.Member] == 1
	})

	sendClipCommand(t, hws, map[string]any{"type": "play", "clipId": clip.ID})
	wait := readPlayback(t, hws, func(msg playbackMessage) bool { return msg.Type == "error" })
	if wait.Error != "还有成员尚未媒体就绪，可选择直接开播" {
		t.Fatalf("play returned %q", wait.Error)
	}

	f.clock.Store(int64(time.Second))
	sendClipCommand(t, gws, map[string]any{"type": "force_play", "clipId": clip.ID})
	for _, ws := range []*websocket.Conn{hws, gws} {
		state := playbackAction(t, ws, "force_play")
		if state.ClipID != clip.ID || state.State != "playing" || state.Actor != "Guest" ||
			state.MediaTime != 0 || state.PlaybackRate != 1 || state.ServerTime != 1000 {
			t.Fatalf("forced playback: %+v", state)
		}
	}
}

func TestRoomOrdersPlaybackCommandsAndRejectsStaleClip(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	hws := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	gws := f.connect(t, guest)
	readState(t, hws, host.Member, 2, 2)
	readState(t, gws, host.Member, 2, 2)

	clip := addClip(t, f, host, 4, "match.mp4")
	next := addClip(t, f, guest, 4, "next.mp4")
	for _, ws := range []*websocket.Conn{hws, gws} {
		sendClipCommand(t, ws, map[string]any{"type": "media_progress", "clipId": clip.ID, "progress": 1})
	}
	readClips(t, hws, func(s receivedClips) bool {
		return len(s.Clips) == 2 && s.Clips[0].Progress[host.Member] == 1 && s.Clips[0].Progress[guest.Member] == 1
	})

	act := func(ws *websocket.Conn, typ string, fields map[string]any) receivedPlayback {
		t.Helper()
		cmd := map[string]any{"type": typ, "clipId": clip.ID}
		for key, value := range fields {
			cmd[key] = value
		}
		sendClipCommand(t, ws, cmd)
		state := playbackAction(t, hws, typ)
		if other := playbackAction(t, gws, typ); state != other {
			t.Fatalf("clients received different authority for %s: %+v / %+v", typ, state, other)
		}
		return state
	}

	start := act(gws, "play", nil)
	f.clock.Store(int64(time.Second))
	sendClipCommand(t, gws, map[string]any{"type": "set_rate", "clipId": clip.ID, "playbackRate": 3})
	if msg := readPlayback(t, gws, func(msg playbackMessage) bool { return msg.Type == "error" }); msg.Error != "不支持该播放倍速" {
		t.Fatalf("invalid rate: %q", msg.Error)
	}
	slow := act(gws, "set_rate", map[string]any{"playbackRate": 0.25})
	if slow.Actor != "Guest" || slow.Version != start.Version+1 || slow.MediaTime != 1 || slow.PlaybackRate != 0.25 {
		t.Fatalf("slow playback should re-anchor projected media time: %+v", slow)
	}

	f.clock.Store(int64(1500 * time.Millisecond))
	pause := act(hws, "pause", nil)
	if pause.Actor != "Host" || pause.Version != slow.Version+1 || pause.State != "paused" || pause.MediaTime != 1.125 {
		t.Fatalf("pause should follow the last accepted rate: %+v", pause)
	}
	// The two inputs arrive before either caller sees a fresh snapshot.
	sendClipCommand(t, gws, map[string]any{"type": "step", "clipId": clip.ID, "direction": 1})
	sendClipCommand(t, gws, map[string]any{"type": "step", "clipId": clip.ID, "direction": 1})
	step := readPlayback(t, hws, func(msg playbackMessage) bool { return msg.Playback.Version == pause.Version+2 }).Playback
	if step.FrameVersion != pause.FrameVersion+2 || math.Abs(step.MediaTime-(1.125+2.0/60)) > 1e-9 {
		t.Fatalf("rapid step inputs did not each move one frame: %+v", step)
	}
	seek := act(hws, "seek", map[string]any{"mediaTime": 99})
	if seek.Version != step.Version+1 || seek.FrameVersion <= step.FrameVersion || seek.MediaTime != 2.5 {
		t.Fatalf("seek did not clamp to clip duration: %+v", seek)
	}
	sendClipCommand(t, gws, map[string]any{"type": "reorder_clips", "clipIds": []string{next.ID, clip.ID}})
	for _, ws := range []*websocket.Conn{hws, gws} {
		sorted := readArrangement(t, ws, func(s snapshot) bool { return len(s.Clips) == 2 && s.Clips[0].ID == next.ID })
		if sorted.Playback.Version != seek.Version || sorted.Playback.FrameVersion != seek.FrameVersion ||
			sorted.Playback.MediaTime != seek.MediaTime || sorted.ActiveClip != clip.ID || sorted.ArrangementVersion != 3 {
			t.Fatalf("reorder changed playback instead of only the arrangement: %+v", sorted)
		}
	}
	selectNext := act(gws, "select_clip", map[string]any{"clipId": next.ID})
	if selectNext.ClipID != next.ID || selectNext.Version != seek.Version+1 || selectNext.FrameVersion <= seek.FrameVersion ||
		selectNext.State != "paused" || selectNext.MediaTime != 0 {
		t.Fatalf("switch did not establish a new paused frame: %+v", selectNext)
	}
	sendClipCommand(t, hws, map[string]any{"type": "seek", "clipId": clip.ID, "mediaTime": 1.0})
	if msg := readPlayback(t, hws, func(msg playbackMessage) bool { return msg.Type == "error" }); msg.Error != "当前复盘片段已变更" {
		t.Fatalf("stale clip command: %q", msg.Error)
	}
}

func TestClipSwitchRestoresSharedPositionAndRate(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	a := addClip(t, f, host, 4, "match.mp4")
	b := addClip(t, f, host, 4, "match.mp4")
	guest := f.join(t, host, "Guest")
	other := f.connect(t, guest)
	readState(t, other, host.Member, 2, 2)

	act := func(sender *websocket.Conn, cmd map[string]any) receivedPlayback {
		t.Helper()
		sendClipCommand(t, sender, cmd)
		action := cmd["type"].(string)
		first := playbackAction(t, ws, action)
		if second := playbackAction(t, other, action); first != second {
			t.Fatalf("members disagree: %+v / %+v", first, second)
		}
		return first
	}
	act(ws, map[string]any{"type": "set_rate", "clipId": a.ID, "playbackRate": 0.5})
	act(ws, map[string]any{"type": "force_play", "clipId": a.ID})
	f.clock.Add(int64(1500 * time.Millisecond))
	fresh := act(other, map[string]any{"type": "select_clip", "clipId": b.ID})
	if fresh.MediaTime != 0 || fresh.PlaybackRate != 1 || fresh.State != playbackPaused {
		t.Fatalf("new clip inherited playback: %+v", fresh)
	}
	position := 1.25
	seek := act(other, map[string]any{"type": "seek", "clipId": b.ID, "mediaTime": position})
	f.clock.Add(int64(time.Minute))
	back := act(ws, map[string]any{"type": "select_clip", "clipId": a.ID})
	if back.ClipID != a.ID || back.MediaTime != 0.75 || back.PlaybackRate != 0.5 ||
		back.State != playbackPaused || back.FrameVersion <= seek.FrameVersion || back.Version <= seek.Version {
		t.Fatalf("playing clip did not freeze at switch time: %+v", back)
	}
	fallback := act(ws, map[string]any{"type": "delete_clip", "clipId": a.ID})
	if fallback.ClipID != b.ID || fallback.MediaTime != position || fallback.PlaybackRate != 1 || fallback.State != playbackPaused {
		t.Fatalf("deleting current clip lost the next clip's position: %+v", fallback)
	}
}

func TestClockPingAndPlaybackHeartbeat(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	clip := addClip(t, f, host, 4, "match.mp4")
	readClips(t, ws, func(s receivedClips) bool { return s.ActiveClip == clip.ID })
	f.clock.Store(int64(time.Second))
	sendClipCommand(t, ws, map[string]any{"type": "ping", "clientTime": 320.5})
	pong := readPlayback(t, ws, func(msg playbackMessage) bool { return msg.Type == "pong" })
	if pong.ClientTime != 320.5 || pong.ServerTime != 1000 {
		t.Fatalf("clock pong: %+v", pong)
	}
	sendClipCommand(t, ws, map[string]any{"type": "force_play", "clipId": clip.ID})
	play := playbackAction(t, ws, "force_play")
	f.clock.Store(int64(4 * time.Second))
	started := time.Now()
	beat := readPlayback(t, ws, func(msg playbackMessage) bool { return msg.Type == "playback_heartbeat" })
	if elapsed := time.Since(started); elapsed < 2*time.Second || elapsed > 4*time.Second {
		t.Fatalf("heartbeat took %s, expected about 3s", elapsed)
	}
	if beat.Playback.ClipID != clip.ID || beat.Playback.Version != play.Version+1 ||
		beat.Playback.State != "paused" || beat.Playback.MediaTime != 2.5 {
		t.Fatalf("heartbeat did not settle playback at clip end: %+v", beat)
	}
}

func TestFrameStepsUseSelectedVideoTrackRate(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	hws := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	gws := f.connect(t, guest)
	readState(t, hws, host.Member, 2, 2)
	readState(t, gws, host.Member, 2, 2)
	path := "/api/rooms/" + host.Room + "/clips"
	add := func(rate float64, status int) string {
		t.Helper()
		body, err := json.Marshal(map[string]any{
			"name": "match.mp4", "size": 4, "duration": 2.5,
			"width": 1920, "height": 1080, "frameRate": rate,
		})
		if err != nil {
			t.Fatal(err)
		}
		data := clipRequest(t, f, "POST", path, host.Token, body, status)
		var clip receivedClip
		if err := json.Unmarshal(data, &clip); err != nil {
			t.Fatal(err)
		}
		return clip.ID
	}
	for _, rate := range []float64{30, 60, 120, 144, 30000.0 / 1001} {
		id := add(rate, 201)
		sendClipCommand(t, hws, map[string]any{"type": "select_clip", "clipId": id})
		// Registration preserves the previous playback action. Both clients
		// must observe the selected ID before a later step is attributed to it.
		for _, ws := range []*websocket.Conn{hws, gws} {
			selected := playbackAction(t, ws, "select_clip")
			if selected.ClipID != id {
				t.Fatalf("wrong clip selected: %q, want %q", selected.ClipID, id)
			}
		}
		for index, direction := range []int{1, 1, -1, -1, -1} {
			sendClipCommand(t, gws, map[string]any{"type": "step", "clipId": id, "direction": direction})
			first, second := playbackAction(t, hws, "step"), playbackAction(t, gws, "step")
			want := []float64{1 / rate, 2 / rate, 1 / rate, 0, 0}[index]
			if first != second || first.ClipID != id || math.Abs(first.MediaTime-want) > 1e-9 {
				t.Fatalf("%g fps step %d: want %v, got %+v / %+v", rate, index, want, first, second)
			}
		}
	}
	add(-1, 400)
	add(0.5, 400)
	add(1001, 400)
}

func TestClampedStepPreservesPausedAnnotations(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	clip := addClip(t, f, host, 5, "match.mp4")
	for _, direction := range []int{-1, 1} {
		edge := 0.0
		if direction == 1 {
			edge = 2.5
		}
		sendClipCommand(t, ws, map[string]any{"type": "seek", "clipId": clip.ID, "mediaTime": edge})
		paused := playbackAction(t, ws, "seek")
		sendClipCommand(t, ws, map[string]any{
			"type": "stroke_start", "clipId": clip.ID, "frameVersion": paused.FrameVersion,
			"strokeId": "edge", "points": []map[string]float64{{"x": 0.5, "y": 0.5}},
		})
		readBrush(t, ws, func(b receivedBrushFrame) bool { return b.Type == "stroke_start" })
		sendClipCommand(t, ws, map[string]any{"type": "step", "clipId": clip.ID, "direction": direction})
		frame := readBrush(t, ws, func(b receivedBrushFrame) bool { return b.Playback.ClipID == clip.ID })
		if frame.Playback.FrameVersion != paused.FrameVersion || len(frame.Strokes) != 1 || frame.Strokes[0].ID != "edge" {
			t.Errorf("step past %g s lost the annotated frame: %+v", edge, frame)
		}
	}
}

func TestPauseUsesInitiatorMediaTimeWhenFreshAndBounded(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	hws := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	gws := f.connect(t, guest)
	readState(t, hws, host.Member, 2, 2)
	readState(t, gws, host.Member, 2, 2)

	clip := addClip(t, f, host, 4, "match.mp4")
	for _, ws := range []*websocket.Conn{hws, gws} {
		sendClipCommand(t, ws, map[string]any{"type": "media_progress", "clipId": clip.ID, "progress": 1})
	}
	readClips(t, hws, func(s receivedClips) bool {
		return len(s.Clips) == 1 && s.Clips[0].Progress[host.Member] == 1 && s.Clips[0].Progress[guest.Member] == 1
	})

	// Start playing at t=0; server clock advances to 1.0s when host's pause arrives,
	// carrying the host's exact locally-paused time 0.92s (80ms earlier).
	sendClipCommand(t, hws, map[string]any{"type": "play", "clipId": clip.ID})
	play := playbackAction(t, hws, "play")
	playbackAction(t, gws, "play")

	f.clock.Store(int64(time.Second))
	sendClipCommand(t, hws, map[string]any{
		"type": "pause", "clipId": clip.ID, "mediaTime": 0.92, "frameVersion": play.FrameVersion,
	})
	hostPause := playbackAction(t, hws, "pause")
	guestPause := playbackAction(t, gws, "pause")
	if hostPause != guestPause || hostPause.State != "paused" || hostPause.MediaTime != 0.92 {
		t.Fatalf("both peers should converge to initiator mediaTime 0.92: host=%+v guest=%+v", hostPause, guestPause)
	}

	// A concurrent second pause arriving after the room is already paused must not
	// overwrite the settled paused frame or disturb its brush annotations.
	sendClipCommand(t, hws, map[string]any{
		"type": "stroke_start", "clipId": clip.ID, "frameVersion": hostPause.FrameVersion,
		"strokeId": "s1", "points": []map[string]float64{{"x": 0.5, "y": 0.5}},
	})
	readBrush(t, hws, func(b receivedBrushFrame) bool { return b.Type == "stroke_start" })
	sendClipCommand(t, gws, map[string]any{
		"type": "pause", "clipId": clip.ID, "mediaTime": 0.98, "frameVersion": play.FrameVersion,
	})
	dup := readPlayback(t, hws, func(msg playbackMessage) bool { return msg.Type == "" && msg.Playback.Version == hostPause.Version+1 })
	if dup.Playback.MediaTime != 0.92 || dup.Playback.FrameVersion != hostPause.FrameVersion || len(dup.Strokes) != 1 {
		t.Fatalf("duplicate pause while paused should preserve settled frame and strokes: %+v", dup)
	}
	readPlayback(t, gws, func(msg playbackMessage) bool { return msg.Type == "" && msg.Playback.Version == hostPause.Version+1 })

	// Resume playing, then guest seeks while playing (incrementing frameVersion);
	// a stale pause carrying the pre-seek frameVersion must not pull playback back.
	sendClipCommand(t, hws, map[string]any{"type": "play", "clipId": clip.ID})
	resumed := playbackAction(t, hws, "play")
	playbackAction(t, gws, "play")

	f.clock.Store(int64(1500 * time.Millisecond))
	sendClipCommand(t, gws, map[string]any{"type": "seek", "clipId": clip.ID, "mediaTime": 2.0})
	playbackAction(t, hws, "seek")
	playbackAction(t, gws, "seek")

	f.clock.Store(int64(1600 * time.Millisecond))
	sendClipCommand(t, hws, map[string]any{
		"type": "pause", "clipId": clip.ID, "mediaTime": 1.4, "frameVersion": resumed.FrameVersion,
	})
	stalePause := playbackAction(t, hws, "pause")
	playbackAction(t, gws, "pause")
	if math.Abs(stalePause.MediaTime-2.1) > 1e-9 {
		t.Fatalf("stale frameVersion pause should use server position 2.1, got %+v", stalePause)
	}

	// An excessively skewed reported pause time (beyond maxSkew) falls back to server time.
	sendClipCommand(t, hws, map[string]any{"type": "play", "clipId": clip.ID})
	play3 := playbackAction(t, hws, "play")
	playbackAction(t, gws, "play")

	f.clock.Store(int64(1800 * time.Millisecond))
	sendClipCommand(t, hws, map[string]any{
		"type": "pause", "clipId": clip.ID, "mediaTime": 0.0, "frameVersion": play3.FrameVersion,
	})
	skewPause := playbackAction(t, hws, "pause")
	playbackAction(t, gws, "pause")
	if math.Abs(skewPause.MediaTime-2.3) > 1e-9 {
		t.Fatalf("excessive skew pause should fall back to server position 2.3, got %+v", skewPause)
	}
}

func TestPauseRejectsNonFiniteMediaTime(t *testing.T) {
	r := &room{
		activeClip: "c1",
		clips:      []*clip{{publicClip: publicClip{ID: "c1", clipMetadata: clipMetadata{Duration: 2.5}}}},
		playback:   playbackState{ClipID: "c1", State: playbackPlaying, PlaybackRate: 1},
	}
	for _, bad := range []float64{math.NaN(), math.Inf(1), math.Inf(-1)} {
		v := bad
		if msg := r.applyPlaybackCommand(roomCommand{Type: "pause", ClipID: "c1", MediaTime: &v}, time.Unix(1, 0)); msg != "播放时间无效" {
			t.Fatalf("non-finite pause mediaTime %v returned %q", bad, msg)
		}
	}
}
