package main

import (
	"context"
	"io"
	"net/http"
	"strconv"
	"time"
)

const (
	minThrottleBytesPerSec int64 = 64 * 1024
	maxThrottleDeadline          = 5 * time.Minute
)

func parseRateLimit(req *http.Request) int64 {
	raw := req.URL.Query().Get("rate")
	if raw == "" {
		return 0
	}
	rate, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || rate <= 0 {
		return 0
	}
	return max(rate, minThrottleBytesPerSec)
}

func downloadDeadlineFor(size, rate int64) time.Duration {
	if rate <= 0 {
		return 2 * time.Minute
	}
	needed := time.Duration(float64(size)/float64(rate)*float64(time.Second)) + 30*time.Second
	return min(maxThrottleDeadline, max(2*time.Minute, needed))
}

// Smooth streaming token bucket for chunk downloads so rate-limited clients
// never suffer 4 MiB bursts that spike FPS game latency.
type rateLimitedReader struct {
	ctx        context.Context
	r          io.Reader
	rate       float64
	burst      float64
	tokens     float64
	lastRefill time.Time
	now        func() time.Time
}

func newRateLimitedReader(ctx context.Context, r io.Reader, bytesPerSec int64, now func() time.Time) io.Reader {
	if bytesPerSec <= 0 {
		return r
	}
	if now == nil {
		now = time.Now
	}
	burst := float64(min(int64(copyBufferSize), max(int64(4096), bytesPerSec/10)))
	return &rateLimitedReader{
		ctx:        ctx,
		r:          r,
		rate:       float64(bytesPerSec),
		burst:      burst,
		tokens:     burst,
		lastRefill: now(),
		now:        now,
	}
}

func (rl *rateLimitedReader) Read(p []byte) (int, error) {
	if err := rl.ctx.Err(); err != nil {
		return 0, err
	}
	maxChunk := int(rl.burst)
	if maxChunk > 0 && len(p) > maxChunk {
		p = p[:maxChunk]
	}
	n, err := rl.r.Read(p)
	if n <= 0 {
		return n, err
	}
	current := rl.now()
	elapsed := current.Sub(rl.lastRefill).Seconds()
	if elapsed > 0 {
		rl.tokens = min(rl.burst, rl.tokens+elapsed*rl.rate)
		rl.lastRefill = current
	}
	rl.tokens -= float64(n)
	if rl.tokens < 0 {
		wait := time.Duration((-rl.tokens / rl.rate) * float64(time.Second))
		if wait > 0 {
			timer := time.NewTimer(wait)
			select {
			case <-rl.ctx.Done():
				timer.Stop()
				return n, rl.ctx.Err()
			case <-timer.C:
			}
			rl.lastRefill = rl.now()
			rl.tokens = 0
		}
	}
	return n, err
}
