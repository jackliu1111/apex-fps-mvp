package helper

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	DefaultAddr = "127.0.0.1:18794"
	Scheme      = "A"
	Version     = "0.7.2"
)

// Config controls how a local helper HTTP server listens and authenticates requests.
type Config struct {
	Addr              string
	StrictAddr        bool
	Token                  string
	ExtraOrigins           []string
	AllowAnyLoopbackOrigin bool
	Pages                  LaunchPages
	Version           string
	ConfigPath        string
	DisableConfig     bool
	ExportDir         string
	WatchDir          string
	RoomAutoCutDir    string
	RoomCacheDir      string
	RoomCacheMaxBytes int64
	PickDirFunc       func(ctx context.Context, prompt string) (string, error)
	ReplaceFunc       func(src, dst string) error
	RemoveFunc        func(path string) error
	OnShutdown        func()
}

// ScopeStatus reports whether a directory scope is configured without exposing raw paths.
type ScopeStatus struct {
	Configured bool    `json:"configured"`
	Name       string  `json:"name,omitempty"`
	Revision   *uint64 `json:"revision,omitempty"`
}

// HealthResponse is returned by GET /local-api/health.
type HealthResponse struct {
	OK            bool                   `json:"ok"`
	Scheme        string                 `json:"scheme"`
	Version       string                 `json:"version"`
	Platform      string                 `json:"platform"`
	AuthRequired  bool                   `json:"authRequired"`
	Authenticated bool                   `json:"authenticated"`
	Capabilities  []string               `json:"capabilities"`
	Scopes        map[string]ScopeStatus `json:"scopes,omitempty"`
	WorkspaceURL  string                 `json:"workspaceUrl,omitempty"`
}

// Server implements the loopback local helper HTTP API.
type Server struct {
	cfg        Config
	mu         sync.RWMutex
	listenAddr string
	scopes     *ScopeStore
	writes     *writeManager
	cache      *RoomCache
	uploads    *uploadQueue
	offline    *offlineQueue
	staging    *stagingArea
	binding    *autoBinding
	viewers    viewerRegistry
	cutMu      sync.Mutex
	pickMu     sync.Mutex
	cutRootID  string
	watchers   map[string]*watchBroker
}

// NewServer constructs a validated Server instance.
func NewServer(cfg Config) (*Server, error) {
	if cfg.Addr == "" {
		cfg.Addr = DefaultAddr
	}
	if err := ValidateLoopbackListenAddr(cfg.Addr); err != nil {
		return nil, err
	}
	if cfg.Token == "" {
		token, err := GenerateToken()
		if err != nil {
			return nil, fmt.Errorf("generate session token: %w", err)
		}
		cfg.Token = token
	}
	if cfg.Version == "" {
		cfg.Version = Version
	}
	cfgPath := cfg.ConfigPath
	if cfgPath == "" && !cfg.DisableConfig {
		cfgPath = DefaultConfigPath()
	}
	scopes := NewScopeStore(cfgPath)
	if cfg.ExportDir != "" {
		if _, err := scopes.Set(ScopeExport, cfg.ExportDir); err != nil {
			return nil, fmt.Errorf("configure export dir: %w", err)
		}
	}
	if cfg.WatchDir != "" {
		if _, err := scopes.Set(ScopeWatch, cfg.WatchDir); err != nil {
			return nil, fmt.Errorf("configure watch dir: %w", err)
		}
	}
	if cfg.RoomAutoCutDir != "" {
		if _, err := scopes.Set(ScopeRoomAutoCut, cfg.RoomAutoCutDir); err != nil {
			return nil, fmt.Errorf("configure room-auto-cut dir: %w", err)
		}
	}
	if cfg.RoomCacheDir != "" {
		if _, err := scopes.Set(ScopeRoomCache, cfg.RoomCacheDir); err != nil {
			return nil, fmt.Errorf("configure room-cache dir: %w", err)
		}
	}
	if cfg.RoomCacheMaxBytes > 0 {
		if _, err := scopes.SetRoomCacheMaxBytes(cfg.RoomCacheMaxBytes); err != nil {
			return nil, fmt.Errorf("configure room-cache max bytes: %w", err)
		}
	}
	if exportDir, err := scopes.Get(ScopeExport); err == nil {
		SweepStaleTemps(exportDir)
	}

	roomCache := newRoomCache(scopes.RoomCacheMaxBytes(), cfg.RemoveFunc, cfg.ReplaceFunc)
	if cacheDir, err := scopes.Get(ScopeRoomCache); err == nil {
		_ = roomCache.SetRoot(cacheDir)
	}

	watchers := map[string]*watchBroker{
		ScopeWatch:       newWatchBroker(ScopeWatch),
		ScopeRoomAutoCut: newWatchBroker(ScopeRoomAutoCut),
	}
	if watchDir, err := scopes.Get(ScopeWatch); err == nil {
		watchers[ScopeWatch].SetDir(watchDir)
	}
	var cutRootID string
	if cutDir, err := scopes.Get(ScopeRoomAutoCut); err == nil {
		cutRootID = recordingDirectoryID(cutDir)
		if cfgPath == "" {
			watchers[ScopeRoomAutoCut].SetDir(cutDir)
		}
	}

	s := &Server{
		cfg:        cfg,
		listenAddr: cfg.Addr,
		scopes:     scopes,
		writes:     newWriteManager(scopes, cfg.ReplaceFunc),
		cache:      roomCache,
		uploads:    newUploadQueue(scopes, cfg.ReplaceFunc),
		watchers:   watchers,
		cutRootID:  cutRootID,
	}
	if cfgPath != "" {
		s.offline = makeOfflineQueue(scopes, watchers[ScopeWatch], s.runOfflineAnalysis, cfg.ExtraOrigins...)
	}
	if cfgPath != "" && s.uploads != nil {
		s.staging = newStagingArea(s, cfgPath, func(id string, revision uint64) bool {
			_, err := s.offline.Recording(id, revision)
			return err == nil
		})
		if s.staging != nil {
			s.staging.taskInfo = s.offline.recordingInfo
		}
	}
	if s.offline != nil {
		if s.staging != nil {
			s.binding = newAutoBinding(s)
			s.loadRecentRooms(cfgPath)
			s.startHistoryChecks()
		}
		s.offline.initializeQueue()
		s.offline.restoreAnalysis()
	}
	return s, nil
}

// Close releases active resources and removes any uncommitted write temp files.
func (s *Server) Close() {
	s.viewers.close()
	if s.binding != nil {
		s.binding.close()
	}
	if s.staging != nil {
		s.staging.close()
	}
	if s.offline != nil {
		s.offline.Close()
	}
	if s.uploads != nil {
		s.uploads.close()
	}
	for _, b := range s.watchers {
		b.Close()
	}
	s.writes.CloseAll()
	if s.cache != nil {
		s.cache.Close()
	}
}

// Token returns the active session token.
func (s *Server) Token() string {
	return s.cfg.Token
}

// ListenAddr returns the actual bound loopback address.
func (s *Server) ListenAddr() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.listenAddr
}

// DefaultFallbackAddrs lists deterministic loopback ports tried in order when
// DefaultAddr is already occupied and StrictAddr is false.
var DefaultFallbackAddrs = []string{
	"127.0.0.1:18794",
	"127.0.0.1:18795",
	"127.0.0.1:18796",
}

// Listen binds to IPv4 loopback. If the requested port is in use and StrictAddr
// is false, Listen tries DefaultFallbackAddrs before falling back to an ephemeral port.
func (s *Server) Listen() (net.Listener, string, error) {
	ln, err := net.Listen("tcp4", s.cfg.Addr)
	if err != nil && !s.cfg.StrictAddr {
		if s.cfg.Addr == DefaultAddr {
			for _, candidate := range DefaultFallbackAddrs[1:] {
				ln, err = net.Listen("tcp4", candidate)
				if err == nil {
					break
				}
			}
		}
		if err != nil {
			ln, err = net.Listen("tcp4", "127.0.0.1:0")
		}
	}
	if err != nil {
		return nil, "", err
	}
	actual := ln.Addr().String()
	s.mu.Lock()
	s.listenAddr = actual
	s.mu.Unlock()
	return ln, actual, nil
}

// Handler builds the hardened HTTP handler for the local helper.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.Handle("/local-api/staging/", s.stagingHandler())
	mux.HandleFunc("POST /local-api/room-viewer", s.handleRoomViewer)
	mux.HandleFunc("POST /local-api/bound-room", s.enterBoundRoom)
	mux.HandleFunc("GET /local-api/auto-upload", s.handleAutoUpload)
	mux.HandleFunc("POST /local-api/auto-upload", s.handleAutoUpload)
	mux.HandleFunc("GET /local-api/health", s.handleHealth)
	mux.HandleFunc("POST /local-api/pair/auto", s.handleAutoPair)
	mux.HandleFunc("POST /local-api/pick-dir", s.requireAuth(s.handlePickDir))
	mux.HandleFunc("POST /local-api/scopes/{scope}", s.requireAuth(s.handleSetScope))
	mux.HandleFunc("GET /local-api/files", s.requireAuth(s.handleListFiles))
	mux.HandleFunc("GET /local-api/watch", s.requireAuth(s.handleWatchSSE))
	mux.HandleFunc("GET /local-api/export/exists", s.requireAuth(s.handleExportExists))
	mux.HandleFunc("POST /local-api/room-auto-cut/open", s.requireAuth(s.handleRoomAutoCutOpen))
	mux.HandleFunc("GET /local-api/room-auto-cut/exists", s.requireAuth(s.handleRoomAutoCutExists))
	mux.HandleFunc("POST /local-api/room-uploads", s.handleRoomUploads)
	mux.HandleFunc("GET /local-api/room-uploads", s.handleRoomUploads)
	mux.HandleFunc("POST /local-api/room-uploads/{id}", s.handleRoomUploads)
	mux.HandleFunc("GET /local-api/recordings", s.handleRecordings)
	mux.HandleFunc("POST /local-api/recordings", s.handleRecordings)
	mux.HandleFunc("GET /local-api/recordings/events", s.handleRecordingEvents)
	mux.HandleFunc("GET /local-api/recordings/{id}/source", s.handleRecordingSource)
	mux.HandleFunc("GET /local-api/recordings/{id}/analysis", s.handleRecordingAnalysis)
	mux.HandleFunc("POST /local-api/writes", s.requireAuth(s.handleCreateWrite))
	mux.HandleFunc("PUT /local-api/writes/{id}", s.requireAuth(s.handleWriteChunk))
	mux.HandleFunc("POST /local-api/writes/{id}/commit", s.requireAuth(s.handleCommitWrite))
	mux.HandleFunc("DELETE /local-api/writes/{id}", s.requireAuth(s.handleAbortWrite))
	mux.HandleFunc("GET /local-api/files/{token}", s.requireAuth(s.handleReadFile))
	mux.HandleFunc("DELETE /local-api/files/{token}", s.requireAuth(s.handleDeleteFile))
	mux.HandleFunc("GET /local-api/cache/stats", s.requireAuth(s.handleCacheStats))
	mux.HandleFunc("GET /local-api/cache/rooms/{room}/presence/{viewer}", s.requireAuth(s.handleCachePresence))
	mux.HandleFunc("DELETE /local-api/cache/idle", s.requireAuth(s.handleClearIdleCache))
	mux.HandleFunc("POST /local-api/cache/config", s.requireAuth(s.handleCacheConfig))
	mux.HandleFunc("POST /local-api/cache/clips/open", s.requireAuth(s.handleCacheOpenClip))
	mux.HandleFunc("PUT /local-api/cache/rooms/{room}/clips/{clip}/chunks/{index}", s.requireAuth(s.handleCacheWriteChunk))
	mux.HandleFunc("POST /local-api/cache/rooms/{room}/clips/{clip}/finalize", s.requireAuth(s.handleCacheFinalizeClip))
	mux.HandleFunc("GET /local-api/cache/rooms/{room}/clips/{clip}", s.requireAuth(s.handleCacheReadClip))
	mux.HandleFunc("DELETE /local-api/cache/rooms/{room}/clips/{clip}", s.requireAuth(s.handleCacheDeleteClip))
	mux.HandleFunc("DELETE /local-api/cache/rooms/{room}", s.requireAuth(s.handleCacheDeleteRoom))
	mux.HandleFunc("/local-api/", s.requireAuth(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "endpoint not found"})
	}))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
	})

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cross-Origin-Resource-Policy", "cross-origin")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")

		if !AllowedHost(r.Host, s.ListenAddr()) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "invalid host"})
			return
		}

		origin := r.Header.Get("Origin")
		if origin != "" {
			if !AllowedOrigin(origin, s.cfg.ExtraOrigins) {
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "origin not allowed"})
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, X-Helper-Token, X-Apex-Helper-Pair, Range")
			w.Header().Set("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length")
			w.Header().Set("Access-Control-Allow-Private-Network", "true")
		}

		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}

		mux.ServeHTTP(w, r)
	})
}

func (s *Server) isAuthenticated(r *http.Request) bool {
	if token := strings.TrimSpace(r.Header.Get("X-Helper-Token")); token != "" {
		return TokensEqual(token, s.cfg.Token)
	}
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		if token := strings.TrimSpace(r.URL.Query().Get("token")); token != "" {
			return TokensEqual(token, s.cfg.Token)
		}
	}
	return false
}

func (s *Server) requireAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.isAuthenticated(r) {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
			return
		}
		next(w, r)
	}
}

func (s *Server) capabilities() []string {
	capabilities := []string{"pair-health", "auto-pair", "pick-dir", "export-write", "range-read", "room-cache", "room-cache-lifetime"}
	if s.uploads != nil {
		capabilities = append(capabilities, "room-upload")
	}
	if s.offline != nil {
		capabilities = append(capabilities, "recording-watch")
	}
	if s.staging != nil {
		capabilities = append(capabilities, "staging")
	}
	if s.binding != nil {
		capabilities = append(capabilities, "auto-upload", "room-viewer", "room-events", "room-identity")
	}
	return capabilities
}

func (s *Server) autoPairOriginAllowed(origin string) bool {
	if allowedOrigin(origin, s.cfg.ExtraOrigins, s.cfg.AllowAnyLoopbackOrigin) {
		return true
	}
	pageOrigins := s.cfg.Pages.origins()
	if len(pageOrigins) == 0 {
		return false
	}
	return allowedOrigin(origin, pageOrigins, false)
}

// handleAutoPair issues the active session token automatically to strictly
// allowlisted web origins after CORS preflight (enforced via X-Apex-Helper-Pair).
func (s *Server) handleAutoPair(w http.ResponseWriter, r *http.Request) {
	origin := r.Header.Get("Origin")
	if len(r.Header.Values("Origin")) != 1 || !s.autoPairOriginAllowed(origin) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "origin not allowed"})
		return
	}
	if strings.TrimSpace(r.Header.Get("X-Apex-Helper-Pair")) != "1" {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "pair header required"})
		return
	}
	resp := map[string]any{
		"ok":            true,
		"scheme":        Scheme,
		"version":       s.cfg.Version,
		"platform":      runtime.GOOS,
		"authenticated": true,
		"token":         s.Token(),
		"capabilities":  s.capabilities(),
		"scopes":        s.scopeSnapshot(),
	}
	if workspaceURL := s.cfg.Pages.WorkspaceBaseURL(); workspaceURL != "" {
		resp["workspaceUrl"] = workspaceURL
	}
	writeJSON(w, http.StatusOK, resp)
}

// PickDirectory invokes the native folder picker for scope and persists the choice.
func (s *Server) PickDirectory(ctx context.Context, scope, prompt string) (string, bool, error) {
	choice, cancelled, err := s.pickScope(ctx, scope, prompt)
	return choice.Name, cancelled, err
}

type scopeChoice struct {
	OK     bool                   `json:"ok"`
	Scope  string                 `json:"scope"`
	Name   string                 `json:"name"`
	Scopes map[string]ScopeStatus `json:"scopes"`
}

func (s *Server) pickScope(ctx context.Context, scope, prompt string) (scopeChoice, bool, error) {
	if !ValidateScope(scope) || scope == ScopeRoomAutoCut {
		return scopeChoice{}, false, errInvalidScope
	}
	s.pickMu.Lock()
	defer s.pickMu.Unlock()
	if err := ctx.Err(); err != nil {
		return scopeChoice{}, false, err
	}
	if scope == ScopeWatch {
		prompt = "选择只读录像监听目录"
	}
	if strings.TrimSpace(prompt) == "" {
		switch scope {
		case ScopeExport:
			prompt = "选择导出输出目录"
		case ScopeRoomCache:
			prompt = "选择复盘房媒体缓存目录（推荐非 C 盘，可随时清理）"
		}
	}
	var selected string
	var err error
	if s.cfg.PickDirFunc != nil {
		selected, err = s.cfg.PickDirFunc(ctx, prompt)
	} else {
		initial, _ := s.scopes.Get(scope)
		selected, err = pickDirectoryNative(ctx, prompt, initial)
	}
	if err != nil {
		if errors.Is(err, errPickerCancelled) {
			return scopeChoice{}, true, nil
		}
		return scopeChoice{}, false, err
	}
	if err := ctx.Err(); err != nil {
		return scopeChoice{}, false, err
	}
	choice, err := s.setScope(scope, selected)
	return choice, false, err
}

func (s *Server) scopeSnapshot() map[string]ScopeStatus {
	s.cutMu.Lock()
	defer s.cutMu.Unlock()
	return s.scopeSnapshotLocked()
}

func (s *Server) scopeSnapshotLocked() map[string]ScopeStatus {
	scopes := s.scopes.StatusMap()
	delete(scopes, "roomAutoCut")
	if selected := scopes["roomCache"]; selected.Configured {
		cache := s.cache.Stats()
		if cache.Configured {
			selected.Revision = &cache.Revision
		} else {
			selected = ScopeStatus{}
		}
		scopes["roomCache"] = selected
	}
	return scopes
}

func (s *Server) setScope(scope, path string) (scopeChoice, error) {
	resolvedPath, err := ResolveDirectory(path)
	if err != nil {
		return scopeChoice{}, err
	}
	s.cutMu.Lock()
	defer s.cutMu.Unlock()
	s.scopes.mu.RLock()
	overlap := s.scopes.overlapsWatchLocked(scope, resolvedPath)
	firstExport := scope == ScopeExport && s.scopes.dirs[ScopeExport] == ""
	s.scopes.mu.RUnlock()
	if overlap {
		return scopeChoice{}, errFolderOverlap
	}
	if scope == ScopeRoomCache {
		if err := s.cache.SetRoot(resolvedPath); err != nil {
			return scopeChoice{}, err
		}
	}
	// Before the first grant no write can exist in this scope. Reselecting
	// it can race an active stream, including the browser's staged save.
	if firstExport {
		SweepStaleTemps(resolvedPath)
	}
	resolved, err := s.scopes.Set(scope, resolvedPath)
	if err != nil {
		return scopeChoice{}, err
	}
	s.scopeChanged(scope, resolved)
	choice := scopeChoice{OK: true, Scope: scope, Name: filepath.Base(resolved)}
	if scope == ScopeRoomAutoCut {
		s.cutRootID = recordingDirectoryID(resolved)
	}
	choice.Scopes = s.scopeSnapshotLocked()
	return choice, nil
}

func (s *Server) scopeChanged(scope, resolved string) {
	if scope == ScopeRoomAutoCut && s.uploads != nil {
		s.uploads.scopeChanged(resolved)
	}
	if b, ok := s.watchers[scope]; ok {
		b.SetDir(resolved)
	}
	if scope == ScopeWatch && s.offline != nil {
		s.offline.ScopeChanged()
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	authed := s.isAuthenticated(r)
	resp := HealthResponse{
		OK:            true,
		Scheme:        Scheme,
		Version:       s.cfg.Version,
		Platform:      runtime.GOOS,
		AuthRequired:  true,
		Authenticated: authed,
		Capabilities:  s.capabilities(),
		WorkspaceURL:  s.cfg.Pages.WorkspaceBaseURL(),
	}
	if authed {
		resp.Scopes = s.scopeSnapshot()
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handlePickDir(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Scope  string `json:"scope"`
		Prompt string `json:"prompt"`
	}
	if r.Body != nil {
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, apiError{Code: "invalid_json", Error: "invalid request body"})
			return
		}
	}
	scope := strings.TrimSpace(body.Scope)
	if scope == "" {
		scope = ScopeExport
	}
	if scope == ScopeWatch && (!TokensEqual(r.Header.Get("X-Helper-Token"), s.cfg.Token) || !AllowedOrigin(r.Header.Get("Origin"), s.cfg.ExtraOrigins)) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	// Ignore client-supplied prompt; pickScope always uses fixed server-side prompts per scope.
	choice, cancelled, err := s.pickScope(r.Context(), scope, "")
	if err != nil {
		writeMappedError(w, err)
		return
	}
	if cancelled {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "cancelled": true, "scope": scope})
		return
	}
	writeJSON(w, http.StatusOK, choice)
}

func (s *Server) handleSetScope(w http.ResponseWriter, r *http.Request) {
	if s.offline != nil {
		writeMappedError(w, errScopeReadOnly)
		return
	}
	scope := r.PathValue("scope")
	if !ValidateScope(scope) {
		writeMappedError(w, errInvalidScope)
		return
	}
	var body struct {
		Path string `json:"path"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, apiError{OK: false, Code: "invalid_json", Error: "invalid request body"})
		return
	}
	choice, err := s.setScope(scope, body.Path)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, choice)
}

func (s *Server) handleListFiles(w http.ResponseWriter, r *http.Request) {
	scope := strings.TrimSpace(r.URL.Query().Get("scope"))
	if scope == "" {
		scope = ScopeWatch
	}
	if !ValidateScope(scope) || scope == ScopeRoomCache {
		writeMappedError(w, errInvalidScope)
		return
	}
	if b, ok := s.watchers[scope]; ok {
		snap, err := s.requestSnapshot(r, scope, b)
		if err != nil {
			writeMappedError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":    true,
			"scope": snap.Scope,
			"name":  snap.Name,
			"files": snap.Files,
		})
		return
	}
	scopeDir, err := s.requestScope(r, scope)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	entries, err := os.ReadDir(scopeDir)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	list := make([]FileEntry, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || entry.Type()&os.ModeSymlink != 0 || IsInternalTempName(entry.Name()) {
			continue
		}
		if err := ValidateFileName(entry.Name()); err != nil {
			continue
		}
		info, err := entry.Info()
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		list = append(list, FileEntry{
			Token:     EncodeFileToken(entry.Name()),
			RelPath:   entry.Name(),
			Name:      entry.Name(),
			Size:      info.Size(),
			ModTimeMs: info.ModTime().UnixMilli(),
			Ready:     true,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":    true,
		"scope": scope,
		"name":  filepath.Base(scopeDir),
		"files": list,
	})
}

func (s *Server) handleWatchSSE(w http.ResponseWriter, r *http.Request) {
	scope := strings.TrimSpace(r.URL.Query().Get("scope"))
	if s.offline != nil {
		writeMappedError(w, errScopeReadOnly)
		return
	}
	if scope == "" {
		scope = ScopeWatch
	}
	broker, ok := s.watchers[scope]
	if !ok {
		writeMappedError(w, errInvalidScope)
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeJSON(w, http.StatusInternalServerError, apiError{OK: false, Code: "sse_unsupported", Error: "streaming unsupported"})
		return
	}
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache, no-store")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	writeEvent := func(event string, payload any) bool {
		if scope == ScopeRoomAutoCut && !s.sameRoomFolder() {
			return false
		}
		raw, err := json.Marshal(payload)
		if err != nil {
			return false
		}
		if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, raw); err != nil {
			return false
		}
		flusher.Flush()
		return true
	}

	snap, ch, unsub := broker.Subscribe()
	defer unsub()
	if !writeEvent("snapshot", snap) {
		return
	}

	keepalive := time.NewTicker(20 * time.Second)
	defer keepalive.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-keepalive.C:
			if _, err := fmt.Fprint(w, ": keepalive\n\n"); err != nil {
				return
			}
			flusher.Flush()
		case notif, open := <-ch:
			if !open {
				return
			}
			if notif.Snapshot != nil {
				if !writeEvent("snapshot", notif.Snapshot) {
					return
				}
			} else if notif.File != nil {
				if !writeEvent("file", notif.File) {
					return
				}
			}
		}
	}
}

func (s *Server) handleExportExists(w http.ResponseWriter, r *http.Request) {
	name := r.URL.Query().Get("name")
	if err := ValidateFileName(name); err != nil {
		writeMappedError(w, errInvalidName)
		return
	}
	exportDir, err := s.scopes.Get(ScopeExport)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	dstPath, err := ValidateTargetForWrite(exportDir, name)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	info, err := os.Stat(dstPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "exists": false, "name": name})
			return
		}
		writeMappedError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"exists":    true,
		"name":      name,
		"size":      info.Size(),
		"modTimeMs": info.ModTime().UnixMilli(),
		"token":     EncodeFileToken(name),
	})
}

func (s *Server) handleRoomAutoCutOpen(w http.ResponseWriter, r *http.Request) {
	scopeDir, err := s.requestScope(r, ScopeRoomAutoCut)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	if _, err := EnsureRoomAutoCutOutputDir(scopeDir); err != nil {
		writeMappedError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "name": RoomAutoCutOutputDirName})
}

func (s *Server) handleRoomAutoCutExists(w http.ResponseWriter, r *http.Request) {
	relRaw := r.URL.Query().Get("path")
	cleanRel, err := ValidateRoomAutoCutOutputPath(relRaw)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	scopeDir, err := s.requestScope(r, ScopeRoomAutoCut)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	canonicalDir, err := ResolveDirectory(scopeDir)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	target := filepath.Join(canonicalDir, filepath.FromSlash(cleanRel))
	if !isWithinDir(canonicalDir, target) {
		writeMappedError(w, errPathEscape)
		return
	}
	linfo, err := os.Lstat(target)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "exists": false, "relPath": cleanRel})
			return
		}
		writeMappedError(w, err)
		return
	}
	if linfo.Mode()&os.ModeSymlink != 0 {
		writeMappedError(w, errPathEscape)
		return
	}
	kind := "file"
	if linfo.IsDir() {
		kind = "directory"
	}
	roomUploadReady := false
	if s.uploads != nil && kind == "file" && isRoomVideo(filepath.Base(target)) && validUploadOrigin(r.Header.Get("Origin"), s.cfg.ExtraOrigins) {
		record := uploadRecord{Root: scopeDir, Origin: r.Header.Get("Origin")}
		record.FileToken, record.Size, record.Name = EncodeRelPathToken(cleanRel), linfo.Size(), filepath.Base(target)
		if f, err := s.uploads.openFile(record); err == nil {
			roomUploadReady = true
			f.Close()
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"roomUploadReady": roomUploadReady,
		"ok":              true,
		"exists":          true,
		"kind":            kind,
		"relPath":         cleanRel,
		"name":            filepath.Base(target),
		"size":            linfo.Size(),
		"modTimeMs":       linfo.ModTime().UnixMilli(),
		"token":           EncodeRelPathToken(cleanRel),
	})
}

func (s *Server) handleCreateWrite(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Scope   string `json:"scope"`
		Name    string `json:"name"`
		RelPath string `json:"relPath"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, apiError{OK: false, Code: "invalid_json", Error: "invalid request body"})
		return
	}
	scope := strings.TrimSpace(body.Scope)
	if scope == "" {
		scope = ScopeExport
	}
	if !ValidateScope(scope) {
		writeMappedError(w, errInvalidScope)
		return
	}
	if !IsWritableScope(scope) {
		writeMappedError(w, errScopeReadOnly)
		return
	}
	scopeDir, err := s.requestScope(r, scope)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	targetRel := body.Name
	if scope == ScopeRoomAutoCut && strings.TrimSpace(body.RelPath) != "" {
		targetRel = body.RelPath
	}
	id, cleanRel, name, err := s.writes.Create(scope, scopeDir, targetRel)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"ok":      true,
		"id":      id,
		"scope":   scope,
		"relPath": cleanRel,
		"name":    name,
	})
}

func (s *Server) handleWriteChunk(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	offsetStr := r.URL.Query().Get("offset")
	offset, err := strconv.ParseInt(offsetStr, 10, 64)
	if err != nil || offset < 0 {
		writeJSON(w, http.StatusBadRequest, apiError{OK: false, Code: "invalid_offset", Error: "offset must be a non-negative integer"})
		return
	}
	written, maxEnd, err := s.writes.WriteChunk(id, offset, r.Body)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"id":      id,
		"offset":  offset,
		"written": written,
		"maxEnd":  maxEnd,
	})
}

func (s *Server) handleCommitWrite(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	res, err := s.writes.Commit(id)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	if s.uploads != nil && res.Scope == ScopeRoomAutoCut && isRoomVideo(res.Name) {
		res.RoomUploadReady = s.uploads.markCommit(r.Header.Get("Origin"), res)
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleAbortWrite(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := s.writes.Abort(id); err != nil {
		writeMappedError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": id})
}

func (s *Server) handleReadFile(w http.ResponseWriter, r *http.Request) {
	scope := strings.TrimSpace(r.URL.Query().Get("scope"))
	if scope == "" {
		scope = ScopeExport
	}
	if !ValidateScope(scope) || scope == ScopeRoomCache {
		writeMappedError(w, errInvalidScope)
		return
	}
	scopeDir, err := s.requestScope(r, scope)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	var (
		fullPath string
		name     string
		info     os.FileInfo
	)
	if scope == ScopeWatch || scope == ScopeRoomAutoCut {
		fullPath, name, info, err = ResolveScopedRelFile(scopeDir, r.PathValue("token"))
	} else {
		fullPath, name, info, err = ResolveScopedFile(scopeDir, r.PathValue("token"))
	}
	if err != nil {
		writeMappedError(w, err)
		return
	}
	f, err := openReadShared(fullPath)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	defer f.Close()
	w.Header().Set("Accept-Ranges", "bytes")
	http.ServeContent(w, r, name, info.ModTime(), f)
}

func cacheContentType(name string) string {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".webm":
		return "video/webm"
	case ".mkv":
		return "video/x-matroska"
	case ".mov":
		return "video/quicktime"
	default:
		return "video/mp4"
	}
}

func (s *Server) handleCacheStats(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.cache.Stats())
}

func (s *Server) handleCacheConfig(w http.ResponseWriter, r *http.Request) {
	var body struct {
		MaxBytes int64 `json:"maxBytes"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, apiError{OK: false, Code: "invalid_json", Error: "invalid request body"})
		return
	}
	limit, err := s.scopes.SetRoomCacheMaxBytes(body.MaxBytes)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	stats := s.cache.SetMaxBytes(limit)
	writeJSON(w, http.StatusOK, stats)
}

func (s *Server) handleCacheOpenClip(w http.ResponseWriter, r *http.Request) {
	var body struct {
		RoomID    string `json:"roomId"`
		ClipID    string `json:"clipId"`
		Name      string `json:"name"`
		Size      int64  `json:"size"`
		ChunkSize int64  `json:"chunkSize"`
		Chunks    int    `json:"chunks"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, apiError{OK: false, Code: "invalid_json", Error: "invalid request body"})
		return
	}
	res, err := s.cache.Open(body.RoomID, body.ClipID, body.Name, body.Size, body.ChunkSize, body.Chunks)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleCacheWriteChunk(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("room")
	clipID := r.PathValue("clip")
	index, err := strconv.Atoi(r.PathValue("index"))
	if err != nil || index < 0 {
		writeMappedError(w, errInvalidChunk)
		return
	}
	res, err := s.cache.WriteChunk(roomID, clipID, index, r.Body)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleCacheFinalizeClip(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("room")
	clipID := r.PathValue("clip")
	res, err := s.cache.Finalize(roomID, clipID)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleCacheReadClip(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("room")
	clipID := r.PathValue("clip")
	f, meta, release, err := s.cache.OpenForRead(roomID, clipID)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	defer release()
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("Content-Type", cacheContentType(meta.Name))
	http.ServeContent(w, r, meta.Name, meta.ModTime, f)
}

func (s *Server) handleCacheDeleteClip(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("room")
	clipID := r.PathValue("clip")
	deferred, inFlight, err := s.cache.DeleteClip(roomID, clipID)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":            true,
		"deferred":      deferred,
		"inFlightReads": inFlight,
	})
}

func (s *Server) handleCacheDeleteRoom(w http.ResponseWriter, r *http.Request) {
	roomID := r.PathValue("room")
	removed, deferred, err := s.cache.leaveRoom(roomID, r.URL.Query().Get("viewer"))
	if err != nil {
		writeMappedError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"removed":  removed,
		"deferred": deferred,
	})
}

func (s *Server) handleDeleteFile(w http.ResponseWriter, r *http.Request) {
	scope := strings.TrimSpace(r.URL.Query().Get("scope"))
	if scope == "" {
		scope = ScopeExport
	}
	if !ValidateScope(scope) || scope == ScopeRoomCache {
		writeMappedError(w, errInvalidScope)
		return
	}
	if !IsWritableScope(scope) {
		writeMappedError(w, errScopeReadOnly)
		return
	}
	scopeDir, err := s.requestScope(r, scope)
	if err != nil {
		writeMappedError(w, err)
		return
	}
	var fullPath string
	if scope == ScopeRoomAutoCut {
		rel, derr := DecodeRelPathToken(r.PathValue("token"))
		if derr != nil {
			writeMappedError(w, derr)
			return
		}
		if _, oerr := ValidateRoomAutoCutOutputPath(rel); oerr != nil {
			writeMappedError(w, oerr)
			return
		}
		fullPath, _, _, err = ResolveScopedRelFile(scopeDir, r.PathValue("token"))
	} else {
		fullPath, _, _, err = ResolveScopedFile(scopeDir, r.PathValue("token"))
	}
	if err != nil {
		writeMappedError(w, err)
		return
	}
	if err := os.Remove(fullPath); err != nil {
		writeMappedError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
