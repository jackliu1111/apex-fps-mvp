package helper

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	RoomCacheSubdirName       = "ApexRoomCache"
	RoomCacheMarkerName       = ".apex-room-cache-v1"
	maxCachedClipSize   int64 = 2 * 1024 * 1024 * 1024 // 2 GiB
	maxCachedChunks           = 16384
)

type cacheMeta struct {
	RoomID       string `json:"roomId"`
	ClipID       string `json:"clipId"`
	Name         string `json:"name"`
	Size         int64  `json:"size"`
	ChunkSize    int64  `json:"chunkSize"`
	Chunks       int    `json:"chunks"`
	Complete     bool   `json:"complete"`
	CachedAtMs   int64  `json:"cachedAtMs"`
	LastAccessMs int64  `json:"lastAccessMs"`
	Disconnected bool   `json:"disconnected,omitempty"`
}

type cacheEntry struct {
	key             string
	roomID          string
	clipID          string
	name            string
	size            int64
	chunkSize       int64
	chunks          int
	ready           []bool
	complete        bool
	cachedAt        time.Time
	lastAccess      time.Time
	persistedAccess time.Time
	disconnected    bool
	mediaPath       string
	partPath        string
	bitmapPath      string
	metaPath        string
	inFlightReads   int
	activeWrites    int
	markedForDelete bool
}

// CacheOpenResult describes the opened or resumed state of a cached clip.
type CacheOpenResult struct {
	OK         bool   `json:"ok"`
	RoomID     string `json:"roomId"`
	ClipID     string `json:"clipId"`
	Name       string `json:"name"`
	Size       int64  `json:"size"`
	Complete   bool   `json:"complete"`
	Allocated  bool   `json:"allocated"`
	Ready      []bool `json:"ready"`
	CachedAtMs int64  `json:"cachedAtMs"`
}

// CacheChunkResult describes the outcome of writing a single clip chunk.
type CacheChunkResult struct {
	OK         bool `json:"ok"`
	Index      int  `json:"index"`
	Complete   bool `json:"complete"`
	ReadyCount int  `json:"readyCount"`
	Chunks     int  `json:"chunks"`
}

// CacheStats reports sanitized room-cache status without exposing raw paths.
type CacheStats struct {
	OK             bool   `json:"ok"`
	Configured     bool   `json:"configured"`
	DirName        string `json:"dirName,omitempty"`
	MaxBytes       int64  `json:"maxBytes"`
	UsedBytes      int64  `json:"usedBytes"`
	ClipCount      int    `json:"clipCount"`
	ActiveClips    int    `json:"activeClips"`
	Drive          string `json:"drive,omitempty"`
	InFlightReads  int    `json:"inFlightReads"`
	PendingDeletes int    `json:"pendingDeletes"`
}

// CacheReadMeta holds metadata for serving a cached media file over HTTP Range.
type CacheReadMeta struct {
	Name    string
	Size    int64
	ModTime time.Time
}

// RoomCache manages user-selected disk caching for review-room clips with
// reference-counted reads, LRU/room eviction, deferred deletion for Windows
// file locks (WinError 32), and startup orphan cleanup.
type RoomCache struct {
	mu             sync.Mutex
	root           string
	dirName        string
	maxBytes       int64
	entries        map[string]*cacheEntry
	viewers        map[string]map[string]int
	retired        map[*cacheEntry]struct{}
	pendingDeletes map[string]struct{}
	removeFn       func(string) error
	replaceFn      func(src, dst string) error
	stopCh         chan struct{}
	doneCh         chan struct{}
	closed         bool
}

func newRoomCache(maxBytes int64, removeFn func(string) error, replaceFn func(src, dst string) error) *RoomCache {
	if maxBytes < MinRoomCacheMaxBytes {
		maxBytes = DefaultRoomCacheMaxBytes
	}
	if removeFn == nil {
		removeFn = os.Remove
	}
	if replaceFn == nil {
		replaceFn = atomicReplace
	}
	rc := &RoomCache{
		maxBytes:       maxBytes,
		entries:        make(map[string]*cacheEntry),
		viewers:        make(map[string]map[string]int),
		retired:        make(map[*cacheEntry]struct{}),
		pendingDeletes: make(map[string]struct{}),
		removeFn:       removeFn,
		replaceFn:      replaceFn,
		stopCh:         make(chan struct{}),
		doneCh:         make(chan struct{}),
	}
	go rc.sweepLoop()
	return rc
}

func validateCacheID(id string) bool {
	if len(id) == 0 || len(id) > 96 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' {
			continue
		}
		return false
	}
	return true
}

func sanitizeCacheClipName(name string) string {
	clean := strings.TrimSpace(filepath.Base(strings.ReplaceAll(name, "\\", "/")))
	if clean == "" || clean == "." || clean == ".." {
		return "clip.mp4"
	}
	return clean
}

func cacheKey(roomID, clipID string) string {
	return roomID + "/" + clipID
}

func cachePrefix(roomID, clipID string) string {
	return roomID + "__" + clipID
}

func (rc *RoomCache) sweepLoop() {
	defer close(rc.doneCh)
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	expiry := time.NewTicker(15 * time.Second)
	defer expiry.Stop()
	for {
		select {
		case <-rc.stopCh:
			return
		case <-ticker.C:
			rc.FlushPendingDeletes()
		case now := <-expiry.C:
			rc.expire(now)
		}
	}
}

// Close stops background retries, removes unfinished in-progress cache files,
// and performs a final sweep of pending deletions.
func (rc *RoomCache) Close() {
	rc.mu.Lock()
	if rc.closed {
		rc.mu.Unlock()
		return
	}
	rc.closed = true
	close(rc.stopCh)
	for room, tabs := range rc.viewers {
		clear(tabs)
		rc.setDisconnectedLocked(room, true)
	}
	clear(rc.viewers)

	var toRemove []string
	for key, e := range rc.entries {
		if e.complete && e.lastAccess.After(e.persistedAccess) {
			_ = rc.writeMetaFile(e)
		}
		if !e.complete && e.inFlightReads == 0 && e.activeWrites == 0 {
			toRemove = append(toRemove, e.partPath, e.bitmapPath, e.metaPath)
			delete(rc.entries, key)
		}
	}
	rc.mu.Unlock()

	<-rc.doneCh
	for _, p := range toRemove {
		_ = rc.removeFn(p)
	}
	rc.FlushPendingDeletes()
}

// SetRoot configures the backing directory for the room cache, initializes the
// managed ApexRoomCache subdirectory, sweeps any leftover orphans from previous
// crashes, and loads valid completed cache entries.
func (rc *RoomCache) SetRoot(dir string) error {
	canonical, err := ResolveDirectory(dir)
	if err != nil {
		return err
	}
	sub := filepath.Join(canonical, RoomCacheSubdirName)
	if err := os.MkdirAll(sub, 0o755); err != nil {
		return err
	}
	// A user may already have a directory with this name. Never adopt a
	// populated, unmarked folder or follow a link for cache cleanup.
	if info, err := os.Lstat(sub); err != nil || !info.IsDir() {
		return errInvalidDir
	}
	const marker = "apex-room-cache-v1\n"
	markerPath := filepath.Join(sub, RoomCacheMarkerName)
	if info, err := os.Lstat(markerPath); errors.Is(err, os.ErrNotExist) {
		if files, err := os.ReadDir(sub); err != nil || len(files) != 0 {
			return errInvalidDir
		}
		if err := os.WriteFile(markerPath, []byte(marker), 0o600); err != nil {
			return err
		}
	} else if err != nil || !info.Mode().IsRegular() || info.Size() != int64(len(marker)) {
		return errInvalidDir
	} else if raw, err := os.ReadFile(markerPath); err != nil || string(raw) != marker {
		return errInvalidDir
	}

	// Scan and recover valid completed entries while sweeping crash orphans.
	recovered, orphans, err := scanCacheSubdir(sub)
	if err != nil {
		return err
	}

	rc.mu.Lock()
	if rc.root == sub {
		rc.dirName = filepath.Base(canonical)
		rc.mu.Unlock()
		return nil
	}
	// Retire any in-memory entries from an older root without interrupting active readers.
	for _, old := range rc.entries {
		if old.inFlightReads > 0 || old.activeWrites > 0 {
			rc.retired[old] = struct{}{}
		}
	}
	rc.root = sub
	rc.dirName = filepath.Base(canonical)
	rc.entries = recovered
	rc.clearIdleLocked(time.Now(), false)
	for _, p := range orphans {
		rc.queueDeleteLocked(p)
	}
	rc.evictForBudgetLocked("", "", 0)
	rc.mu.Unlock()

	rc.FlushPendingDeletes()
	return nil
}

func scanCacheSubdir(sub string) (map[string]*cacheEntry, []string, error) {
	dirEntries, err := os.ReadDir(sub)
	if err != nil {
		return nil, nil, err
	}
	recovered := make(map[string]*cacheEntry)
	keepFiles := map[string]struct{}{
		RoomCacheMarkerName: {},
	}
	now := time.Now()

	// Pass 1: validate completed .meta.json + .media pairs.
	for _, de := range dirEntries {
		name := de.Name()
		if de.IsDir() || de.Type()&os.ModeSymlink != 0 {
			continue
		}
		if !strings.HasSuffix(name, ".meta.json") {
			continue
		}
		metaPath := filepath.Join(sub, name)
		raw, err := os.ReadFile(metaPath)
		if err != nil {
			continue
		}
		var m cacheMeta
		if err := json.Unmarshal(raw, &m); err != nil {
			continue
		}
		if !m.Complete || !validateCacheID(m.RoomID) || !validateCacheID(m.ClipID) {
			continue
		}
		if m.Size <= 0 || m.Size > maxCachedClipSize || m.ChunkSize <= 0 || m.Chunks <= 0 || m.Chunks > maxCachedChunks {
			continue
		}
		expectedPrefix := cachePrefix(m.RoomID, m.ClipID)
		if name != expectedPrefix+".meta.json" {
			continue
		}
		mediaName := expectedPrefix + ".media"
		mediaPath := filepath.Join(sub, mediaName)
		info, err := os.Lstat(mediaPath)
		if err != nil || !info.Mode().IsRegular() || info.Size() != m.Size {
			continue
		}
		ready := make([]bool, m.Chunks)
		for i := range ready {
			ready[i] = true
		}
		cachedAt := info.ModTime()
		if m.CachedAtMs > 0 {
			cachedAt = time.UnixMilli(m.CachedAtMs)
		}
		lastAccess := cachedAt
		if m.LastAccessMs > 0 {
			lastAccess = time.UnixMilli(m.LastAccessMs)
		}
		if lastAccess.After(now) {
			lastAccess = now
		}
		key := cacheKey(m.RoomID, m.ClipID)
		recovered[key] = &cacheEntry{
			key:             key,
			roomID:          m.RoomID,
			clipID:          m.ClipID,
			name:            sanitizeCacheClipName(m.Name),
			size:            m.Size,
			chunkSize:       m.ChunkSize,
			chunks:          m.Chunks,
			ready:           ready,
			complete:        true,
			cachedAt:        cachedAt,
			lastAccess:      lastAccess,
			persistedAccess: lastAccess,
			disconnected:    m.Disconnected,
			mediaPath:       mediaPath,
			partPath:        filepath.Join(sub, expectedPrefix+".part"),
			bitmapPath:      filepath.Join(sub, expectedPrefix+".bitmap"),
			metaPath:        metaPath,
		}
		keepFiles[name] = struct{}{}
		keepFiles[mediaName] = struct{}{}
	}

	// Pass 2: collect all leftover .part / .bitmap / .tmp / orphan .media / orphan .meta.json files.
	var orphans []string
	for _, de := range dirEntries {
		name := de.Name()
		if de.IsDir() || de.Type()&os.ModeSymlink != 0 {
			continue
		}
		if _, ok := keepFiles[name]; ok {
			continue
		}
		if strings.HasSuffix(name, ".part") ||
			strings.HasSuffix(name, ".bitmap") ||
			strings.HasSuffix(name, ".media") ||
			strings.HasSuffix(name, ".meta.json") ||
			strings.HasSuffix(name, ".tmp") ||
			strings.HasSuffix(name, ".del") {
			orphans = append(orphans, filepath.Join(sub, name))
		}
	}
	return recovered, orphans, nil
}

// SetMaxBytes updates the cache capacity limit and immediately evicts LRU entries if needed.
func (rc *RoomCache) SetMaxBytes(limit int64) CacheStats {
	rc.mu.Lock()
	if limit >= MinRoomCacheMaxBytes && limit <= MaxRoomCacheMaxBytes {
		rc.maxBytes = limit
	}
	rc.evictForBudgetLocked("", "", 0)
	stats := rc.statsLocked()
	rc.mu.Unlock()
	rc.FlushPendingDeletes()
	return stats
}

// Stats returns sanitized cache usage and reference-count diagnostics.
func (rc *RoomCache) Stats() CacheStats {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	return rc.statsLocked()
}

func (rc *RoomCache) statsLocked() CacheStats {
	var used int64
	inFlight := 0
	busy := rc.busyRoomsLocked()
	active := 0
	for _, e := range rc.entries {
		if busy[e.roomID] {
			active++
		}
		used += e.size
		inFlight += e.inFlightReads
	}
	for e := range rc.retired {
		inFlight += e.inFlightReads
	}
	return CacheStats{
		OK:             true,
		Configured:     rc.root != "",
		DirName:        rc.dirName,
		MaxBytes:       rc.maxBytes,
		UsedBytes:      used,
		ClipCount:      len(rc.entries),
		ActiveClips:    active,
		Drive:          cacheDrive(rc.root),
		InFlightReads:  inFlight,
		PendingDeletes: len(rc.pendingDeletes),
	}
}

func (rc *RoomCache) queueDeleteLocked(path string) {
	if path == "" {
		return
	}
	rc.pendingDeletes[path] = struct{}{}
}

func (rc *RoomCache) scheduleEntryFilesDeleteLocked(e *cacheEntry) {
	// A retired reader can release its handle after a rejoin has already
	// recreated the same clip at the same path.
	if current := rc.entries[e.key]; current != nil && current != e && current.mediaPath == e.mediaPath {
		return
	}
	rc.queueDeleteLocked(e.mediaPath)
	rc.queueDeleteLocked(e.partPath)
	rc.queueDeleteLocked(e.bitmapPath)
	rc.queueDeleteLocked(e.metaPath)
}

// FlushPendingDeletes attempts to remove all queued files immediately.
// Any file still locked (e.g. WinError 32 on Windows) remains queued for retry.
func (rc *RoomCache) FlushPendingDeletes() int {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	// Open cancels pending paths under the same lock. Do not unlink a file
	// from a stale snapshot after it has been reopened by a new download.
	for path := range rc.pendingDeletes {
		if err := rc.removeFn(path); err == nil || errors.Is(err, os.ErrNotExist) {
			delete(rc.pendingDeletes, path)
		}
	}
	return len(rc.pendingDeletes)
}

func (rc *RoomCache) evictForBudgetLocked(targetKey, targetRoomID string, incomingBytes int64) bool {
	if rc.maxBytes <= 0 {
		return true
	}
	var used int64
	candidates := make([]*cacheEntry, 0, len(rc.entries))
	for k, e := range rc.entries {
		if k == targetKey {
			continue
		}
		used += e.size
		candidates = append(candidates, e)
	}
	if used+incomingBytes <= rc.maxBytes {
		return true
	}
	// Prefer evicting other rooms first, then oldest LRU.
	sort.Slice(candidates, func(i, j int) bool {
		iOther := targetRoomID != "" && candidates[i].roomID != targetRoomID
		jOther := targetRoomID != "" && candidates[j].roomID != targetRoomID
		if iOther != jOther {
			return iOther
		}
		return candidates[i].lastAccess.Before(candidates[j].lastAccess)
	})
	for _, c := range candidates {
		if used+incomingBytes <= rc.maxBytes {
			break
		}
		// Never interrupt an active write; active reads are safely retired and
		// deleted once their inFlightReads drops to 0.
		if c.activeWrites > 0 {
			continue
		}
		delete(rc.entries, c.key)
		c.markedForDelete = true
		used -= c.size
		if c.inFlightReads == 0 {
			rc.scheduleEntryFilesDeleteLocked(c)
		} else {
			rc.retired[c] = struct{}{}
		}
	}
	return used+incomingBytes <= rc.maxBytes
}

func (rc *RoomCache) writeMetaFile(e *cacheEntry) error {
	meta := cacheMeta{
		RoomID:       e.roomID,
		ClipID:       e.clipID,
		Name:         e.name,
		Size:         e.size,
		ChunkSize:    e.chunkSize,
		Chunks:       e.chunks,
		Complete:     e.complete,
		CachedAtMs:   e.cachedAt.UnixMilli(),
		LastAccessMs: e.lastAccess.UnixMilli(),
		Disconnected: e.disconnected,
	}
	raw, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	tmpPath := e.metaPath + ".tmp"
	if err := os.WriteFile(tmpPath, raw, 0o600); err != nil {
		return err
	}
	if err := rc.replaceFn(tmpPath, e.metaPath); err != nil {
		_ = rc.removeFn(tmpPath)
		return err
	}
	e.persistedAccess = e.lastAccess
	return nil
}

// Open initializes or resumes a cached clip entry in the user's room-cache directory.
func (rc *RoomCache) Open(roomID, clipID, name string, size, chunkSize int64, chunks int) (CacheOpenResult, error) {
	if !validateCacheID(roomID) || !validateCacheID(clipID) {
		return CacheOpenResult{}, errInvalidCacheID
	}
	if size <= 0 || size > maxCachedClipSize || chunkSize <= 0 || chunks <= 0 || chunks > maxCachedChunks {
		return CacheOpenResult{}, errInvalidChunk
	}
	expectedChunks := int((size + chunkSize - 1) / chunkSize)
	if chunks != expectedChunks {
		return CacheOpenResult{}, errInvalidChunk
	}
	cleanName := sanitizeCacheClipName(name)
	key := cacheKey(roomID, clipID)

	rc.mu.Lock()
	if rc.root == "" {
		rc.mu.Unlock()
		return CacheOpenResult{}, errScopeUnset
	}
	// A fast rejoin can arrive before the old player's final Range read
	// releases its handle. Reuse the same immutable clip in that case. A
	// second writer to that path would either race or fail on Windows.
	for old := range rc.retired {
		if old.key != key || !old.markedForDelete || filepath.Dir(old.mediaPath) != rc.root {
			continue
		}
		if !old.complete || old.activeWrites != 0 || old.size != size || old.chunkSize != chunkSize || old.chunks != chunks {
			rc.mu.Unlock()
			return CacheOpenResult{}, errLocked
		}
		if size > rc.maxBytes || !rc.evictForBudgetLocked(key, roomID, size) {
			rc.mu.Unlock()
			return CacheOpenResult{}, errCacheQuota
		}
		delete(rc.retired, old)
		old.markedForDelete = false
		old.disconnected = false
		rc.entries[key] = old
		break
	}
	if existing, ok := rc.entries[key]; ok && !existing.markedForDelete {
		if existing.size == size && existing.chunkSize == chunkSize && existing.chunks == chunks {
			existing.lastAccess = time.Now()
			readyCopy := append([]bool(nil), existing.ready...)
			res := CacheOpenResult{
				OK:         true,
				RoomID:     existing.roomID,
				ClipID:     existing.clipID,
				Name:       existing.name,
				Size:       existing.size,
				Complete:   existing.complete,
				Allocated:  true,
				Ready:      readyCopy,
				CachedAtMs: existing.cachedAt.UnixMilli(),
			}
			rc.mu.Unlock()
			return res, nil
		}
		if existing.inFlightReads != 0 || existing.activeWrites != 0 {
			rc.mu.Unlock()
			return CacheOpenResult{}, errLocked
		}
		delete(rc.entries, key)
		existing.markedForDelete = true
		rc.scheduleEntryFilesDeleteLocked(existing)
	}

	if size > rc.maxBytes || !rc.evictForBudgetLocked(key, roomID, size) {
		rc.mu.Unlock()
		rc.FlushPendingDeletes()
		return CacheOpenResult{}, errCacheQuota
	}

	prefix := cachePrefix(roomID, clipID)
	now := time.Now()
	entry := &cacheEntry{
		key:        key,
		roomID:     roomID,
		clipID:     clipID,
		name:       cleanName,
		size:       size,
		chunkSize:  chunkSize,
		chunks:     chunks,
		ready:      make([]bool, chunks),
		complete:   false,
		cachedAt:   now,
		lastAccess: now,
		mediaPath:  filepath.Join(rc.root, prefix+".media"),
		partPath:   filepath.Join(rc.root, prefix+".part"),
		bitmapPath: filepath.Join(rc.root, prefix+".bitmap"),
		metaPath:   filepath.Join(rc.root, prefix+".meta.json"),
	}
	// Clear any pending delete records for paths we are recreating.
	delete(rc.pendingDeletes, entry.mediaPath)
	delete(rc.pendingDeletes, entry.partPath)
	delete(rc.pendingDeletes, entry.bitmapPath)
	delete(rc.pendingDeletes, entry.metaPath)

	// Reserve entry in map before dropping lock so concurrent opens coalesce.
	entry.activeWrites++
	rc.entries[key] = entry
	rc.mu.Unlock()

	rc.FlushPendingDeletes()

	// Initialize part and bitmap files on disk.
	initErr := func() error {
		pf, err := os.OpenFile(entry.partPath, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o600)
		if err != nil {
			return err
		}
		if err := pf.Truncate(size); err != nil {
			_ = pf.Close()
			return err
		}
		if err := pf.Close(); err != nil {
			return err
		}
		bf, err := os.OpenFile(entry.bitmapPath, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o600)
		if err != nil {
			return err
		}
		if err := bf.Truncate(int64(chunks)); err != nil {
			_ = bf.Close()
			return err
		}
		if err := bf.Close(); err != nil {
			return err
		}
		return nil
	}()

	rc.mu.Lock()
	entry.activeWrites--
	if entry.markedForDelete {
		delete(rc.retired, entry)
		initErr = os.ErrNotExist
	} else if initErr == nil {
		initErr = rc.writeMetaFile(entry)
	}
	if initErr != nil {
		if rc.entries[key] == entry {
			delete(rc.entries, key)
		}
		entry.markedForDelete = true
		rc.scheduleEntryFilesDeleteLocked(entry)
		rc.mu.Unlock()
		rc.FlushPendingDeletes()
		return CacheOpenResult{}, initErr
	}
	readyCopy := append([]bool(nil), entry.ready...)
	res := CacheOpenResult{
		OK:         true,
		RoomID:     entry.roomID,
		ClipID:     entry.clipID,
		Name:       entry.name,
		Size:       entry.size,
		Complete:   false,
		Allocated:  true,
		Ready:      readyCopy,
		CachedAtMs: entry.cachedAt.UnixMilli(),
	}
	rc.mu.Unlock()
	return res, nil
}

// WriteChunk streams a single clip chunk into the entry's .part file at its exact
// byte offset and marks the bitmap. Once all chunks are committed and no writes are
// in flight, it atomically promotes .part to .media.
func (rc *RoomCache) WriteChunk(roomID, clipID string, index int, r io.Reader) (CacheChunkResult, error) {
	if !validateCacheID(roomID) || !validateCacheID(clipID) {
		return CacheChunkResult{}, errInvalidCacheID
	}
	key := cacheKey(roomID, clipID)

	rc.mu.Lock()
	entry, ok := rc.entries[key]
	if !ok || entry.markedForDelete {
		rc.mu.Unlock()
		return CacheChunkResult{}, os.ErrNotExist
	}
	if index < 0 || index >= entry.chunks {
		rc.mu.Unlock()
		return CacheChunkResult{}, errInvalidChunk
	}
	if entry.complete {
		res := CacheChunkResult{
			OK:         true,
			Index:      index,
			Complete:   true,
			ReadyCount: entry.chunks,
			Chunks:     entry.chunks,
		}
		rc.mu.Unlock()
		return res, nil
	}
	start := int64(index) * entry.chunkSize
	end := start + entry.chunkSize
	if end > entry.size {
		end = entry.size
	}
	expectedLen := end - start
	partPath := entry.partPath
	bitmapPath := entry.bitmapPath
	entry.activeWrites++
	rc.mu.Unlock()

	writeErr := func() error {
		pf, err := os.OpenFile(partPath, os.O_RDWR, 0o600)
		if err != nil {
			return err
		}
		defer pf.Close()

		buf := make([]byte, 128*1024)
		var written int64
		for {
			n, rerr := r.Read(buf)
			if n > 0 {
				if written+int64(n) > expectedLen {
					return errInvalidChunk
				}
				if _, werr := pf.WriteAt(buf[:n], start+written); werr != nil {
					return werr
				}
				written += int64(n)
			}
			if rerr == io.EOF {
				break
			}
			if rerr != nil {
				return rerr
			}
		}
		if written != expectedLen {
			return errInvalidChunk
		}
		if err := pf.Sync(); err != nil {
			return err
		}

		bf, err := os.OpenFile(bitmapPath, os.O_RDWR, 0o600)
		if err != nil {
			return err
		}
		_, berr := bf.WriteAt([]byte{1}, int64(index))
		cerr := bf.Close()
		if berr != nil {
			return berr
		}
		return cerr
	}()

	var shouldFinalize bool
	rc.mu.Lock()
	entry.activeWrites--
	if writeErr != nil {
		marked := entry.markedForDelete
		if marked && entry.inFlightReads == 0 && entry.activeWrites == 0 {
			delete(rc.retired, entry)
			rc.scheduleEntryFilesDeleteLocked(entry)
		}
		rc.mu.Unlock()
		if marked {
			rc.FlushPendingDeletes()
		}
		return CacheChunkResult{}, writeErr
	}

	entry.ready[index] = true
	entry.lastAccess = time.Now()
	readyCount := 0
	for _, ok := range entry.ready {
		if ok {
			readyCount++
		}
	}
	if entry.markedForDelete {
		if entry.inFlightReads == 0 && entry.activeWrites == 0 {
			delete(rc.retired, entry)
			rc.scheduleEntryFilesDeleteLocked(entry)
		}
		rc.mu.Unlock()
		rc.FlushPendingDeletes()
		return CacheChunkResult{}, os.ErrNotExist
	}
	if readyCount == entry.chunks && entry.activeWrites == 0 && !entry.complete {
		shouldFinalize = true
		entry.activeWrites++ // guard finalization against concurrent delete/finalize
	}
	chunksTotal := entry.chunks
	alreadyComplete := entry.complete
	rc.mu.Unlock()

	if shouldFinalize {
		if err := rc.finalizeEntry(entry); err != nil {
			return CacheChunkResult{}, err
		}
		alreadyComplete = true
	}

	return CacheChunkResult{
		OK:         true,
		Index:      index,
		Complete:   alreadyComplete,
		ReadyCount: readyCount,
		Chunks:     chunksTotal,
	}, nil
}

func (rc *RoomCache) finalizeEntry(entry *cacheEntry) error {
	var finalizeErr error
	if err := rc.replaceFn(entry.partPath, entry.mediaPath); err != nil {
		finalizeErr = err
	} else {
		_ = rc.removeFn(entry.bitmapPath)
	}

	rc.mu.Lock()
	entry.activeWrites--
	if finalizeErr != nil {
		if entry.markedForDelete && entry.inFlightReads == 0 && entry.activeWrites == 0 {
			delete(rc.retired, entry)
			rc.scheduleEntryFilesDeleteLocked(entry)
		}
		rc.mu.Unlock()
		return finalizeErr
	}
	entry.complete = true
	entry.lastAccess = time.Now()
	metaErr := rc.writeMetaFile(entry)
	if entry.markedForDelete && entry.inFlightReads == 0 && entry.activeWrites == 0 {
		delete(rc.retired, entry)
		rc.scheduleEntryFilesDeleteLocked(entry)
		rc.mu.Unlock()
		rc.FlushPendingDeletes()
		return os.ErrNotExist
	}
	rc.mu.Unlock()
	return metaErr
}

// Finalize ensures a clip with all chunks ready is promoted to its complete .media file.
func (rc *RoomCache) Finalize(roomID, clipID string) (CacheOpenResult, error) {
	if !validateCacheID(roomID) || !validateCacheID(clipID) {
		return CacheOpenResult{}, errInvalidCacheID
	}
	key := cacheKey(roomID, clipID)

	for {
		rc.mu.Lock()
		entry, ok := rc.entries[key]
		if !ok || entry.markedForDelete {
			rc.mu.Unlock()
			return CacheOpenResult{}, os.ErrNotExist
		}
		if entry.complete {
			entry.lastAccess = time.Now()
			res := CacheOpenResult{
				OK:         true,
				RoomID:     entry.roomID,
				ClipID:     entry.clipID,
				Name:       entry.name,
				Size:       entry.size,
				Complete:   true,
				Allocated:  true,
				Ready:      append([]bool(nil), entry.ready...),
				CachedAtMs: entry.cachedAt.UnixMilli(),
			}
			rc.mu.Unlock()
			return res, nil
		}
		allReady := true
		for _, r := range entry.ready {
			if !r {
				allReady = false
				break
			}
		}
		if !allReady {
			rc.mu.Unlock()
			return CacheOpenResult{}, errCacheNotComplete
		}
		if entry.activeWrites > 0 {
			rc.mu.Unlock()
			time.Sleep(10 * time.Millisecond)
			continue
		}
		entry.activeWrites++
		rc.mu.Unlock()

		if err := rc.finalizeEntry(entry); err != nil {
			return CacheOpenResult{}, err
		}
	}
}

// OpenForRead opens a completed cached clip with FILE_SHARE_READ|FILE_SHARE_DELETE
// on Windows and increments inFlightReads until the returned release callback runs.
func (rc *RoomCache) OpenForRead(roomID, clipID string) (*os.File, CacheReadMeta, func(), error) {
	if !validateCacheID(roomID) || !validateCacheID(clipID) {
		return nil, CacheReadMeta{}, nil, errInvalidCacheID
	}
	key := cacheKey(roomID, clipID)

	rc.mu.Lock()
	entry, ok := rc.entries[key]
	if !ok || entry.markedForDelete {
		rc.mu.Unlock()
		return nil, CacheReadMeta{}, nil, os.ErrNotExist
	}
	if !entry.complete {
		rc.mu.Unlock()
		return nil, CacheReadMeta{}, nil, errCacheNotComplete
	}
	entry.inFlightReads++
	entry.lastAccess = time.Now()
	mediaPath := entry.mediaPath
	meta := CacheReadMeta{
		Name:    entry.name,
		Size:    entry.size,
		ModTime: entry.cachedAt,
	}
	rc.mu.Unlock()

	f, err := openReadShared(mediaPath)
	if err != nil {
		rc.releaseRead(entry)
		return nil, CacheReadMeta{}, nil, err
	}

	var once sync.Once
	release := func() {
		once.Do(func() {
			_ = f.Close()
			rc.releaseRead(entry)
		})
	}
	return f, meta, release, nil
}

func (rc *RoomCache) releaseRead(entry *cacheEntry) {
	shouldFlush := false
	rc.mu.Lock()
	if entry.inFlightReads > 0 {
		entry.inFlightReads--
	}
	if entry.markedForDelete && entry.inFlightReads == 0 && entry.activeWrites == 0 {
		delete(rc.retired, entry)
		rc.scheduleEntryFilesDeleteLocked(entry)
		shouldFlush = true
	}
	rc.mu.Unlock()
	if shouldFlush {
		rc.FlushPendingDeletes()
	}
}

// DeleteClip removes a cached clip if idle, or defers deletion until all active
// readers finish so playback is never disrupted.
func (rc *RoomCache) DeleteClip(roomID, clipID string) (deferred bool, inFlight int, err error) {
	if !validateCacheID(roomID) || !validateCacheID(clipID) {
		return false, 0, errInvalidCacheID
	}
	key := cacheKey(roomID, clipID)

	rc.mu.Lock()
	entry, ok := rc.entries[key]
	if !ok {
		rc.mu.Unlock()
		return false, 0, nil
	}
	delete(rc.entries, key)
	entry.markedForDelete = true
	if entry.inFlightReads == 0 && entry.activeWrites == 0 {
		rc.scheduleEntryFilesDeleteLocked(entry)
		rc.mu.Unlock()
		remaining := rc.FlushPendingDeletes()
		return remaining > 0, 0, nil
	}
	rc.retired[entry] = struct{}{}
	inFlight = entry.inFlightReads
	rc.mu.Unlock()
	return true, inFlight, nil
}

// DeleteRoom removes or defers deletion for every cached clip belonging to roomID.
func (rc *RoomCache) DeleteRoom(roomID string) (removedCount, deferredCount int, err error) {
	return rc.leaveRoom(roomID, "")
}

func (rc *RoomCache) leaveRoom(roomID, viewer string) (removedCount, deferredCount int, err error) {
	if !validateCacheID(roomID) || (viewer != "" && !validateCacheID(viewer)) {
		return 0, 0, errInvalidCacheID
	}
	rc.mu.Lock()
	tabs := rc.viewers[roomID]
	delete(tabs, viewer)
	if len(tabs) != 0 {
		rc.mu.Unlock()
		return 0, 0, nil
	}
	delete(rc.viewers, roomID)
	for key, entry := range rc.entries {
		if entry.roomID != roomID {
			continue
		}
		delete(rc.entries, key)
		entry.markedForDelete = true
		if entry.inFlightReads == 0 && entry.activeWrites == 0 {
			rc.scheduleEntryFilesDeleteLocked(entry)
			removedCount++
		} else {
			rc.retired[entry] = struct{}{}
			deferredCount++
		}
	}
	rc.mu.Unlock()
	rc.FlushPendingDeletes()
	return removedCount, deferredCount, nil
}
