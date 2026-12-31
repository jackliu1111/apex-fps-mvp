package helper

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

func (q *offlineQueue) directory() (string, watchGrant, error) {
	root, grant := q.scopes.watchDirectory()
	if root == "" || grant.Revision == 0 || grant.RootID == "" || isIgnoredWatchDir(filepath.Base(root)) {
		return "", watchGrant{}, errOfflineDirectory
	}
	q.broker.mu.Lock()
	bound := q.broker.scope == ScopeWatch && q.broker.dir == root && q.broker.rootID == grant.RootID && q.broker.watcher != nil && !q.broker.closed
	q.broker.mu.Unlock()
	canonical, err := ResolveDirectory(root)
	if !bound || err != nil || canonical != root || recordingDirectoryID(root) != grant.RootID {
		return "", watchGrant{}, errOfflineDirectory
	}
	return root, grant, nil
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
	root, grant, err := q.directory()
	return err == nil && root == q.state.Root && grant == q.state.watchGrant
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

// Every historical file matters for consent, including those outside the
// recent list. A new mtime, rename or replacement is not proof of a new stop.
// Zero size/mtime cannot be a real candidate and keeps the path opaque.
func (s *offlineState) rememberRecording(rel, source string) bool {
	pathKey := offlineID(FileEntry{RelPath: rel})
	known := s.Seen[pathKey]
	s.Seen[pathKey] = true
	if source != "" {
		sourceKey := "source:" + source
		known = known || s.Seen[sourceKey]
		s.Seen[sourceKey] = true
	}
	return known
}

// Snapshot all current paths and file IDs, even those still growing or
// outside visible history. Do not mark their versions analyzed.
func (q *offlineQueue) rememberPresentLocked() bool {
	entries, complete := watchInventory(q.state.Root, false)
	for _, e := range entries {
		if !offlineCandidate(e) {
			continue
		}
		source := recordingFileID(q.state.Root, e.RelPath)
		q.state.rememberRecording(e.RelPath, source)
		if source == "" {
			complete = false
		}
	}
	return complete
}

func (q *offlineQueue) addHistoryLocked() {
	entries := sortFileEntries(scanWatchDirEntries(q.state.Root))
	var newest []*offlineRecord
	for _, e := range entries {
		if !offlineCandidate(e) || e.Size <= 0 {
			continue
		}
		source := recordingFileID(q.state.Root, e.RelPath)
		q.state.rememberRecording(e.RelPath, source)
		key := offlineID(e)
		if q.state.Seen[key] {
			continue
		}
		q.state.Seen[key] = true
		if source == "" {
			continue
		}
		version := offlineVersion(source, e.Size, e.ModTimeMs)
		if q.state.Seen[version] {
			continue
		}
		q.state.Seen[version] = true
		if len(newest) == 10 {
			continue
		}
		job, err := newRecording(q.state.Root, q.state.watchGrant, e, e.ModTimeMs)
		if err == nil && job.SourceID == source {
			newest = append(newest, job)
		}
	}
	slices.Reverse(newest)
	q.state.Jobs = append(q.state.Jobs, newest...)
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

func (q *offlineQueue) relocateQueued(ctx context.Context, job *offlineRecord, input *offlineInput) bool {
	if ctx.Err() != nil || input.SourceID == "" {
		return false
	}

	// Scan only when the queued path failed, without blocking Stop or discovery.
	var moved FileEntry
	for _, e := range scanWatchDirEntries(input.Root) {
		if ctx.Err() != nil {
			return false
		}
		if e.Size != input.Size || e.ModTimeMs != input.ModTimeMs || !offlineCandidate(e) ||
			recordingFileID(input.Root, e.RelPath) != input.SourceID {
			continue
		}
		if moved.RelPath != "" {
			return false
		}
		moved = e
	}
	candidate := *input
	candidate.FileEntry = moved
	if moved.RelPath == "" || ctx.Err() != nil || !candidate.Valid() {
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
	job.Path, job.Name = moved.RelPath, moved.Name
	q.state.Seen[offlineID(moved)] = true
	q.state.rememberRecording(moved.RelPath, input.SourceID)
	*input = q.inputLocked(job)
	return q.saveLocked() == nil
}

const offlineQuiet = time.Second

func (q *offlineQueue) observe(ctx context.Context, snap WatchSnapshot, events <-chan watchNotification, unsub func()) {
	defer q.wg.Done()
	defer unsub()
	safety := time.NewTicker(5 * time.Second)
	defer safety.Stop()
	var tick <-chan time.Time
	pending := q.discover(ctx, snap, nil)
	for {
		if len(pending) > 0 && tick == nil {
			tick = time.After(offlineQuiet)
		}
		select {
		case <-ctx.Done():
			return
		case ev, ok := <-events:
			if !ok {
				return
			}
			if ev.File != nil && !ev.File.Ready && ev.File.Type == "created" {
				continue
			}
			if tick == nil {
				tick = time.After(50 * time.Millisecond)
			}
			continue
		case <-tick:
			tick = nil
		case <-q.scan:
			pending = nil
		case <-safety.C:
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
	root, grant := q.state.Root, q.state.watchGrant
	next := make(map[string]time.Time)
	now := time.Now()
	var candidates []FileEntry
	entries := make(map[string]FileEntry, len(snap.Files))
	for i := len(snap.Files) - 1; i >= 0; i-- {
		e := snap.Files[i]
		entries[e.RelPath] = e
		if q.state.Paused || !e.Ready || e.Size <= 0 {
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
		candidates = append(candidates, e)
	}
	var changed []offlineInput
	for _, r := range q.state.Jobs {
		if r.Status == "unavailable" || r.Status == "queued" || r.Status == "pending" {
			continue
		}
		e, present := entries[r.Path]
		if !present || e.Size != r.Size || e.ModTimeMs != r.ModTimeMs || (r.changedAt != 0 && r.changedAt != e.changedAt) {
			changed = append(changed, q.inputLocked(r))
		}
		r.changedAt = e.changedAt
	}
	q.mu.Unlock()

	for _, in := range changed {
		if ctx.Err() != nil {
			return nil
		}
		if !in.Valid() {
			q.unavailable(in)
		}
	}
	var ready []*offlineRecord
	for _, e := range candidates {
		if ctx.Err() != nil {
			return nil
		}
		job, err := newRecording(root, grant, e, time.Now().UnixMilli())
		if err != nil {
			next[offlineID(e)] = pending[offlineID(e)]
			continue
		}
		ready = append(ready, job)
	}
	if len(ready) == 0 {
		return next
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if ctx.Err() != nil || q.state.Paused {
		return nil
	}
	if !q.currentRoot() {
		q.stopLocked(errOfflineDirectory.Error())
		return nil
	}
	for _, job := range ready {
		key := offlineID(job.entry())
		q.state.Seen[key] = true
		known := q.state.rememberRecording(job.Path, job.SourceID)
		version := offlineVersion(job.SourceID, job.Size, job.ModTimeMs)
		if q.state.Seen[version] {
			continue
		}
		q.state.Seen[version] = true
		job.Status = "queued"
		// The last write must precede its observation and follow startup or resume.
		// Readiness can lag the actual stop by several seconds.
		if job.ModTimeMs > 0 && job.ModTimeMs <= pending[key].UnixMilli() && (!known || q.continueGrowingLocked(job)) {
			if job.ModTimeMs > q.liveFromMs {
				job.stoppedAtMs = job.ModTimeMs
			}
			// A copy may restore the original mtime when its last byte lands.
			// Keep its separate admission proof in memory only.
			job.importAttempt = q.importAttempt
		}
		q.state.Jobs = append(q.state.Jobs, job)
	}
	if q.saveLocked() == nil {
		q.signalLocked()
	}
	return next
}

// Only a growing, unfinished recording seen live may continue a known file.
// A later completed version supersedes any earlier pending version.
func (q *offlineQueue) continueGrowingLocked(job *offlineRecord) bool {
	for i := len(q.state.Jobs) - 1; i >= 0; i-- {
		prev := q.state.Jobs[i]
		if prev.Path != job.Path && prev.SourceID != job.SourceID {
			continue
		}
		if prev.Path != job.Path || prev.SourceID != job.SourceID || prev.Size >= job.Size ||
			prev.CompletedAt <= q.liveFromMs || prev.importAttempt != q.importAttempt {
			return false
		}
		unfinished := prev.Status == "pending" || prev.Status == "unavailable" || prev.Status == "queued" ||
			prev.Status == "failed" && prev.ErrorCode == errInvalidRecording
		if !unfinished || prev.importAttempt == "" && (prev.Status != "pending" || prev.stoppedAtMs == 0) {
			return false
		}
		if prev.cancel != nil {
			prev.cancel()
		}
		q.state.Jobs = slices.Delete(q.state.Jobs, i, i+1)
		return true
	}
	return false
}
