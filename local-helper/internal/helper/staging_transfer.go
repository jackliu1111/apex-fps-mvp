package helper

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"time"
)

type deliveryTransfer struct {
	area       *stagingArea
	session    *ingestSession
	job        *deliveryJob
	entry      *stageEntry
	request    deliveryRequest
	ctx        context.Context
	authorized func() bool
}

func (t *deliveryTransfer) check() error {
	if t.ctx.Err() != nil || t.authorized != nil && !t.authorized() {
		return context.Canceled
	}
	if !t.area.current(t.entry.stageKey) {
		return errStageUnavailable
	}
	return nil
}

func (t *deliveryTransfer) run(hashes []string, pending []<-chan struct{}) {
	for _, done := range pending {
		select {
		case <-done:
		case <-t.ctx.Done():
		}
	}
	var clip ingestClip
	var registered bool
	err := t.attempt(0, preparing, func() error {
		if f, err := t.area.file(t.entry); err != nil {
			return err
		} else {
			f.Close()
		}
		if err := t.check(); err != nil {
			return err
		}
		t.area.mu.Lock()
		draining := t.job.drain != nil
		t.area.mu.Unlock()
		if draining {
			return errUploadGone
		}
		registered = true
		var err error
		clip, err = t.session.register(t.ctx, t.entry, t.request.OperationID, t.request.RestoreClipID)
		return err
	})
	t.area.mu.Lock()
	if t.job.registering != nil {
		close(t.job.registering)
		t.job.registering = nil
	}
	if err == nil {
		t.job.ClipID = clip.ID
	}
	t.area.mu.Unlock()
	if err == nil {
		sent := int64(0)
		for index, ready := range clip.Ready {
			if ready {
				sent += t.chunkSize(index)
			}
		}
		for index, ready := range clip.Ready {
			if ready {
				continue
			}
			offset := sent
			err = t.attempt(sent, uploading, func() error {
				return t.chunk(clip.ID, index, hashes[index], offset)
			})
			if err != nil {
				break
			}
			sent += t.chunkSize(index)
		}
	}
	// Cancellation may overtake a registration or an acknowledged final PUT.
	// The room keeps complete clips and removes only incomplete operations.
	retryable := true
	if err != nil && registered && t.request.RestoreClipID == "" && !errors.Is(err, errReceiptMissing) {
		id, withdrawErr := t.session.withdraw(t.request.OperationID)
		if id != "" {
			err = nil
			clip.ID = id
		}
		if withdrawErr != nil {
			retryable = false
		}
	}
	t.area.mu.Lock()
	defer t.area.mu.Unlock()
	j := t.job
	if j.drain != nil {
		j.drain.Stop()
	}
	j.cancel = nil
	j.BytesPerSec = 0
	j.Error = ""
	if err == nil {
		j.State, j.Sent, j.ClipID = uploadComplete, j.Size, clip.ID
		_ = t.area.persist(j.ID, ".sent", j.deliveryView)
		return
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, errReceiptMissing) || t.ctx.Err() != nil {
		j.State = uploadCancelled
		return
	}
	j.State = uploadFailed
	j.Error = deliveryReason(err)
	if !j.Automatic && j.drain == nil && retryable && !errors.Is(err, errStageMissing) && !errors.Is(err, errStageUnavailable) && !errors.Is(err, errUploadGone) {
		next := t.request
		next.ingestTarget = t.session.manualTarget
		j.retry = &next
		j.retryUntil = time.Now().Add(roomDisconnectGrace)
	}
}

func (t *deliveryTransfer) attempt(sent int64, state uploadState, fn func() error) error {
	delay := 300 * time.Millisecond
	started := time.Now()
	for {
		if err := t.check(); err != nil {
			return err
		}
		t.area.mu.Lock()
		if state == uploading && t.job.sendStart.IsZero() {
			t.job.sendStart, t.job.sendBase = time.Now(), sent
		}
		t.job.State, t.job.Sent, t.job.BytesPerSec, t.job.Error = state, sent, 0, ""
		t.area.mu.Unlock()
		err := fn()
		if err == nil {
			// A response may win the HTTP race after the room has already
			// revoked this transfer. Reconcile with withdraw before saving a receipt.
			if t.job.Automatic {
				return t.ctx.Err()
			}
			return nil
		}
		if check := t.check(); check != nil {
			return check
		}
		waiting := errors.Is(err, errUploadWaiting)
		if !waiting && !errors.Is(err, errUploadOffline) || time.Since(started) >= 6*time.Hour {
			return err
		}
		t.area.mu.Lock()
		t.job.State, t.job.Sent, t.job.BytesPerSec = retrying, sent, 0
		if !waiting {
			t.job.Error = uploadOffline
		}
		t.area.mu.Unlock()
		select {
		case <-t.ctx.Done():
			return t.ctx.Err()
		case <-time.After(delay):
		}
		delay = min(delay*2, 5*time.Second)
	}
}

func (t *deliveryTransfer) chunkSize(index int) int64 {
	return min(uploadChunkSize, t.entry.Size-int64(index)*uploadChunkSize)
}

func (t *deliveryTransfer) chunk(clip string, index int, hash string, sent int64) error {
	q := t.area.server.uploads
	select {
	case <-t.ctx.Done():
		return t.ctx.Err()
	case q.send <- struct{}{}:
	}
	defer func() { <-q.send }()
	if err := t.check(); err != nil {
		return err
	}
	f, err := t.area.file(t.entry)
	if err != nil {
		return err
	}
	data := make([]byte, t.chunkSize(index))
	_, err = f.ReadAt(data, int64(index)*uploadChunkSize)
	f.Close()
	if err != nil {
		return errStageMissing
	}
	digest := sha256.Sum256(data)
	if hex.EncodeToString(digest[:]) != hash {
		return errStageMissing
	}
	if err = t.check(); err != nil {
		return err
	}
	reader := &deliveryReader{
		uploadReader: uploadReader{ctx: t.ctx, data: bytes.NewReader(data), rate: t.request.BytesPerSec},
		transfer:     t, base: sent,
	}
	return t.session.put(t.ctx, clip, index, reader, int64(len(data)))
}

// Report bytes actually read by the HTTP transport. Reserve the last byte for
// the room's acknowledgement. A rejected chunk returns to its confirmed offset.
type deliveryReader struct {
	uploadReader
	transfer *deliveryTransfer
	checked  time.Time
	base, n  int64
}

func (r *deliveryReader) Read(buf []byte) (int, error) {
	n, err := r.uploadReader.Read(buf)
	if n == 0 {
		return n, err
	}
	t := r.transfer
	if time.Since(r.checked) >= 250*time.Millisecond || r.data.Len() == 0 {
		if check := t.check(); check != nil {
			return 0, check
		}
		r.checked = time.Now()
	}
	r.n += int64(n)
	t.area.mu.Lock()
	if t.job.State == uploading {
		t.job.Sent = min(t.job.Size-1, r.base+r.n)
		t.job.lastSent = time.Now()
	}
	t.area.mu.Unlock()
	return n, err
}
