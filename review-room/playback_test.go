package main

import (
	"context"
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
	sort := act(gws, "reorder_clips", map[string]any{"clipIds": []string{clip.ID, next.ID}})
	if sort.Actor != "Guest" || sort.Version != seek.Version+1 {
		t.Fatalf("reorder did not receive an ordered action: %+v", sort)
	}
	selectNext := act(gws, "select_clip", map[string]any{"clipId": next.ID})
	if selectNext.ClipID != next.ID || selectNext.Version != sort.Version+1 || selectNext.FrameVersion <= sort.FrameVersion ||
		selectNext.State != "paused" || selectNext.MediaTime != 0 {
		t.Fatalf("switch did not establish a new paused frame: %+v", selectNext)
	}
	sendClipCommand(t, hws, map[string]any{"type": "seek", "clipId": clip.ID, "mediaTime": 1.0})
	if msg := readPlayback(t, hws, func(msg playbackMessage) bool { return msg.Type == "error" }); msg.Error != "当前复盘片段已变更" {
		t.Fatalf("stale clip command: %q", msg.Error)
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
