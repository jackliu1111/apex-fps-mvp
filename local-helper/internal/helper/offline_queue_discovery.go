package helper

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
)

func (q *offlineQueue) directory() (string, string, error) {
	root, err := q.scopes.Get(ScopeRoomAutoCut)
	if err != nil || isIgnoredWatchDir(filepath.Base(root)) {
		return "", "", errOfflineDirectory
	}
	q.broker.mu.Lock()
	bound := q.broker.scope == ScopeRoomAutoCut && q.broker.dir == root && q.broker.watcher != nil && !q.broker.closed
	q.broker.mu.Unlock()
	canonical, err := ResolveDirectory(root)
	if !bound || err != nil || canonical != root {
		return "", "", errOfflineDirectory
	}
	id := recordingDirectoryID(root)
	if id == "" {
		return "", "", errOfflineDirectory
	}
	return root, id, nil
}

func recordingDirectoryID(root string) string {
	dir, err := os.Open(root)
	if err != nil {
		return ""
	}
	defer dir.Close()
	return offlineFileID(dir)
}

func (q *offlineQueue) currentRoot() bool {
	root, id, err := q.directory()
	return err == nil && root == q.state.Root && id == q.state.RootID
}

func offlineID(e FileEntry) string {
	digest := sha256.Sum256([]byte(fmt.Sprintf("%s\x00%d\x00%d", e.RelPath, e.Size, e.ModTimeMs)))
	return hex.EncodeToString(digest[:16])
}

// Keep the path key for cheap snapshot filtering, and a file-version key
// so renaming a recording or moving it into a subfolder is not a new match.
func offlineVersion(source string, size, modified int64) string {
	return fmt.Sprintf("file:%s:%d:%d", source, size, modified)
}

func markExistingRecording(seen map[string]bool, root string, e FileEntry) {
	seen[offlineID(e)] = true
	if !offlineCandidate(e) {
		return
	}
	if id := recordingFileID(root, e.RelPath); id != "" {
		seen[offlineVersion(id, e.Size, e.ModTimeMs)] = true
	}
}

func recordingFileID(root, rel string) string {
	f, err := os.OpenInRoot(root, filepath.FromSlash(rel))
	if err != nil {
		return ""
	}
	defer f.Close()
	return offlineFileID(f)
}

func offlineCandidate(e FileEntry) bool {
	rel, err := ValidateRelPath(e.RelPath)
	if err != nil || rel != e.RelPath || path.Base(rel) != e.Name || !isCandidateWatchVideo(e.Name) {
		return false
	}
	parts := strings.Split(rel, "/")
	for _, part := range parts[:len(parts)-1] {
		if isIgnoredWatchDir(part) {
			return false
		}
		switch strings.ToLower(part) {
		case "temp", "tmp", "temporary", "临时":
			return false
		}
	}
	stem := strings.ToLower(strings.TrimSuffix(e.Name, path.Ext(e.Name)))
	for _, suffix := range []string{".tmp", ".part", ".crdownload", ".incomplete"} {
		if strings.HasSuffix(stem, suffix) {
			return false
		}
	}
	return true
}

func (job *offlineRecord) readable(input offlineInput) bool {
	return job.SourceID != "" && job.SourceID == offlineReadableID(input)
}

func (q *offlineQueue) relocateQueued(ctx context.Context, job *offlineRecord, input *offlineInput) bool {
	q.ScopeChanged()
	if ctx.Err() != nil || job.SourceID == "" {
		return false
	}

	// Scan only when the queued path failed, without blocking Stop or discovery.
	var moved FileEntry
	for _, e := range scanWatchDirEntries(input.Root) {
		if ctx.Err() != nil {
			return false
		}
		if e.Size != input.Size || e.ModTimeMs != input.ModTimeMs || !offlineCandidate(e) ||
			recordingFileID(input.Root, e.RelPath) != job.SourceID {
			continue
		}
		if moved.RelPath != "" {
			return false
		}
		moved = e
	}
	if moved.RelPath == "" || ctx.Err() != nil || !job.readable(offlineInput{Root: input.Root, FileEntry: moved}) {
		return false
	}

	q.mu.Lock()
	defer q.mu.Unlock()
	if ctx.Err() != nil || job.Status != "analyzing" {
		return false
	}
	if !q.currentRoot() {
		q.stopLocked(errOfflineDirectory.Error())
		return false
	}
	id := offlineID(moved)
	for _, other := range q.state.Jobs {
		if other != job && other.ID == id {
			return false
		}
	}
	job.Path, job.Name, job.ID = moved.RelPath, moved.Name, id
	q.state.Seen[id] = true
	*input = job.input(q.state.Origin, q.state.Root)
	return q.saveLocked() == nil
}

func offlineReadableID(input offlineInput) string {
	if canonical, err := ResolveDirectory(input.Root); err != nil || canonical != input.Root {
		return ""
	}
	_, _, before, err := ResolveScopedRelFile(input.Root, input.Token)
	if err != nil || before.Size() != input.Size || before.ModTime().UnixMilli() != input.ModTimeMs {
		return ""
	}
	f, err := os.OpenInRoot(input.Root, filepath.FromSlash(input.RelPath))
	if err != nil {
		return ""
	}
	defer f.Close()
	var b [1]byte
	if _, err = f.ReadAt(b[:], 0); err != nil {
		return ""
	}
	after, err := f.Stat()
	if err != nil || !os.SameFile(before, after) || after.Size() != input.Size || after.ModTime().UnixMilli() != input.ModTimeMs {
		return ""
	}
	return offlineFileID(f)
}

const offlineQuiet = time.Second

func (q *offlineQueue) observe(ctx context.Context, snap WatchSnapshot, events <-chan watchNotification, unsub func()) {
	defer q.wg.Done()
	defer unsub()
	var tick <-chan time.Time
	pending := q.discover(ctx, snap, nil)
	for {
		if len(pending) > 0 && tick == nil {
			tick = time.After(offlineQuiet)
		}
		select {
		case <-ctx.Done():
			return
		case event, ok := <-events:
			if !ok {
				return
			}
			if event.Snapshot != nil {
				q.ScopeChanged()
			}
			if event.File != nil && !event.File.Ready && event.File.Type != "removed" {
				continue
			}
			if tick == nil {
				tick = time.After(50 * time.Millisecond)
			}
			continue
		case <-tick:
			tick = nil
		}
		pending = q.discover(ctx, q.broker.Snapshot(), pending)
	}
}

func (q *offlineQueue) discover(ctx context.Context, snap WatchSnapshot, pending map[string]time.Time) map[string]time.Time {
	q.mu.Lock()
	if ctx.Err() != nil {
		q.mu.Unlock()
		return nil
	}
	if !q.currentRoot() {
		q.stopLocked(errOfflineDirectory.Error())
		q.mu.Unlock()
		return nil
	}
	next := make(map[string]time.Time)
	now := time.Now()
	var candidates []offlineInput
	for i := len(snap.Files) - 1; i >= 0; i-- {
		e := snap.Files[i]
		if !e.Ready || e.Size <= 0 {
			continue
		}
		id := offlineID(e)
		if q.state.Seen[id] || !offlineCandidate(e) {
			continue
		}
		since, tracked := pending[id]
		if !tracked {
			since = now
		}
		if now.Sub(since) < offlineQuiet {
			next[id] = since
			continue
		}
		candidates = append(candidates, offlineInput{Root: q.state.Root, ID: id, FileEntry: e})
	}
	q.mu.Unlock()

	var ready []*offlineRecord
	for _, e := range candidates {
		if ctx.Err() != nil {
			return nil
		}
		sourceID := offlineReadableID(e)
		if sourceID == "" {
			next[e.ID] = pending[e.ID]
			continue
		}
		job := &offlineRecord{
			offlineJob: offlineJob{ID: e.ID, Name: e.Name, CompletedAt: time.Now().UnixMilli(), Status: "queued"},
			Path:       e.RelPath, SourceID: sourceID, Size: e.Size, ModTimeMs: e.ModTimeMs,
		}
		ready = append(ready, job)
	}
	if len(ready) == 0 {
		return next
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if ctx.Err() != nil {
		return nil
	}
	if !q.currentRoot() {
		q.stopLocked(errOfflineDirectory.Error())
		return nil
	}
	for _, job := range ready {
		q.state.Seen[job.ID] = true
		version := offlineVersion(job.SourceID, job.Size, job.ModTimeMs)
		if q.state.Seen[version] {
			continue
		}
		q.state.Seen[version] = true
		q.state.Jobs = append(q.state.Jobs, job)
	}
	if q.saveLocked() == nil {
		q.signalLocked()
	}
	return next
}
