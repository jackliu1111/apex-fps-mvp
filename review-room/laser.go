package main

import (
	"math"
	"time"
)

const (
	laserRateWindow   = time.Second
	laserMaxPerWindow = 75
	laserQueueReserve = 8
)

type laserLimit struct {
	start time.Time
	count int
}

func (l *laserLimit) allow(now time.Time) bool {
	if l.start.IsZero() || now.Sub(l.start) >= laserRateWindow {
		*l = laserLimit{start: now}
	}
	if l.count >= laserMaxPerWindow {
		return false
	}
	l.count++
	return true
}

type laserEvent struct {
	Type     string   `json:"type"`
	ClipID   string   `json:"clipId"`
	MemberID string   `json:"memberId"`
	Color    string   `json:"color,omitempty"`
	Name     string   `json:"name,omitempty"`
	X        *float64 `json:"x,omitempty"`
	Y        *float64 `json:"y,omitempty"`
}

func (r *room) broadcastLaser(excludeMemberID string, event laserEvent) {
	for _, target := range r.members {
		if target.ID == excludeMemberID || target.peer == nil {
			continue
		}
		// Reserve channel headroom so ephemeral pointer bursts never disconnect a
		// slow peer or crowd out playback, snapshots, or transfer signaling.
		if len(target.peer.updates) < cap(target.peer.updates)-laserQueueReserve {
			target.peer.send(event)
		}
	}
}

func (r *room) applyLaserCommand(m *member, cmd roomCommand, now time.Time) {
	switch cmd.Type {
	case "laser_move":
		if r.activeClip == "" || cmd.ClipID != r.activeClip || cmd.X == nil || cmd.Y == nil {
			return
		}
		x, y := *cmd.X, *cmd.Y
		if math.IsNaN(x) || math.IsInf(x, 0) || math.IsNaN(y) || math.IsInf(y, 0) ||
			x < 0 || x > 1 || y < 0 || y > 1 {
			return
		}
		if !m.peer.lasers.allow(now) {
			return
		}
		if r.lasers == nil {
			r.lasers = make(map[string]string)
		}
		r.lasers[m.ID] = r.activeClip
		r.active = now
		r.broadcastLaser(m.ID, laserEvent{
			Type:     "laser_move",
			ClipID:   r.activeClip,
			MemberID: m.ID,
			Color:    m.Color,
			Name:     m.Name,
			X:        &x,
			Y:        &y,
		})
	case "laser_end":
		prevClip, ok := r.lasers[m.ID]
		if !ok {
			return
		}
		if cmd.ClipID != "" && cmd.ClipID != prevClip {
			if prevClip != r.activeClip {
				delete(r.lasers, m.ID)
			}
			return
		}
		delete(r.lasers, m.ID)
		if r.activeClip != "" && prevClip == r.activeClip {
			r.broadcastLaser(m.ID, laserEvent{
				Type:     "laser_end",
				ClipID:   prevClip,
				MemberID: m.ID,
			})
		}
	}
}

func (r *room) clearLaser(memberID string) {
	prevClip, ok := r.lasers[memberID]
	if !ok {
		return
	}
	delete(r.lasers, memberID)
	if r.activeClip != "" && prevClip == r.activeClip {
		r.broadcastLaser(memberID, laserEvent{
			Type:     "laser_end",
			ClipID:   prevClip,
			MemberID: memberID,
		})
	}
}

func (r *room) clearAllLasers() {
	clear(r.lasers)
}
