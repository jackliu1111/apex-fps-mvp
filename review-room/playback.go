package main

import (
	"math"
	"time"
)

const playbackPaused = "paused"
const playbackPlaying = "playing"

type playbackState struct {
	ClipID       string  `json:"clipId"`
	State        string  `json:"state"`
	MediaTime    float64 `json:"mediaTime"`
	PlaybackRate float64 `json:"playbackRate"`
	ServerTime   int64   `json:"serverTime"`
	Version      uint64  `json:"version"`
	FrameVersion uint64  `json:"frameVersion"`
	Action       string  `json:"action,omitempty"`
	Actor        string  `json:"actor,omitempty"`
	ActorID      string  `json:"actorId,omitempty"`
}

func (r *room) syncPlaybackForSelection(now time.Time) {
	if r.playback.ClipID == r.activeClip {
		return
	}
	// Freeze only the outgoing clip's position and rate. Versions and
	// annotations belong to the room's current frame, never to a bookmark.
	if previous := r.clip(r.playback.ClipID); previous != nil {
		previous.resumeTime = r.playback.mediaPosition(now, previous.Duration)
		previous.resumeRate = r.playback.PlaybackRate
	}
	r.playback = playbackState{
		ClipID: r.activeClip, State: playbackPaused, PlaybackRate: 1,
		ServerTime: now.UnixMilli(), Version: r.playback.Version,
		FrameVersion: r.playback.FrameVersion + 1,
	}
	if next := r.clip(r.activeClip); next != nil && next.resumeRate > 0 {
		r.playback.MediaTime = next.resumeTime
		r.playback.PlaybackRate = next.resumeRate
	} else if next != nil && next.AutoCut != nil && next.AutoCut.RequestedStart != nil {
		r.playback.MediaTime = min(next.Duration, float64(*next.AutoCut.RequestedStart-next.AutoCut.Start)/1000)
	}
}

func (r *room) noteAction(m *member, action string) {
	r.playback.Version++
	r.playback.Action = action
	r.playback.Actor = m.Name
	r.playback.ActorID = m.ID
}

func (p playbackState) mediaPosition(now time.Time, duration float64) float64 {
	position := p.MediaTime
	if p.State == playbackPlaying {
		elapsed := float64(now.UnixMilli()-p.ServerTime) / 1000
		position += max(0, elapsed) * p.PlaybackRate
	}
	return min(duration, position)
}

func (r *room) applyPlaybackCommand(cmd roomCommand, now time.Time) string {
	c := r.clip(cmd.ClipID)
	if c == nil || cmd.ClipID != r.activeClip {
		return "当前复盘片段已变更"
	}

	p := r.playback
	position := p.mediaPosition(now, c.Duration)
	switch cmd.Type {
	case "play", "force_play":
		if cmd.Type == "play" {
			for _, m := range r.members {
				if m.peer != nil && c.Progress[m.ID] != 1 {
					return "还有成员尚未媒体就绪，可选择直接开播"
				}
			}
		}
		if position >= c.Duration {
			position = 0
		}
		if p.State != playbackPlaying {
			p.FrameVersion++
		}
		p.State = playbackPlaying
	case "pause":
		if cmd.MediaTime != nil {
			if math.IsNaN(*cmd.MediaTime) || math.IsInf(*cmd.MediaTime, 0) {
				return "播放时间无效"
			}
			if p.State == playbackPlaying && (cmd.FrameVersion == 0 || cmd.FrameVersion == p.FrameVersion) {
				reported := max(0, min(*cmd.MediaTime, c.Duration))
				maxSkew := max(1.0, p.PlaybackRate)
				if math.Abs(reported-position) <= maxSkew {
					position = reported
				}
			}
		}
		p.State = playbackPaused
	case "step":
		if p.State != playbackPaused {
			return "请暂停后逐帧复盘"
		}
		if cmd.Direction != -1 && cmd.Direction != 1 {
			return "逐帧方向无效"
		}
		rate := c.FrameRate
		if rate == 0 {
			rate = 60 // Legacy clients and files without usable track timing.
		}
		position = max(0, min(position+float64(cmd.Direction)/rate, c.Duration))
		if position != p.MediaTime {
			p.FrameVersion++
		}
	case "seek":
		if cmd.MediaTime == nil || math.IsNaN(*cmd.MediaTime) || math.IsInf(*cmd.MediaTime, 0) {
			return "播放时间无效"
		}
		position = max(0, min(*cmd.MediaTime, c.Duration))
		p.FrameVersion++
	case "set_rate":
		switch cmd.PlaybackRate {
		case 0.25, 0.5, 0.75, 1, 1.5, 2:
			p.PlaybackRate = cmd.PlaybackRate
		default:
			return "不支持该播放倍速"
		}
	}
	p.MediaTime = position
	p.ServerTime = now.UnixMilli()
	r.playback = p
	return ""
}

type clockPong struct {
	Type       string  `json:"type"`
	ClientTime float64 `json:"clientTime"`
	ServerTime int64   `json:"serverTime"`
}

type playbackHeartbeat struct {
	Type     string        `json:"type"`
	Playback playbackState `json:"playback"`
}

// A finished clip stays at its last frame until the next explicit play.
func (r *room) finishPlayback(now time.Time) {
	c := r.clip(r.activeClip)
	if c == nil || r.playback.State != playbackPlaying || r.playback.mediaPosition(now, c.Duration) < c.Duration {
		return
	}
	r.playback.State = playbackPaused
	r.playback.MediaTime = c.Duration
	r.playback.ServerTime = now.UnixMilli()
	r.playback.Version++
	r.playback.Action = ""
	r.playback.Actor = ""
	r.playback.ActorID = ""
}

func (s *server) sendPlaybackHeartbeat(r *room, m *member, p *peer) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.rooms[r.id] != r || m.peer != p {
		return
	}
	r.finishPlayback(s.now())
	p.send(playbackHeartbeat{Type: "playback_heartbeat", Playback: r.playback})
}
