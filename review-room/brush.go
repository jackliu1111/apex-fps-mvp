package main

import "slices"

const (
	maxFrameStrokes = 48
	maxStrokePoints = 1024
	maxPointBatch   = 32
)

type brushPoint struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
}

type brushStroke struct {
	ID       string       `json:"id"`
	MemberID string       `json:"memberId"`
	Color    string       `json:"color"`
	Points   []brushPoint `json:"points,omitempty"`
	open     bool
}

type brushEvent struct {
	Type         string       `json:"type"`
	ClipID       string       `json:"clipId"`
	FrameVersion uint64       `json:"frameVersion"`
	Stroke       *brushStroke `json:"stroke,omitempty"`
}

func (r *room) resetBrushForPlayback() {
	if r.brushFrame != r.playback.FrameVersion || r.playback.State != playbackPaused {
		r.strokes = nil
		r.brushFrame = r.playback.FrameVersion
	}
}

func (r *room) snapshotStrokes() []brushStroke {
	r.resetBrushForPlayback()
	strokes := make([]brushStroke, len(r.strokes))
	for i, stroke := range r.strokes {
		strokes[i] = stroke
		strokes[i].Points = slices.Clone(stroke.Points)
	}
	return strokes
}

func (r *room) applyBrushCommand(m *member, cmd roomCommand) string {
	r.resetBrushForPlayback()
	if r.activeClip == "" || r.activeClip != cmd.ClipID || r.brushFrame != cmd.FrameVersion ||
		r.playback.State != playbackPaused {
		return "请在当前暂停帧使用画笔"
	}

	event := brushEvent{Type: cmd.Type, ClipID: r.activeClip, FrameVersion: r.brushFrame}
	switch cmd.Type {
	case "stroke_clear":
		if len(r.strokes) == 0 {
			return ""
		}
		r.strokes = nil
	case "stroke_undo":
		idx := -1
		for i := len(r.strokes) - 1; i >= 0; i-- {
			if r.strokes[i].MemberID == m.ID {
				idx = i
				break
			}
		}
		if idx < 0 {
			return ""
		}
		event.Stroke = &brushStroke{ID: r.strokes[idx].ID, MemberID: m.ID, Color: m.Color}
		r.strokes = slices.Delete(r.strokes, idx, idx+1)
	case "stroke_start", "stroke_points", "stroke_end":
		if len(cmd.StrokeID) == 0 || len(cmd.StrokeID) > 64 || len(cmd.Points) > maxPointBatch {
			return "画笔笔迹无效"
		}
		for _, point := range cmd.Points {
			if !(point.X >= 0 && point.X <= 1 && point.Y >= 0 && point.Y <= 1) {
				return "画笔坐标超出画面"
			}
		}

		i := slices.IndexFunc(r.strokes, func(stroke brushStroke) bool {
			return stroke.MemberID == m.ID && stroke.ID == cmd.StrokeID
		})
		event.Stroke = &brushStroke{
			ID: cmd.StrokeID, MemberID: m.ID, Color: m.Color, Points: cmd.Points,
		}
		switch cmd.Type {
		case "stroke_start":
			if i >= 0 || len(cmd.Points) == 0 {
				return "画笔笔迹无效"
			}
			if len(r.strokes) >= maxFrameStrokes {
				return "当前帧画笔已满，请撤销或清空后继续"
			}
			for i := range r.strokes {
				if r.strokes[i].MemberID == m.ID {
					r.strokes[i].open = false
				}
			}
			r.strokes = append(r.strokes, brushStroke{
				ID: cmd.StrokeID, MemberID: m.ID, Color: m.Color,
				Points: slices.Clone(cmd.Points), open: true,
			})
		case "stroke_points":
			if i < 0 || !r.strokes[i].open || len(cmd.Points) == 0 {
				// Another member may have cleared this stroke while they were drawing.
				return ""
			}
			if len(r.strokes[i].Points)+len(cmd.Points) > maxStrokePoints {
				return "单笔画线已达到长度上限"
			}
			r.strokes[i].Points = append(r.strokes[i].Points, cmd.Points...)
		case "stroke_end":
			if i < 0 || !r.strokes[i].open {
				return ""
			}
			r.strokes[i].open = false
		}
	}
	r.broadcast(event)
	return ""
}
