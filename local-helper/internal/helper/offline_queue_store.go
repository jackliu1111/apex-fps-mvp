package helper

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
)

const maxOfflineStateBytes = 4 << 20

// The enabled JSON and its one-byte grant must agree. The separate file is
// opened before consent is saved so Stop can revoke it even when a directory
// becomes read-only or Windows prevents replacing the JSON.
var offlineGrantName = regexp.MustCompile(`^[.]offline-grant-[A-Za-z0-9_-]+$`)

func (q *offlineQueue) createGrant() bool {
	if q.path == "" || os.MkdirAll(filepath.Dir(q.path), 0700) != nil {
		return false
	}
	f, err := os.CreateTemp(filepath.Dir(q.path), ".offline-grant-*")
	if err != nil {
		return false
	}
	q.grant = f
	q.state.Grant = filepath.Base(f.Name())
	q.state.GrantID = offlineFileID(f)
	if _, err := f.WriteString("1"); err != nil || f.Sync() != nil || !q.validGrant(f) {
		q.revokeGrant()
		return false
	}
	return true
}

func (q *offlineQueue) validGrant(f *os.File) bool {
	info, err := os.Lstat(f.Name())
	if err != nil || !info.Mode().IsRegular() || info.Size() != 1 || q.state.GrantID == "" {
		return false
	}
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) || offlineFileID(f) != q.state.GrantID {
		return false
	}
	var b [1]byte
	_, err = f.ReadAt(b[:], 0)
	return err == nil && b[0] == '1'
}

func (q *offlineQueue) restoreGrant() bool {
	if !offlineGrantName.MatchString(q.state.Grant) {
		return false
	}
	path := filepath.Join(filepath.Dir(q.path), q.state.Grant)
	if info, err := os.Lstat(path); err != nil || !info.Mode().IsRegular() {
		return false
	}
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return false
	}
	if !q.validGrant(f) {
		f.Close()
		return false
	}
	q.grant = f
	return true
}

func (q *offlineQueue) revokeGrant() {
	f := q.grant
	if f == nil {
		return
	}
	q.grant = nil
	if !q.validGrant(f) {
		f.Close()
		return
	}
	before, err := f.Stat()
	if err != nil || f.Truncate(0) != nil || f.Sync() != nil {
		f.Close()
		return
	}
	f.Close()
	// An empty grant can never authorize a restart. Remove only our own
	// unchanged, empty file when its directory still permits cleanup.
	if info, err := os.Lstat(f.Name()); err == nil && info.Mode().IsRegular() && info.Size() == 0 && os.SameFile(before, info) {
		_ = os.Remove(f.Name())
	}
}

type offlineCheckpoint struct {
	id     string
	digest [sha256.Size]byte
}

func readOfflineState(path string) ([]byte, offlineCheckpoint, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, offlineCheckpoint{}, err
	}
	if !info.Mode().IsRegular() || info.Size() > maxOfflineStateBytes {
		return nil, offlineCheckpoint{}, errOfflineStorage
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, offlineCheckpoint{}, err
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return nil, offlineCheckpoint{}, errOfflineStorage
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxOfflineStateBytes+1))
	id := offlineFileID(f)
	if err != nil || len(raw) > maxOfflineStateBytes || id == "" {
		return nil, offlineCheckpoint{}, errOfflineStorage
	}
	return raw, offlineCheckpoint{id: id, digest: sha256.Sum256(raw)}, nil
}

func (q *offlineQueue) load() {
	if q.path == "" {
		return
	}
	raw, checkpoint, err := readOfflineState(q.path)
	if errors.Is(err, os.ErrNotExist) {
		return
	}
	q.problem = "无法载入本机剪辑记录，请检查目录后重新开启"
	var state offlineState
	if err != nil || json.Unmarshal(raw, &state) != nil ||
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
	q.checkpoint = checkpoint
	q.diskEnabled = state.Enabled
	q.state = state
	q.problem = ""
	if !state.Enabled {
		return
	}
	if !q.restoreGrant() {
		q.stopLocked("上次本机剪辑授权已失效，请确认后重新开启")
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
	if err == nil && len(raw) <= maxOfflineStateBytes && q.path != "" && q.saveOfflineState(raw) == nil {
		q.diskEnabled = q.state.Enabled
		return nil
	}
	if q.cancel != nil {
		q.cancel()
	}
	q.revokeGrant()
	q.state.Enabled = false
	q.interruptLocked(true)
	if q.diskEnabled {
		q.problem = errOfflineStopPending.Error()
		return errOfflineStopPending
	}
	q.problem = errOfflineStorage.Error()
	return errOfflineStorage
}

func (q *offlineQueue) saveOfflineState(raw []byte) error {
	path := q.path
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
	id := offlineFileID(tmp)
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	_, previous, readErr := readOfflineState(path)
	if id == "" || readErr != nil && !errors.Is(readErr, os.ErrNotExist) || previous != q.checkpoint {
		return errOfflineStorage
	}
	if err := atomicReplace(tmp.Name(), path); err != nil {
		return err
	}
	q.checkpoint = offlineCheckpoint{id: id, digest: sha256.Sum256(raw)}
	return nil
}
