package main

import (
	"context"
	"io"
	"slices"
	"time"
)

// A focus lease is shared by every streaming HTTP request for one direction.
// Reassigning it cancels the old streams even if a proxy keeps them connected.
type transferFocus struct {
	id     string
	ctx    context.Context
	cancel context.CancelFunc
}

func (f *transferFocus) assign(id string) {
	if id == f.id {
		return
	}
	if f.cancel != nil {
		f.cancel()
	}
	*f = transferFocus{id: id}
	if id != "" {
		f.ctx, f.cancel = context.WithCancel(context.Background())
	}
}

func (c *clip) fullyUploaded() bool {
	return !slices.Contains(c.Ready, false)
}

func (r *room) canUpload(c *clip) bool {
	if c.fullyUploaded() || !c.hasSource {
		return false
	}
	for _, m := range r.members {
		if m.ID == c.Uploader {
			return m.peer != nil
		}
	}
	return false
}

func (r *room) needsDownload(c *clip, foreground bool) bool {
	complete := c.fullyUploaded()
	if !complete && !r.canUpload(c) {
		return false
	}
	for _, m := range r.members {
		hasOriginal := m.ID == c.Uploader && c.hasSource
		if m.peer != nil && !hasOriginal && c.Progress[m.ID] < 1 &&
			(foreground || !c.deferred[m.ID]) {
			return true
		}
	}
	return false
}

func (r *room) refreshTransferFocus() {
	upload, download := "", ""
	active := r.clip(r.activeClip)
	if active != nil {
		if r.canUpload(active) {
			upload = active.ID
		}
		if r.needsDownload(active, true) {
			download = active.ID
		}
	}
	for _, c := range r.clips {
		if upload != "" && download != "" {
			break
		}
		if upload == "" && r.canUpload(c) {
			upload = c.ID
		}
		if download == "" && r.needsDownload(c, false) {
			download = c.ID
		}
	}
	r.uploadFocus.assign(upload)
	r.downloadFocus.assign(download)
}

func (r *room) promoteReorderedClip(reordered []*clip) {
	active := r.clip(r.activeClip)
	before, after := slices.Index(r.clips, active), slices.Index(reordered, active)
	if after <= 0 {
		return
	}
	for _, c := range reordered[:after] {
		if slices.Index(r.clips, c) > before && (r.canUpload(c) || r.needsDownload(c, true)) {
			r.activeClip = c.ID
			return
		}
	}
}

type leasedReader struct {
	ctx context.Context
	io.Reader
}

func (r leasedReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(p)
}

// Deadlines interrupt a Read or Write already blocked in net/http. Wait for
// the callback if it started, so it cannot access the response after return.
func interruptOnFocusChange(ctx context.Context, deadline func(time.Time) error) func() {
	done := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		defer close(done)
		deadline(time.Now())
	})
	return func() {
		if !stop() {
			<-done
		}
	}
}
