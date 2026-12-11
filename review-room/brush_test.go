package main

import (
	"context"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

type receivedStroke struct {
	ID       string                   `json:"id"`
	MemberID string                   `json:"memberId"`
	Color    string                   `json:"color"`
	Points   []struct{ X, Y float64 } `json:"points"`
}

type receivedBrushFrame struct {
	Type         string           `json:"type"`
	ClipID       string           `json:"clipId"`
	FrameVersion uint64           `json:"frameVersion"`
	Stroke       receivedStroke   `json:"stroke"`
	Strokes      []receivedStroke `json:"strokes"`
	Playback     struct {
		ClipID       string
		State        string
		FrameVersion uint64
	} `json:"playback"`
}

func readBrush(t *testing.T, ws *websocket.Conn, accepts func(receivedBrushFrame) bool) receivedBrushFrame {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	for {
		var frame receivedBrushFrame
		if err := wsjson.Read(ctx, ws, &frame); err != nil {
			t.Fatal(err)
		}
		if accepts(frame) {
			return frame
		}
	}
}

func TestPausedFrameStrokesBroadcastAndRejoinWithAuthoritativeColors(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	hws := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	gws := f.connect(t, guest)
	roomState := readState(t, hws, host.Member, 2, 2)
	readState(t, gws, host.Member, 2, 2)
	clip := addClip(t, f, host, 2, "fight.mp4")
	current := readBrush(t, hws, func(b receivedBrushFrame) bool { return b.Playback.ClipID == clip.ID })

	draw := func(ws *websocket.Conn, action, strokeID string, x, y float64) {
		sendClipCommand(t, ws, map[string]any{
			"type": action, "clipId": clip.ID, "frameVersion": current.Playback.FrameVersion,
			"strokeId": strokeID, "points": []map[string]float64{{"x": x, "y": y}},
		})
	}
	draw(hws, "stroke_start", "circling", 0.25, 0.5)
	event := readBrush(t, gws, func(b receivedBrushFrame) bool { return b.Type == "stroke_start" })
	if event.FrameVersion != current.Playback.FrameVersion || event.Stroke.MemberID != host.Member ||
		event.Stroke.Color != roomState.Members[0].Color || event.Stroke.Points[0].X != 0.25 {
		t.Fatalf("incorrect stroke event: %+v", event)
	}
	draw(hws, "stroke_points", "circling", 0.75, 0.5)
	move := readBrush(t, gws, func(b receivedBrushFrame) bool { return b.Type == "stroke_points" })
	if len(move.Stroke.Points) != 1 || move.Stroke.Points[0].X != 0.75 {
		t.Fatalf("point append is not incremental: %+v", move)
	}
	draw(gws, "stroke_start", "same-frame", 0.1, 0.2)
	readBrush(t, hws, func(b receivedBrushFrame) bool { return b.Type == "stroke_start" && b.Stroke.ID == "same-frame" })
	sendClipCommand(t, gws, map[string]any{
		"type": "stroke_undo", "clipId": clip.ID, "frameVersion": current.Playback.FrameVersion,
	})
	undo := readBrush(t, hws, func(b receivedBrushFrame) bool { return b.Type == "stroke_undo" })
	if undo.Stroke.ID != "same-frame" || undo.Stroke.MemberID != guest.Member {
		t.Fatalf("undo removed the wrong member's stroke: %+v", undo)
	}

	late := f.join(t, host, "Late")
	lws := f.connect(t, late)
	rejoined := readBrush(t, lws, func(b receivedBrushFrame) bool { return b.Playback.ClipID == clip.ID })
	if len(rejoined.Strokes) != 1 || rejoined.Strokes[0].MemberID != host.Member || len(rejoined.Strokes[0].Points) != 2 {
		t.Fatalf("snapshot lost current paused-frame strokes: %+v", rejoined)
	}
	sendClipCommand(t, lws, map[string]any{
		"type": "stroke_clear", "clipId": clip.ID, "frameVersion": current.Playback.FrameVersion,
	})
	readBrush(t, hws, func(b receivedBrushFrame) bool { return b.Type == "stroke_clear" })

	draw(hws, "stroke_start", "before-seek", 0.25, 0.5)
	readBrush(t, gws, func(b receivedBrushFrame) bool { return b.Type == "stroke_start" && b.Stroke.ID == "before-seek" })
	sendClipCommand(t, gws, map[string]any{"type": "seek", "clipId": clip.ID, "mediaTime": 1.0})
	newFrame := readBrush(t, hws, func(b receivedBrushFrame) bool {
		return b.Playback.ClipID == clip.ID && b.Playback.FrameVersion > current.Playback.FrameVersion
	})
	if len(newFrame.Strokes) != 0 {
		t.Fatalf("seek left strokes on the new frame: %+v", newFrame)
	}
	draw(hws, "stroke_points", "before-seek", 1, 0)
	readBrush(t, hws, func(b receivedBrushFrame) bool { return b.Type == "error" })

	current = newFrame
	draw(hws, "stroke_start", "before-play", 0.25, 0.5)
	readBrush(t, gws, func(b receivedBrushFrame) bool { return b.Type == "stroke_start" && b.Stroke.ID == "before-play" })
	sendClipCommand(t, gws, map[string]any{"type": "force_play", "clipId": clip.ID})
	playing := readBrush(t, hws, func(b receivedBrushFrame) bool { return b.Playback.State == "playing" })
	if len(playing.Strokes) != 0 {
		t.Fatalf("playing left paused-frame strokes: %+v", playing)
	}
	current = playing
	draw(hws, "stroke_start", "during-play", 0.25, 0.5)
	readBrush(t, hws, func(b receivedBrushFrame) bool { return b.Type == "error" })
}

func TestStepAndSelectionResetPausedAnnotations(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	first := addClip(t, f, host, 5, "fight.mp4")
	second := addClip(t, f, host, 4, "rotate.mp4")
	frame := readBrush(t, ws, func(b receivedBrushFrame) bool { return b.Playback.ClipID == first.ID })
	draw := func(frameVersion uint64, name string) {
		// Frame coordinates use closed intervals and accept the content corners.
		sendClipCommand(t, ws, map[string]any{
			"type": "stroke_start", "clipId": first.ID, "frameVersion": frameVersion,
			"strokeId": name, "points": []map[string]float64{{"x": 0, "y": 1}},
		})
		readBrush(t, ws, func(b receivedBrushFrame) bool {
			return b.Type == "stroke_start" && b.Stroke.ID == name
		})
	}
	draw(frame.Playback.FrameVersion, "before-step")
	sendClipCommand(t, ws, map[string]any{"type": "step", "clipId": first.ID, "mediaTime": 1.0 / 60})
	stepped := readBrush(t, ws, func(b receivedBrushFrame) bool {
		return b.Playback.FrameVersion > frame.Playback.FrameVersion
	})
	if len(stepped.Strokes) != 0 {
		t.Fatalf("frame step retained annotations: %+v", stepped)
	}
	draw(stepped.Playback.FrameVersion, "before-selection")
	sendClipCommand(t, ws, map[string]any{"type": "select_clip", "clipId": second.ID})
	selected := readBrush(t, ws, func(b receivedBrushFrame) bool { return b.Playback.ClipID == second.ID })
	if len(selected.Strokes) != 0 {
		t.Fatalf("clip selection retained annotations: %+v", selected)
	}
}
