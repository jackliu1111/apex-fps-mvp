package helper

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
)

const maxOfflineStateBytes = 4 << 20

func (q *offlineQueue) load() {
	if q.path == "" {
		return
	}
	info, err := os.Lstat(q.path)
	if errors.Is(err, os.ErrNotExist) {
		return
	}
	q.problem = "无法载入本机剪辑记录，请检查目录后重新开启"
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxOfflineStateBytes {
		return
	}
	f, err := os.Open(q.path)
	if err != nil {
		return
	}
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) {
		f.Close()
		return
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxOfflineStateBytes+1))
	f.Close()
	var state offlineState
	if err != nil || len(raw) > maxOfflineStateBytes || json.Unmarshal(raw, &state) != nil ||
		!AllowedOrigin(state.Origin, q.origins) || state.Seen == nil || !filepath.IsAbs(state.Root) || state.RootID == "" {
		return
	}
	ids := make(map[string]bool)
	for _, job := range state.Jobs {
		if job == nil || job.SourceID == "" || !state.Seen[job.ID] || ids[job.ID] || job.CompletedAt <= 0 || job.Size <= 0 {
			return
		}
		ids[job.ID] = true
		e := job.input(state.Origin, state.Root).FileEntry
		if !offlineCandidate(e) || offlineID(e) != job.ID {
			return
		}
		job.Error = ""
		switch job.Status {
		case "done":
			if _, err := ValidateRelPath(job.Output); err != nil || job.Count <= 0 {
				return
			}
		case "empty", "analyzing", "cutting", "queued":
		case "failed":
			job.Error = "上次分析未完成，可手动重试"
		case "pending":
			job.Error = offlinePending
		case "review":
			job.Error = offlineReview
		default:
			return
		}
		if job.Status != "done" && (job.Output != "" || job.Count != 0) {
			return
		}
		if !state.Enabled && (job.Status == "queued" || job.Status == "analyzing" || job.Status == "cutting") {
			return
		}
	}
	q.checkpoint = info
	q.state = state
	q.problem = ""
	if !state.Enabled {
		return
	}
	if !q.currentRoot() || q.run == nil {
		q.stopLocked(errOfflineDirectory.Error())
		return
	}
	q.interruptLocked(false)
	if q.saveLocked() == nil {
		q.beginLocked()
	}
}

func (q *offlineQueue) saveLocked() error {
	latest := make(map[string]*offlineRecord)
	for _, job := range q.state.Jobs {
		latest[job.Path] = job
	}
	q.state.Jobs = slices.DeleteFunc(q.state.Jobs, func(job *offlineRecord) bool {
		return job.Status == "pending" && latest[job.Path] != job
	})
	for len(q.state.Jobs) > 64 {
		oldest := slices.IndexFunc(q.state.Jobs, func(r *offlineRecord) bool { return r.Status == "done" || r.Status == "empty" })
		if oldest < 0 {
			break
		}
		q.state.Jobs = slices.Delete(q.state.Jobs, oldest, oldest+1)
	}
	raw, err := json.Marshal(q.state)
	if err == nil && len(raw) <= maxOfflineStateBytes && q.path != "" && saveOfflineState(q.path, raw) == nil {
		q.checkpoint, _ = os.Lstat(q.path)
		return nil
	}
	if q.cancel != nil {
		q.cancel()
	}
	if current, err := os.Lstat(q.path); err == nil && current.Mode().IsRegular() && q.checkpoint != nil && os.SameFile(q.checkpoint, current) {
		// If the disk is full, a stale enabled record must not grant access on restart.
		_ = os.Remove(q.path)
		q.checkpoint = nil
	}
	q.state.Enabled = false
	q.interruptLocked(true)
	q.problem = errOfflineStorage.Error()
	return errOfflineStorage
}

func saveOfflineState(path string, raw []byte) error {
	if info, err := os.Lstat(path); err == nil && !info.Mode().IsRegular() {
		return errOfflineStorage
	}
	parent := filepath.Dir(path)
	if err := os.MkdirAll(parent, 0700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(parent, ".offline-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err = tmp.Write(raw); err == nil {
		err = tmp.Sync()
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return atomicReplace(tmp.Name(), path)
}
