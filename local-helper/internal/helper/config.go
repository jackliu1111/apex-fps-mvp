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

type persistedConfig struct {
	Scopes            map[string]string `json:"scopes"`
	RoomCacheMaxBytes int64             `json:"roomCacheMaxBytes,omitempty"`
}

// ScopeStore manages canonical directory roots per scope and persists them to disk.
type ScopeStore struct {
	mu                sync.RWMutex
	configPath        string
	dirs              map[string]string
	roomCacheMaxBytes int64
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
	for scope, dir := range cfg.Scopes {
		if !ValidateScope(scope) {
			continue
		}
		if resolved, err := ResolveDirectory(dir); err == nil {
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
	s.mu.Lock()
	defer s.mu.Unlock()
	previous, configured := s.dirs[scope]
	s.dirs[scope] = resolved
	if err := s.persistLocked(); err != nil {
		// A failed pick cannot change the folder under an existing room revision.
		if scope == ScopeRoomAutoCut {
			if configured {
				s.dirs[scope] = previous
			} else {
				delete(s.dirs, scope)
			}
		}
		return "", err
	}
	return resolved, nil
}

// Get returns the configured canonical directory for scope.
func (s *ScopeStore) Get(scope string) (string, error) {
	if !ValidateScope(scope) {
		return "", errInvalidScope
	}
	s.mu.RLock()
	dir := s.dirs[scope]
	s.mu.RUnlock()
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
		if dir == "" {
			return ScopeStatus{Configured: false}
		}
		return ScopeStatus{
			Configured: true,
			Name:       filepath.Base(dir),
		}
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
