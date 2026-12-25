package helper

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"runtime"
	"strings"
	"sync"
)

const (
	DefaultAddr = "127.0.0.1:18794"
	Scheme      = "A"
	Version     = "0.1.0"
)

// Config controls how a local helper HTTP server listens and authenticates requests.
type Config struct {
	Addr         string
	StrictAddr   bool
	Token        string
	ExtraOrigins []string
	Version      string
}

// ScopeStatus reports whether a directory scope is configured without exposing raw paths.
type ScopeStatus struct {
	Configured bool `json:"configured"`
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
}

// Server implements the loopback local helper HTTP API.
type Server struct {
	cfg        Config
	mu         sync.RWMutex
	listenAddr string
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
	return &Server{cfg: cfg, listenAddr: cfg.Addr}, nil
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

// Listen binds to IPv4 loopback. If the requested port is in use and StrictAddr
// is false, Listen falls back to an ephemeral port on 127.0.0.1.
func (s *Server) Listen() (net.Listener, string, error) {
	ln, err := net.Listen("tcp4", s.cfg.Addr)
	if err != nil && !s.cfg.StrictAddr {
		ln, err = net.Listen("tcp4", "127.0.0.1:0")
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
	mux.HandleFunc("GET /local-api/health", s.handleHealth)
	mux.HandleFunc("POST /local-api/pair/verify", s.requireAuth(s.handlePairVerify))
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
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, X-Helper-Token, Range")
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
	if token := strings.TrimSpace(r.URL.Query().Get("token")); token != "" {
		return TokensEqual(token, s.cfg.Token)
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
	return []string{"pair-health"}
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
	}
	if authed {
		resp.Scopes = map[string]ScopeStatus{
			"watch":       {Configured: false},
			"export":      {Configured: false},
			"roomAutoCut": {Configured: false},
			"roomCache":   {Configured: false},
		}
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handlePairVerify(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, HealthResponse{
		OK:            true,
		Scheme:        Scheme,
		Version:       s.cfg.Version,
		Platform:      runtime.GOOS,
		AuthRequired:  true,
		Authenticated: true,
		Capabilities:  s.capabilities(),
	})
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

// Serve runs the HTTP server until stopped or an unrecoverable error occurs.
func Serve(ln net.Listener, h http.Handler) error {
	srv := &http.Server{Handler: h}
	err := srv.Serve(ln)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}
