package helper

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	stagePrivate    = "staging"
	stageSaved      = "saved"
	stageMarker     = uploadPrivatePrefix + "staging-v1"
	stageIndexLimit = 4096
)

var (
	stageID             = regexp.MustCompile("^[0-9a-f]{32}$")
	errStageUnavailable = errors.New("原录像不可用")
	errStageMissing     = errors.New("成片不可用，请重新选择")
	errStageBusy        = errors.New("选片正在写入，请稍后再试")
	errStageIncomplete  = errors.New("成片未完整写入")
)

type stageRange struct {
	Start float64 `json:"start"`
	End   float64 `json:"end"`
}

func (r stageRange) valid() bool {
	return r.Start >= 0 && r.End > r.Start && r.End <= 7*86400 && !math.IsNaN(r.End)
}

type stageKey struct {
	RecordingID    string     `json:"recordingId"`
	WatchRevision  uint64     `json:"watchRevision"`
	RequestedRange stageRange `json:"requestedRange"`
	TrackIndex     int        `json:"trackIndex"`
	ExportMode     string     `json:"exportMode"`
}

func (k stageKey) valid() bool {
	return uploadIDPattern.MatchString(k.RecordingID) && k.WatchRevision > 0 && k.RequestedRange.valid() && k.TrackIndex >= 0 &&
		(k.ExportMode == "copy" || k.ExportMode == "transcode")
}

func (k stageKey) matches(other stageKey) bool {
	if k.ExportMode == "auto" {
		k.ExportMode = other.ExportMode
	}
	return k == other
}

type stageMedia struct {
	Size        int64      `json:"size"`
	ActualRange stageRange `json:"actualRange"`
	Width       int        `json:"width"`
	Height      int        `json:"height"`
	FrameRate   float64    `json:"frameRate,omitempty"`
}

func (m stageMedia) valid() bool {
	return m.Size > 0 && m.ActualRange.valid() && m.Width > 0 && m.Width <= 65536 && m.Height > 0 && m.Height <= 65536 &&
		(m.FrameRate == 0 || m.FrameRate >= 1 && m.FrameRate <= 1000)
}

type stageArtifact struct {
	stageKey
	stageMedia
	ID          string `json:"id"`
	Scope       string `json:"scope"`
	Name        string `json:"name"`
	Fingerprint string `json:"fingerprint"`
	Saved       bool   `json:"saved"`
}

type stageEntry struct {
	stageArtifact
	Root     string
	Identity string
	Modified int64
	refs     int
	lastUse  time.Time
	rooms    map[roomAddress]bool
	expired  bool
}

type stagingArea struct {
	server      *Server
	dir         string
	info        os.FileInfo
	valid       func(string, uint64) bool
	taskInfo    func(string, uint64) (completedAtMs, durationMs, discoveredAtMs int64)
	boundTarget func(roomAddress, uint64) (ingestTarget, bool)
	ctx         context.Context
	stop        context.CancelFunc
	wg          sync.WaitGroup

	mu      sync.Mutex
	entries map[string]*stageEntry
	writes  map[string]*stageWrite
	used    int64

	deliveries deliveryQueue
}

func newStagingArea(s *Server, config string, valid func(string, uint64) bool) *stagingArea {
	if config == "" || s.uploads == nil {
		return nil
	}
	dir, err := filepath.Abs(config + ".staging")
	if err != nil {
		return nil
	}
	if err = os.Mkdir(dir, 0700); err == nil {
		f, e := os.OpenFile(filepath.Join(dir, stageMarker), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if e != nil || f.Close() != nil {
			return nil
		}
	} else if !errors.Is(err, os.ErrExist) {
		return nil
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || !privateUploadMode(info) {
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	a := &stagingArea{server: s, dir: dir, info: info, valid: valid, ctx: ctx, stop: cancel,
		entries: make(map[string]*stageEntry), writes: make(map[string]*stageWrite)}
	if !a.available() || !a.load() {
		cancel()
		return nil
	}
	a.sweep(time.Now(), false)
	a.wg.Add(1)
	go func() {
		defer a.wg.Done()
		t := time.NewTicker(15 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-t.C:
				a.sweep(now, false)
			}
		}
	}()
	return a
}

func (a *stagingArea) available() bool {
	info, err := os.Lstat(a.dir)
	if err != nil || !os.SameFile(info, a.info) || !privateUploadMode(info) {
		return false
	}
	marker, err := os.Lstat(filepath.Join(a.dir, stageMarker))
	return err == nil && marker.Mode().IsRegular() && privateUploadMode(marker)
}

func (a *stagingArea) close() {
	a.mu.Lock()
	a.stop()
	writes := make([]*stageWrite, 0, len(a.writes))
	for _, w := range a.writes {
		writes = append(writes, w)
	}
	a.mu.Unlock()
	for _, w := range writes {
		w.abort()
	}
	a.wg.Wait()
}

func (a *stagingArea) current(key stageKey) bool {
	return a.ctx.Err() == nil && a.valid != nil && a.valid(key.RecordingID, key.WatchRevision)
}

func (a *stagingArea) path(id, ext string) string {
	return filepath.Join(a.dir, uploadPrivatePrefix+id+ext)
}

func (a *stagingArea) persist(id, ext string, v any) error {
	if !a.available() {
		return errInvalidDir
	}
	file, err := os.CreateTemp(a.dir, uploadPrivatePrefix+"*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	err = json.NewEncoder(file).Encode(v)
	if err == nil {
		err = file.Sync()
	}
	if e := file.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	return atomicReplace(file.Name(), a.path(id, ext))
}

func (a *stagingArea) load() bool {
	files, err := os.ReadDir(a.dir)
	if err != nil {
		return false
	}
	for _, file := range files {
		name := file.Name()
		if !strings.HasPrefix(name, uploadPrivatePrefix) {
			continue
		}
		ext := filepath.Ext(name)
		id := strings.TrimSuffix(strings.TrimPrefix(name, uploadPrivatePrefix), ext)
		if ext == ".tmp" && file.Type().IsRegular() {
			_ = os.Remove(filepath.Join(a.dir, name))
			continue
		}
		if !stageID.MatchString(id) {
			continue
		}
		info, e := file.Info()
		if e != nil || !info.Mode().IsRegular() || !privateUploadMode(info) {
			continue
		}
		if ext == ".part" {
			_ = os.Remove(a.path(id, ext))
			continue
		}
		if (ext != ".json" && ext != ".sent") || info.Size() > maxQueueRecord {
			continue
		}
		data, e := os.ReadFile(a.path(id, ext))
		if e != nil {
			continue
		}
		if ext == ".sent" {
			var d deliveryView
			if json.Unmarshal(data, &d) == nil && d.ID == id && d.State == uploadComplete && d.stageKey.valid() &&
				d.roomAddress.valid(a.server.cfg.ExtraOrigins) && uploadIDPattern.MatchString(d.ClipID) && uploadFingerprintPattern.MatchString(d.Fingerprint) {
				a.deliveries.jobs = append(a.deliveries.jobs, &deliveryJob{deliveryView: d})
			}
			continue
		}
		var entry stageEntry
		if json.Unmarshal(data, &entry) != nil || entry.ID != id || !entry.stageKey.valid() || !entry.stageMedia.valid() ||
			!uploadFingerprintPattern.MatchString(entry.Fingerprint) || ValidateFileName(entry.Name) != nil || !isRoomVideo(entry.Name) ||
			!((entry.Saved && entry.Scope == stageSaved && filepath.IsAbs(entry.Root)) || (!entry.Saved && entry.Scope == stagePrivate && entry.Root == a.dir && entry.Size <= maxUploadSize)) {
			continue
		}
		if !entry.Saved {
			if _, err := os.Lstat(a.path(entry.ID, ".mp4")); errors.Is(err, os.ErrNotExist) {
				_ = os.Remove(a.path(entry.ID, ".json"))
				continue
			}
		}
		entry.lastUse = info.ModTime()
		a.entries[id] = &entry
		if !entry.Saved {
			a.used += entry.Size
		}
	}
	// Restore the private artifact's room association from non-secret facts.
	// The credentials to send anything never survive a restart.
	for _, j := range a.deliveries.jobs {
		if e := a.entries[j.ArtifactID]; e != nil && !e.Saved && e.stageKey == j.stageKey && e.Fingerprint == j.Fingerprint {
			if e.rooms == nil {
				e.rooms = make(map[roomAddress]bool)
			}
			e.rooms[j.roomAddress] = true
		}
	}
	slices.SortFunc(a.deliveries.jobs, func(l, r *deliveryJob) int { return l.created().Compare(r.created()) })
	return true
}

func (a *stagingArea) file(e *stageEntry) (*os.File, error) {
	name := uploadPrivatePrefix + e.ID + ".mp4"
	if e.Saved {
		root, err := a.server.scopes.Get(ScopeExport)
		if err != nil || root != e.Root {
			return nil, errStageMissing
		}
		name = e.Name
	} else if !a.available() {
		return nil, errStageMissing
	}
	stat, err := os.Lstat(filepath.Join(e.Root, name))
	if err != nil || !stat.Mode().IsRegular() || stat.Size() != e.Size || stat.ModTime().UnixNano() != e.Modified {
		return nil, errStageMissing
	}
	f, err := os.OpenInRoot(e.Root, name)
	if err != nil {
		return nil, errStageMissing
	}
	info, err := f.Stat()
	if err != nil || !os.SameFile(stat, info) || info.Size() != e.Size || info.ModTime().UnixNano() != e.Modified || uploadFileID(f, info) != e.Identity {
		f.Close()
		return nil, errStageMissing
	}
	return f, nil
}

func (a *stagingArea) release(e *stageEntry) {
	a.mu.Lock()
	defer a.mu.Unlock()
	e.refs--
	if e.refs == 0 {
		if e.expired && !e.Saved {
			a.removeLocked(e)
			return
		}
		a.touchLocked(e)
	}
}

func (a *stagingArea) touchLocked(e *stageEntry) {
	e.lastUse = time.Now()
	if !e.Saved && a.available() {
		path := a.path(e.ID, ".json")
		if info, err := os.Lstat(path); err == nil && info.Mode().IsRegular() && privateUploadMode(info) {
			_ = os.Chtimes(path, e.lastUse, e.lastUse)
		}
	}
}

func (a *stagingArea) acquire(id string) (*stageEntry, error) {
	a.mu.Lock()
	e := a.entries[id]
	if e == nil || e.expired && !e.Saved || (!e.Saved && e.refs == 0 && time.Since(e.lastUse) >= roomDisconnectGrace && !e.busy(a.busyRoomsLocked())) {
		a.mu.Unlock()
		return nil, errStageMissing
	}
	e.refs++
	a.mu.Unlock()
	if !a.current(e.stageKey) {
		a.release(e)
		return nil, errStageUnavailable
	}
	f, err := a.file(e)
	if err != nil {
		a.release(e)
		return nil, err
	}
	f.Close()
	return e, nil
}

func (a *stagingArea) lookup(key stageKey) (*stageArtifact, error) {
	if !a.current(key) {
		return nil, errStageUnavailable
	}
	a.mu.Lock()
	var candidates []*stageEntry
	for _, e := range a.entries {
		if key.matches(e.stageKey) {
			candidates = append(candidates, e)
		}
	}
	a.mu.Unlock()
	slices.SortStableFunc(candidates, func(l, r *stageEntry) int {
		if l.Saved != r.Saved {
			if l.Saved {
				return -1
			}
			return 1
		}
		if l.ExportMode != r.ExportMode {
			if l.ExportMode == "copy" {
				return -1
			}
			return 1
		}
		return strings.Compare(l.ID, r.ID)
	})
	for _, item := range candidates {
		e, err := a.acquire(item.ID)
		if errors.Is(err, errStageUnavailable) {
			return nil, err
		}
		if err != nil {
			continue
		}
		_, err = a.verify(a.ctx, e)
		a.release(e)
		if err == nil {
			return &e.stageArtifact, nil
		}
		if errors.Is(err, errStageUnavailable) {
			return nil, err
		}
	}
	return nil, nil
}

func (a *stagingArea) verify(ctx context.Context, e *stageEntry) ([]string, error) {
	f, err := a.file(e)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	digest, hashes, err := a.server.uploads.fileFingerprint(ctx, f, e.Size)
	if err != nil || digest != e.Fingerprint {
		return nil, errStageMissing
	}
	if !a.current(e.stageKey) {
		return nil, errStageUnavailable
	}
	return hashes, nil
}

// Take one snapshot for the entire sweep, including receive-side Range
// readers, in-progress cache writes, open viewing tabs and the upload queue.
func (a *stagingArea) busyRoomsLocked() map[string]bool {
	rc := a.server.cache
	rc.mu.Lock()
	busy := rc.busyRoomsLocked()
	rc.mu.Unlock()
	for _, j := range a.deliveries.jobs {
		if !j.State.terminal() {
			busy[j.RoomID] = true
		}
	}
	return busy
}

func (e *stageEntry) busy(rooms map[string]bool) bool {
	for id := range e.rooms {
		if rooms[id.RoomID] {
			return true
		}
	}
	return false
}

func (a *stagingArea) sweep(now time.Time, force bool) int {
	var result cacheCleanup
	a.sweepInto(now, force, &result)
	return result.removed
}

func (a *stagingArea) sweepInto(now time.Time, force bool, result *cacheCleanup) {
	a.mu.Lock()
	var stale []*stageWrite
	for _, w := range a.writes {
		if force {
			// Manual cleanup leaves in-progress writes to their owner.
			result.protected += w.reserved
		} else if now.Sub(w.lastUse) >= roomDisconnectGrace {
			stale = append(stale, w)
		}
	}
	a.trimJobsLocked(now)
	busy := a.busyRoomsLocked()
	for _, e := range a.entries {
		if e.Saved || (!force && now.Sub(e.lastUse) < roomDisconnectGrace) {
			continue
		}
		if e.refs > 0 || e.busy(busy) {
			result.protected += e.Size
			continue
		}
		if a.removeLocked(e) {
			result.removed++
			result.bytes += e.Size
		} else if a.entries[e.ID] != nil {
			result.failed = true
		}
	}
	a.mu.Unlock()
	for _, w := range stale {
		w.abortIdle(now)
	}
}

func (a *stagingArea) removeLocked(e *stageEntry) bool {
	if e.Saved || e.refs != 0 || !a.available() {
		return false
	}
	deleted := false
	if f, err := a.file(e); err == nil {
		f.Close()
		if err := os.Remove(a.path(e.ID, ".mp4")); err != nil && !errors.Is(err, os.ErrNotExist) {
			return false
		}
		deleted = true
	} else if _, statErr := os.Lstat(a.path(e.ID, ".mp4")); !errors.Is(statErr, os.ErrNotExist) {
		// An unreadable or replaced file is not proof that bytes were freed.
		return false
	}
	_ = os.Remove(a.path(e.ID, ".json"))
	delete(a.entries, e.ID)
	a.used -= e.Size
	return deleted
}

func (a *stagingArea) disconnected(id string, detach func()) {
	a.mu.Lock()
	defer a.mu.Unlock()
	// Match sweep's staging -> cache lock order. A sweep must not see the
	// last viewer leave until the disconnect grace period has been renewed.
	detach()
	busy := a.busyRoomsLocked()
	for _, e := range a.entries {
		if e.Saved || e.refs != 0 || e.busy(busy) {
			continue
		}
		for room := range e.rooms {
			if room.RoomID == id {
				a.touchLocked(e)
				break
			}
		}
	}
}

func (s *Server) ClearIdleCache() int {
	return s.clearIdleCache().removed
}

func (s *Server) clearIdleCache() cacheCleanup {
	result := s.cache.clearIdle()
	if s.staging != nil {
		s.staging.sweepInto(time.Now(), true, &result)
	}
	return result
}

type stageReader struct {
	io.ReadSeeker
	remaining int
	check     func() bool
}

func (r *stageReader) Read(buf []byte) (int, error) {
	if r.remaining <= 0 {
		if !r.check() {
			return 0, errStageUnavailable
		}
		r.remaining = uploadChunkSize
	}
	n, err := r.ReadSeeker.Read(buf)
	r.remaining -= n
	return n, err
}

func (a *stagingArea) serve(w http.ResponseWriter, r *http.Request, e *stageEntry) {
	f, err := a.file(e)
	if err != nil {
		stageError(w, err)
		return
	}
	defer f.Close()
	reader := &stageReader{ReadSeeker: f, check: func() bool { return r.Context().Err() == nil && a.current(e.stageKey) }}
	w.Header().Set("Content-Type", cacheContentType(e.Name))
	http.ServeContent(w, r, e.Name, time.Unix(0, e.Modified), reader)
}
