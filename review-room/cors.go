package main

import (
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strings"
)

var defaultCORSOrigins = []string{
	"https://www.fpslocalcut.top",
	"https://review.fpslocalcut.top", "https://www.fpslocalcut.top:8443",
	"https://112.126.89.38",
	"http://127.0.0.1:*",
	"http://localhost:*",
	"http://[::1]:*",
}

func parseCORSOrigins(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return slices.Clone(defaultCORSOrigins)
	}
	var out []string
	for _, item := range strings.Split(raw, ",") {
		item = strings.TrimRight(strings.TrimSpace(item), "/")
		if item == "" || slices.Contains(out, item) {
			continue
		}
		out = append(out, item)
	}
	return out
}

func (s *server) corsPatterns() []string {
	if len(s.corsOrigins) == 0 {
		return defaultCORSOrigins
	}
	return s.corsOrigins
}

func originMatches(origin, pattern string) bool {
	if strings.EqualFold(origin, pattern) {
		return true
	}
	if !strings.HasSuffix(pattern, ":*") {
		return false
	}
	base := strings.TrimSuffix(pattern, ":*")
	parsedOrigin, err1 := url.Parse(origin)
	parsedBase, err2 := url.Parse(base)
	if err1 != nil || err2 != nil || parsedOrigin.Scheme == "" || parsedOrigin.Host == "" || parsedOrigin.User != nil || parsedOrigin.Path != "" || parsedOrigin.RawQuery != "" || parsedOrigin.Fragment != "" {
		return false
	}
	return strings.EqualFold(parsedOrigin.Scheme, parsedBase.Scheme) &&
		strings.EqualFold(parsedOrigin.Hostname(), parsedBase.Hostname())
}

func (s *server) originAllowed(origin string) bool {
	if origin == "" {
		return false
	}
	for _, pattern := range s.corsPatterns() {
		if originMatches(origin, pattern) {
			return true
		}
	}
	return false
}

func (s *server) requestIsHTTPS(r *http.Request) bool {
	if r.TLS != nil {
		return true
	}
	if !s.trustLocalProxy {
		return false
	}
	peer, err := netip.ParseAddrPort(r.RemoteAddr)
	if err != nil || peer.Addr().Zone() != "" || !peer.Addr().Unmap().IsLoopback() {
		return false
	}
	values := r.Header.Values("X-Forwarded-Proto")
	return len(values) == 1 && strings.EqualFold(strings.TrimSpace(values[0]), "https")
}

func (s *server) requestOriginAllowed(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	scheme := "http"
	if s.requestIsHTTPS(r) {
		scheme = "https"
	}
	return strings.EqualFold(origin, scheme+"://"+r.Host) || s.originAllowed(origin)
}

func (s *server) withCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/") {
			next.ServeHTTP(w, r)
			return
		}
		origin := r.Header.Get("Origin")
		w.Header().Add("Vary", "Origin")
		allowed := origin != "" && s.requestOriginAllowed(r)
		if origin != "" && !allowed {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if allowed {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Clip-Generation")
			w.Header().Set("Access-Control-Max-Age", "600")
		}
		if r.Method == http.MethodOptions {
			if origin != "" && !allowed {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}
