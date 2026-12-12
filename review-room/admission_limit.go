package main

import (
	"net/http"
	"net/netip"
	"os"
	"strconv"
	"time"
)

// Both tables are protected by server.mu. Only existing, server-generated room
// IDs can enter the passcode table. Creation uses a separate budget per source.
type admissionLimits struct {
	create, passcode admissionWindows
}

const (
	admissionWindow     = time.Minute
	admissionAttempts   = 10
	maxAdmissionWindows = 4096
)

type admissionKey struct {
	source netip.Addr
	room   string
}

type admissionCounter struct {
	expires  time.Time
	attempts int
}

type admissionWindows struct {
	counters map[admissionKey]admissionCounter
	order    []admissionKey
}

func (w *admissionWindows) retryAfter(key admissionKey, now time.Time) time.Duration {
	if c := w.counters[key]; c.attempts >= admissionAttempts && now.Before(c.expires) {
		return c.expires.Sub(now)
	}
	return 0
}

// Fixed windows expire in insertion order. Under pressure, evict the oldest
// window instead of retaining an unbounded number of client addresses.
func (w *admissionWindows) record(key admissionKey, now time.Time) {
	if w.counters == nil {
		w.counters = make(map[admissionKey]admissionCounter)
	}
	c := w.counters[key]
	if now.Before(c.expires) {
		c.attempts++
		w.counters[key] = c
		return
	}
	for len(w.order) > 0 && (len(w.order) >= maxAdmissionWindows || !now.Before(w.counters[w.order[0]].expires)) {
		delete(w.counters, w.order[0])
		w.order = w.order[1:]
	}
	w.order = append(w.order, key)
	w.counters[key] = admissionCounter{expires: now.Add(admissionWindow), attempts: 1}
}

func admissionSource(req *http.Request) netip.Addr {
	peer, _ := netip.ParseAddrPort(req.RemoteAddr)
	ip := peer.Addr().Unmap()
	// Only a co-located proxy configured to overwrite this header can vouch
	// for the client. Never consume a chain supplied by the caller.
	if ip.IsLoopback() && os.Getenv("REVIEW_ROOM_TRUST_LOCAL_PROXY") == "1" {
		if values := req.Header.Values("X-Real-IP"); len(values) == 1 {
			if addr, err := netip.ParseAddr(values[0]); err == nil && addr.Zone() == "" {
				ip = addr.Unmap()
			}
		}
	}
	if ip.Is6() {
		ip = netip.PrefixFrom(ip, 64).Masked().Addr()
	}
	return ip
}

func rejectLimitedAdmission(w http.ResponseWriter, wait time.Duration) {
	seconds := strconv.Itoa(int((wait + time.Second - 1) / time.Second))
	w.Header().Set("Retry-After", seconds)
	reject(w, http.StatusTooManyRequests, "尝试次数过多，请在 "+seconds+" 秒后重试")
}
