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
	q.scopes.expireWatch(q.state.Revision)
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

func decodeOfflineState(raw []byte) (offlineState, bool) {
	var state offlineState
	if json.Unmarshal(raw, &state) != nil || state.Seen == nil || !filepath.IsAbs(state.Root) || state.RootID == "" || state.Revision == 0 {
		return offlineState{}, false
	}
	ids := make(map[string]bool)
	for _, job := range state.Jobs {
		if job == nil || job.SourceID == "" || len(job.Sample) != 64 || ids[job.ID] || job.CompletedAt <= 0 || job.Size <= 0 || job.Duration < 0 || job.Count < 0 {
			return offlineState{}, false
		}
		ids[job.ID] = true
		e := job.entry()
		if !offlineCandidate(e) || !state.Seen[offlineID(e)] || recordingID(state.watchGrant, job.SourceID, job.Size, job.ModTimeMs, job.Sample) != job.ID {
			return offlineState{}, false
		}
		code := job.ErrorCode
		job.Error, job.ErrorCode = "", ""
		switch job.Status {
		case "ready":
			if job.Count <= 0 {
				return offlineState{}, false
			}
		case "empty", "unanalyzed", "analyzing", "queued":
			if job.Count != 0 {
				return offlineState{}, false
			}
		case "failed":
			job.Error = "上次分析未完成，可手动重试"
			if msg := code.Error(); msg != "" {
				job.Error, job.ErrorCode = msg, code
			}
		case "pending":
			job.Error = offlinePending
		case "unavailable":
			job.Error = errRecordingUnavailable.Error()
		default:
			return offlineState{}, false
		}
		if !state.Enabled && (job.Status == "queued" || job.Status == "analyzing") {
			return offlineState{}, false
		}
	}
	return state, true
}

func (q *offlineQueue) load() {
	if q.path == "" {
		return
	}
	root, grant := q.scopes.watchDirectory()
	startSelection := func() {
		if q.scopes.selectedWatch(grant) {
			q.startLocked()
			return
		}
		q.scopes.expireWatch(grant.Revision)
		q.problem = "上次监听授权已失效，请重新选择录像监听目录"
	}
	raw, checkpoint, err := readOfflineState(q.path)
	if errors.Is(err, os.ErrNotExist) {
		if root != "" {
			startSelection()
		}
		return
	}
	q.problem = "无法载入录像任务，请检查助手目录"
	if err != nil {
		q.scopes.expireWatch(grant.Revision)
		return
	}
	state, valid := decodeOfflineState(raw)
	if !valid {
		q.checkpoint = checkpoint
		q.damagedCheckpoint = true
		startSelection()
		return
	}
	q.checkpoint = checkpoint
	q.problem = ""
	if root == "" {
		q.problem = errOfflineDirectory.Error()
		return
	}
	if state.watchGrant != grant || state.Root != root {
		startSelection()
		return
	}
	q.diskEnabled = state.Enabled
	q.state = state
	if !state.Enabled {
		q.scopes.expireWatch(state.Revision)
		return
	}
	if !q.restoreGrant() {
		for _, job := range q.state.Jobs {
			job.unavailable()
		}
		q.stopLocked("上次监听授权已失效，请重新选择录像监听目录")
		return
	}
	if !q.currentRoot() || q.run == nil {
		q.stopLocked(errOfflineDirectory.Error())
		return
	}
	q.interruptLocked(false)
	// Older checkpoints did not track stable identities beyond the visible
	// history. Also withhold eligibility from files present during downtime.
	for _, entry := range q.broker.Snapshot().Files {
		if entry.Ready && entry.Size > 0 && offlineCandidate(entry) {
			q.state.rememberRecording(entry.RelPath, recordingFileID(root, entry.RelPath))
		}
	}
	for _, job := range q.state.Jobs {
		q.state.rememberRecording(job.Path, job.SourceID)
		if job.Status != "queued" && job.Status != "pending" && !q.inputLocked(job).Valid() {
			job.unavailable()
		}
	}
	if q.saveLocked() == nil {
		q.beginLocked()
	}
}

func (q *offlineQueue) saveLocked() error {
	defer q.notifyLocked()
	latest := make(map[string]*offlineRecord)
	for _, job := range q.state.Jobs {
		latest[job.Path] = job
	}
	q.state.Jobs = slices.DeleteFunc(q.state.Jobs, func(job *offlineRecord) bool {
		return job.Status == "pending" && latest[job.Path] != job
	})
	for len(q.state.Jobs) > 64 {
		oldest := slices.IndexFunc(q.state.Jobs, func(r *offlineRecord) bool { return r.Status == "unavailable" })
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
	old, previous, readErr := readOfflineState(path)
	if id == "" || readErr != nil && !errors.Is(readErr, os.ErrNotExist) || previous != q.checkpoint {
		return errOfflineStorage
	}
	if q.damagedCheckpoint {
		// Only an explicit selection may replace a damaged queue. Retain
		// the original bytes, and never overwrite a file changed since load.
		if !q.scopes.selectedWatch(q.state.watchGrant) {
			return errOfflineStorage
		}
		copy, err := os.CreateTemp(parent, ".recordings-damaged-*.json")
		if err != nil {
			return err
		}
		_, err = copy.Write(old)
		if err == nil {
			err = copy.Sync()
		}
		closeErr := copy.Close()
		if err != nil || closeErr != nil {
			os.Remove(copy.Name())
			return errOfflineStorage
		}
		if _, latest, err := readOfflineState(path); err != nil || latest != previous {
			return errOfflineStorage
		}
	}
	if err := atomicReplace(tmp.Name(), path); err != nil {
		return err
	}
	q.damagedCheckpoint = false
	q.checkpoint = offlineCheckpoint{id: id, digest: sha256.Sum256(raw)}
	return nil
}
