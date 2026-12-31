package helper

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"sync"
)

const (
	ScopeWatch       = "watch"
	ScopeExport      = "export"
	ScopeRoomAutoCut = "room-auto-cut"
	ScopeRoomCache   = "room-cache"
)

// ValidateScope returns true for known directory scope identifiers.
func ValidateScope(scope string) bool {
	switch scope {
	case ScopeWatch, ScopeExport, ScopeRoomAutoCut, ScopeRoomCache:
		return true
	default:
		return false
	}
}

// IsWritableScope returns true when write sessions are permitted for the scope.
func IsWritableScope(scope string) bool {
	switch scope {
	case ScopeExport, ScopeRoomAutoCut, ScopeRoomCache:
		return true
	default:
		return false
	}
}

const (
	DefaultRoomCacheMaxBytes int64 = 8 * 1024 * 1024 * 1024 // 8 GiB
	MinRoomCacheMaxBytes     int64 = 1 * 1024 * 1024        // 1 MiB (allows small test limits)
	MaxRoomCacheMaxBytes     int64 = 512 * 1024 * 1024 * 1024
)

type watchGrant struct {
	RootID   string `json:"watchRootID,omitempty"`
	Revision uint64 `json:"watchRevision,omitempty"`
}

type persistedConfig struct {
	watchGrant
	Scopes            map[string]string `json:"scopes"`
	ScopeRootIDs      map[string]string `json:"scopeRootIDs,omitempty"`
	RoomCacheMaxBytes int64             `json:"roomCacheMaxBytes,omitempty"`
}

// ScopeStore manages canonical directory roots per scope and persists them to disk.
type ScopeStore struct {
	watch                 watchGrant
	expiredWatchRevision  uint64
	selectedWatchRevision uint64
	scopeRootIDs          map[string]string
	mu                    sync.RWMutex
	configPath            string
	dirs                  map[string]string
	roomCacheMaxBytes     int64
}

// DefaultConfigPath returns the per-user helper config path.
func DefaultConfigPath() string {
	if runtime.GOOS == "windows" {
		if local := os.Getenv("LOCALAPPDATA"); local != "" {
			return filepath.Join(local, "ApexLocalCut", "helper.json")
		}
	}
	if base, err := os.UserConfigDir(); err == nil && base != "" {
		return filepath.Join(base, "ApexLocalCut", "helper.json")
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return filepath.Join(home, ".apex-local-cut", "helper.json")
	}
	return ""
}

// NewScopeStore initializes a ScopeStore and loads any valid persisted scopes.
func NewScopeStore(configPath string) *ScopeStore {
	s := &ScopeStore{
		configPath:        configPath,
		dirs:              make(map[string]string),
		scopeRootIDs:      make(map[string]string),
		roomCacheMaxBytes: DefaultRoomCacheMaxBytes,
	}
	s.load()
	return s
}

func (s *ScopeStore) load() {
	if s.configPath == "" {
		return
	}
	raw, err := os.ReadFile(s.configPath)
	if err != nil {
		return
	}
	var cfg persistedConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return
	}
	s.watch.Revision = cfg.Revision
	for scope, dir := range cfg.Scopes {
		if !ValidateScope(scope) {
			continue
		}
		if resolved, err := ResolveDirectory(dir); err == nil {
			if scope == ScopeWatch {
				// v0.6 had no native consent for cross-page background analysis.
				if cfg.Revision == 0 || cfg.RootID == "" || resolved != dir || recordingDirectoryID(resolved) != cfg.RootID || ValidateWatchLocation(resolved, s.configPath) != nil {
					continue
				}
				s.watch = cfg.watchGrant
			}
			if scope != ScopeWatch {
				id := recordingDirectoryID(resolved)
				if resolved != dir || id == "" || cfg.ScopeRootIDs[scope] != "" && cfg.ScopeRootIDs[scope] != id {
					continue
				}
				s.scopeRootIDs[scope] = id
			}
			s.dirs[scope] = resolved
		}
	}
	if cfg.RoomCacheMaxBytes >= MinRoomCacheMaxBytes && cfg.RoomCacheMaxBytes <= MaxRoomCacheMaxBytes {
		s.roomCacheMaxBytes = cfg.RoomCacheMaxBytes
	}
}

func (s *ScopeStore) persistLocked() error {
	if s.configPath == "" {
		return nil
	}
	parent := filepath.Dir(s.configPath)
	if err := os.MkdirAll(parent, 0o700); err != nil {
		return err
	}
	payload, err := json.MarshalIndent(persistedConfig{
		Scopes:            s.dirs,
		ScopeRootIDs:      s.scopeRootIDs,
		watchGrant:        s.watch,
		RoomCacheMaxBytes: s.roomCacheMaxBytes,
	}, "", "  ")
	if err != nil {
		return err
	}
	tmpPath := s.configPath + ".tmp"
	if err := os.WriteFile(tmpPath, payload, 0o600); err != nil {
		return err
	}
	if err := atomicReplace(tmpPath, s.configPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

// RoomCacheMaxBytes returns the configured capacity limit for room-cache.
func (s *ScopeStore) RoomCacheMaxBytes() int64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.roomCacheMaxBytes <= 0 {
		return DefaultRoomCacheMaxBytes
	}
	return s.roomCacheMaxBytes
}

// SetRoomCacheMaxBytes validates and persists the room-cache byte limit.
func (s *ScopeStore) SetRoomCacheMaxBytes(limit int64) (int64, error) {
	if limit < MinRoomCacheMaxBytes || limit > MaxRoomCacheMaxBytes {
		return 0, errInvalidChunk
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.roomCacheMaxBytes = limit
	if err := s.persistLocked(); err != nil {
		return 0, err
	}
	return limit, nil
}

// Set validates, canonicalizes, stores, and persists a directory for scope.
func (s *ScopeStore) Set(scope, rawPath string) (string, error) {
	if !ValidateScope(scope) {
		return "", errInvalidScope
	}
	resolved, err := ResolveDirectory(rawPath)
	if err != nil {
		return "", err
	}
	if scope == ScopeWatch {
		if err := ValidateWatchLocation(resolved, s.configPath); err != nil {
			return "", err
		}
	}
	rootID := recordingDirectoryID(resolved)
	if rootID == "" || scope == ScopeWatch && isIgnoredWatchDir(filepath.Base(resolved)) {
		return "", errInvalidDir
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	previous, configured := s.dirs[scope]
	previousGrant := s.watch
	previousID := s.scopeRootIDs[scope]
	if scope != ScopeWatch {
		s.scopeRootIDs[scope] = rootID
	}
	if scope == ScopeWatch {
		if previous == resolved && s.watch.RootID == rootID && s.watch.Revision != 0 && s.watch.Revision != s.expiredWatchRevision {
			return resolved, nil
		}
		s.watch = watchGrant{RootID: rootID, Revision: s.watch.Revision + 1}
	}
	s.dirs[scope] = resolved
	if err := s.persistLocked(); err != nil {
		s.watch = previousGrant
		if previousID != "" {
			s.scopeRootIDs[scope] = previousID
		} else {
			delete(s.scopeRootIDs, scope)
		}
		if configured {
			s.dirs[scope] = previous
		} else {
			delete(s.dirs, scope)
		}
		return "", err
	}
	if scope == ScopeWatch {
		s.selectedWatchRevision = s.watch.Revision
	}
	return resolved, nil
}

// Restoring a saved path does not grant permission to recreate a missing queue.
func (s *ScopeStore) selectedWatch(grant watchGrant) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return grant.Revision != 0 && grant == s.watch && grant.Revision == s.selectedWatchRevision && grant.Revision != s.expiredWatchRevision
}

// An expired grant stays disabled until the next native selection. Remember
// the revision in memory so reselecting even the same root invalidates old
// URLs. Loading a prior --watch-dir on startup precedes this notification
// and cannot by itself reactivate a revoked grant.
func (s *ScopeStore) expireWatch(revision uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if revision == s.watch.Revision {
		s.expiredWatchRevision = revision
	}
}

func (s *ScopeStore) watchDirectory() (string, watchGrant) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.dirs[ScopeWatch], s.watch
}

// Folder names may differ in case or Unicode normalization on the same
// physical volume. Also compare identities along the entire ancestor chain.
func containsFolder(parent, child string) bool {
	if parent == "" || child == "" {
		return false
	}
	if parent == child || isWithinDir(parent, child) {
		return true
	}
	base, err := os.Stat(parent)
	if err != nil {
		return false
	}
	for dir := child; ; dir = filepath.Dir(dir) {
		if info, err := os.Stat(dir); err == nil && os.SameFile(base, info) {
			return true
		}
		if dir == filepath.Dir(dir) {
			return false
		}
	}
}

func recordingFolderOverlap(a, b string) bool {
	return containsFolder(a, b) || containsFolder(b, a)
}

// ValidateWatchLocation runs before even creating the configuration lock.
// Sibling recording and state directories are independent.
func ValidateWatchLocation(watch, config string) error {
	if watch == "" || config == "" {
		return nil
	}
	root, err := ResolveDirectory(watch)
	if err != nil {
		return err
	}
	path, err := filepath.Abs(config)
	if err != nil {
		return err
	}
	if containsFolder(root, filepath.Dir(path)) {
		return errFolderOverlap
	}
	for _, suffix := range []string{".staging", ".analysis", ".room-uploads"} {
		if recordingFolderOverlap(root, path+suffix) {
			return errFolderOverlap
		}
	}
	return nil
}

func (s *ScopeStore) overlapsWatchLocked(scope, dir string) bool {
	switch scope {
	case ScopeWatch:
		return recordingFolderOverlap(dir, s.dirs[ScopeExport]) || recordingFolderOverlap(dir, s.dirs[ScopeRoomCache])
	case ScopeExport, ScopeRoomCache:
		return recordingFolderOverlap(dir, s.dirs[ScopeWatch])
	}
	return false
}

func (s *ScopeStore) blockedWriteLocked(scope, dir string) bool {
	if dir == "" || (scope != ScopeExport && scope != ScopeRoomCache) {
		return false
	}
	// A replaced parent, mount or directory link cannot confer a new write grant.
	current, err := ResolveDirectory(dir)
	return err != nil || current != dir || s.scopeRootIDs[scope] == "" || recordingDirectoryID(dir) != s.scopeRootIDs[scope] || s.overlapsWatchLocked(scope, dir)
}

// Get returns the configured canonical directory for scope.
func (s *ScopeStore) Get(scope string) (string, error) {
	if !ValidateScope(scope) {
		return "", errInvalidScope
	}
	s.mu.RLock()
	dir := s.dirs[scope]
	blocked := s.blockedWriteLocked(scope, dir)
	s.mu.RUnlock()
	if blocked {
		return "", errScopeReadOnly
	}
	if dir == "" {
		return "", errScopeUnset
	}
	return dir, nil
}

// StatusMap returns sanitized scope metadata (configured flag + display folder name, never full paths).
func (s *ScopeStore) StatusMap() map[string]ScopeStatus {
	s.mu.RLock()
	defer s.mu.RUnlock()
	build := func(scope string) ScopeStatus {
		dir := s.dirs[scope]
		if dir == "" || scope == ScopeWatch && s.expiredWatchRevision == s.watch.Revision || s.blockedWriteLocked(scope, dir) {
			return ScopeStatus{Configured: false}
		}
		status := ScopeStatus{Configured: true, Name: filepath.Base(dir)}
		if scope == ScopeWatch {
			rev := s.watch.Revision
			status.Revision = &rev
		}
		return status
	}
	return map[string]ScopeStatus{
		"watch":       build(ScopeWatch),
		"export":      build(ScopeExport),
		"roomAutoCut": build(ScopeRoomAutoCut),
		"roomCache":   build(ScopeRoomCache),
	}
}

// ResolveDirectory validates that rawPath exists, resolves symlinks, and is a directory.
func ResolveDirectory(rawPath string) (string, error) {
	cleaned := filepath.Clean(rawPath)
	if cleaned == "" || cleaned == "." {
		return "", errInvalidDir
	}
	abs, err := filepath.Abs(cleaned)
	if err != nil {
		return "", errInvalidDir
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", os.ErrNotExist
		}
		return "", err
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		return "", errInvalidDir
	}
	return resolved, nil
}
