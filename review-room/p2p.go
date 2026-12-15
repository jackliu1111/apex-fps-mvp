package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Only public STUN discovery addresses belong in room snapshots. Never pass
// through credentials, TURN URLs, or arbitrary WebRTC configuration.
func parseSTUNURLs(value string) ([]string, error) {
	urls := []string{}
	for _, item := range strings.Split(value, ",") {
		item = strings.TrimSpace(item)
		if item == "" || slices.Contains(urls, item) {
			continue
		}
		host, ok := strings.CutPrefix(item, "stun:")
		if !ok || len(urls) >= 8 || len(host) > 260 || !validSTUNHost(host) {
			return nil, fmt.Errorf("REVIEW_ROOM_STUN_URLS must contain up to 8 comma-separated stun:host[:port] URLs")
		}
		urls = append(urls, item)
	}
	return urls, nil
}

func validSTUNHost(host string) bool {
	if host == "" || strings.ContainsAny(host, "/@?#%") || strings.HasSuffix(host, ":") {
		return false
	}
	u, err := url.Parse("stun://" + host)
	if err != nil || u.Hostname() == "" || strings.Count(host, ":") > 1 && !strings.HasPrefix(host, "[") {
		return false
	}
	if u.Port() != "" {
		n, err := strconv.ParseUint(u.Port(), 10, 16)
		if err != nil || n == 0 {
			return false
		}
	}
	if strings.HasPrefix(host, "[") {
		return net.ParseIP(u.Hostname()) != nil
	}
	for _, c := range u.Hostname() {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '.') {
			return false
		}
	}
	return true
}

type rtcSignal struct {
	Generation  uint32 `json:"generation,omitempty"`
	Retry       bool   `json:"retry,omitempty"`
	Description *struct {
		Type string `json:"type"`
		SDP  string `json:"sdp"`
	} `json:"description,omitempty"`
	Candidate *struct {
		Candidate        string  `json:"candidate"`
		SDPMid           *string `json:"sdpMid"`
		SDPMLineIndex    *uint16 `json:"sdpMLineIndex"`
		UsernameFragment *string `json:"usernameFragment"`
	} `json:"candidate,omitempty"`
	Fallback bool `json:"fallback,omitempty"`
}

func (signal rtcSignal) valid() bool {
	if signal.Retry {
		return signal.Generation > 0 && !signal.Fallback && signal.Description == nil && signal.Candidate == nil
	}
	if signal.Fallback {
		return signal.Description == nil && signal.Candidate == nil
	}
	if d := signal.Description; d != nil {
		return signal.Candidate == nil && (d.Type == "offer" || d.Type == "answer") &&
			len(d.SDP) > 0 && len(d.SDP) <= 16*1024
	}
	c := signal.Candidate
	return c != nil && len(c.Candidate) <= 4096 && (c.Candidate != "" || c.SDPMid != nil || c.SDPMLineIndex != nil) &&
		(c.SDPMid == nil || len(*c.SDPMid) <= 256) && (c.UsernameFragment == nil || len(*c.UsernameFragment) <= 256)
}

type signalLimit struct {
	start        time.Time
	count, bytes int
}

func (l *signalLimit) allow(now time.Time, size int) bool {
	if l.start.IsZero() || now.Sub(l.start) >= 10*time.Second {
		*l = signalLimit{start: now}
	}
	if size == 0 || size > 24*1024 || l.count >= 128 || l.bytes+size > 256*1024 {
		return false
	}
	l.count++
	l.bytes += size
	return true
}

type rtcMessage struct {
	Type   string    `json:"type"`
	From   string    `json:"from"`
	Signal rtcSignal `json:"signal"`
}

// The caller has authenticated this exact socket under the room lock. Do not
// broadcast ICE endpoints or echo a client-supplied identity into another seat.
func (r *room) signal(sender *member, cmd roomCommand, now time.Time) {
	if !sender.P2P || cmd.To == sender.ID || !sender.peer.signals.allow(now, len(cmd.Signal)) {
		return
	}
	for _, target := range r.members {
		if target.ID != cmd.To || target.peer == nil || !target.P2P {
			continue
		}
		var signal rtcSignal
		decoder := json.NewDecoder(bytes.NewReader(cmd.Signal))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&signal) != nil || !signal.valid() ||
			(signal.Generation != 0 && (!sender.RetryP2P || !target.RetryP2P)) {
			return
		}
		// Keep ordering with the initial room snapshot, but reserve queue
		// space for normal updates. ICE bursts must not disconnect a peer.
		if len(target.peer.updates) < cap(target.peer.updates)-8 {
			target.peer.send(rtcMessage{Type: "rtc_signal", From: sender.ID, Signal: signal})
		}
		return
	}
}

// Requests belong to the live document, not the reusable seat token. A
// reconnect will discover its own current OPFS bitmap and request new gaps.
func (r *room) resetTransfers(m *member) {
	for _, c := range r.clips {
		if !m.ingest {
			c.purgeAt = time.Time{}
		}
		delete(c.Progress, m.ID)
		delete(c.Routes, m.ID)
		delete(c.paused, m.ID)
		delete(c.deferred, m.ID)
		delete(c.requests, m.ID)
		if c.isSourceOwner(m) {
			c.activeRestorer = ""
			c.HasSource = false
			c.announceUntil = time.Time{}
		}
	}
}

// The bitset replaces, rather than extends, the previous list. A ready server
// chunk can still be needed by a receiver who did not get it directly.
func (s *server) relayNeed(r *room, m *member, cmd roomCommand) string {
	c := r.clip(cmd.ClipID)
	if c == nil || c.removing || !c.PreferDirect {
		return ""
	}
	if cmd.Indices == nil || len(cmd.Indices) > len(c.Ready) {
		return "无效的中转分片"
	}
	var next []bool
	if len(cmd.Indices) != 0 && c.Progress[m.ID] < 1 && !(m.ID == c.Uploader && c.HasSource) {
		next = make([]bool, len(c.Ready))
		for _, i := range cmd.Indices {
			if i < 0 || i >= len(next) || next[i] {
				return "无效的中转分片"
			}
			next[i] = true
		}
	}
	if slices.Equal(c.requests[m.ID], next) {
		return ""
	}
	if next == nil {
		delete(c.requests, m.ID)
	} else {
		c.requests[m.ID] = next
	}
	s.publishLocked(r, false)
	return ""
}

// Compute the union before the global scheduler chooses leases. Clients
// predating relay_need cannot announce gaps, so they need every chunk.
func (r *room) refreshRelayNeeds() {
	for _, c := range r.clips {
		if !c.PreferDirect {
			continue
		}
		clear(c.RelayNeeded)
		for _, m := range r.members {
			if m.peer == nil || c.Progress[m.ID] >= 1 || c.paused[m.ID] || c.deferred[m.ID] ||
				(m.ID == c.Uploader && (c.HasSource || !c.fullyUploaded())) {
				continue
			}
			if m.peer.legacy {
				for i := range c.RelayNeeded {
					c.RelayNeeded[i] = true
				}
				break
			}
			for index, missing := range c.requests[m.ID] {
				if missing {
					c.RelayNeeded[index] = true
				}
			}
		}
	}
}
