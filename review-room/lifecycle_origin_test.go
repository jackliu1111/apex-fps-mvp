package main

import (
	"github.com/coder/websocket"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestLifecycleB6(t *testing.T) {
	s := newWorkspaceTestServer(t, "")
	ts := httptest.NewServer(s.handler())
	defer ts.Close()
	for _, o := range []string{"http://[::1]:8792", "http://www.fpslocalcut.top", "https://www.fpslocalcut.top"} {
		c, res, _ := websocket.Dial(t.Context(), "ws"+strings.TrimPrefix(ts.URL, "http")+"/api/rooms/probe/socket", &websocket.DialOptions{HTTPHeader: http.Header{"Origin": []string{o}}})
		if c != nil {
			c.CloseNow()
		}
		if (res.StatusCode == 101) != s.originAllowed(o) {
			t.Errorf("WS mismatch %s HTTPAllowed=%v WS=%d", o, s.originAllowed(o), res.StatusCode)
		}
	}
}

func TestExactOriginsAndCustomPorts(t *testing.T) {
	s := newWorkspaceTestServer(t, "")
	for _, origin := range []string{"http://localhost:8792", "http://127.0.0.1:18811", "http://[::1]:8792", "https://www.fpslocalcut.top:8443"} {
		if !s.originAllowed(origin) {
			t.Fatal(origin)
		}
	}
	s.corsOrigins = []string{"https://studio.example:8443"}
	for origin, want := range map[string]bool{"https://studio.example:8443": true, "http://studio.example:8443": false, "https://studio.example": false, "http://room.example": true, "https://room.example": false} {
		req := httptest.NewRequest("OPTIONS", "http://room.example/api/config", nil)
		req.Header.Set("Origin", origin)
		w := httptest.NewRecorder()
		s.handler().ServeHTTP(w, req)
		if (w.Code == 204) != want {
			t.Fatal(origin, w.Code)
		}
	}
}

func TestDefaultCORSOriginsIncludesPublicIPHTTPS(t *testing.T) {
	s := newWorkspaceTestServer(t, "")
	req := httptest.NewRequest(http.MethodOptions, "http://127.0.0.1:8080/api/config", nil)
	req.Header.Set("Origin", "https://112.126.89.38")
	w := httptest.NewRecorder()
	s.handler().ServeHTTP(w, req)
	if w.Code != http.StatusNoContent || w.Header().Get("Access-Control-Allow-Origin") != "https://112.126.89.38" {
		t.Fatalf("got %d ACAO=%q, want 204 with https://112.126.89.38", w.Code, w.Header().Get("Access-Control-Allow-Origin"))
	}
}

func TestUntrustedXForwardedProtoDoesNotForgeSecureCookie(t *testing.T) {
	s := newWorkspaceTestServer(t, "")
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/api/rooms", strings.NewReader(`{"name":"Host"}`))
	req.RemoteAddr = "127.0.0.1:51810"
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Forwarded-Proto", "https")
	w := httptest.NewRecorder()
	s.handler().ServeHTTP(w, req)
	if w.Code != http.StatusCreated {
		t.Fatalf("create got %d, want 201", w.Code)
	}
	cookies := w.Result().Cookies()
	if len(cookies) != 1 || cookies[0].Secure {
		t.Fatalf("untrusted proxy forged Secure cookie: %+v", cookies)
	}
}

func TestProxyAwareSameOriginHTTPS(t *testing.T) {
	cases := []struct {
		name       string
		trust      bool
		remoteAddr string
		protos     []string
		wantCode   int
	}{
		{"trusted loopback https", true, "127.0.0.1:51810", []string{"https"}, http.StatusOK},
		{"trusted ipv6 loopback HTTPS", true, "[::1]:51810", []string{"HTTPS"}, http.StatusOK},
		{"untrusted proxy", false, "127.0.0.1:51810", []string{"https"}, http.StatusForbidden},
		{"non-loopback remote", true, "203.0.113.5:51810", []string{"https"}, http.StatusForbidden},
		{"multiple proto headers", true, "127.0.0.1:51810", []string{"http", "https"}, http.StatusForbidden},
		{"http proto", true, "127.0.0.1:51810", []string{"http"}, http.StatusForbidden},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := newWorkspaceTestServer(t, "")
			s.trustLocalProxy = tc.trust
			req := httptest.NewRequest(http.MethodGet, "http://review.example.com/api/config", nil)
			req.Host = "review.example.com"
			req.RemoteAddr = tc.remoteAddr
			req.Header.Set("Origin", "https://review.example.com")
			for _, proto := range tc.protos {
				req.Header.Add("X-Forwarded-Proto", proto)
			}
			w := httptest.NewRecorder()
			s.handler().ServeHTTP(w, req)
			if w.Code != tc.wantCode {
				t.Fatalf("got %d, want %d", w.Code, tc.wantCode)
			}
			if tc.wantCode == http.StatusOK && w.Header().Get("Access-Control-Allow-Origin") != "https://review.example.com" {
				t.Fatalf("missing ACAO header: %q", w.Header().Get("Access-Control-Allow-Origin"))
			}
		})
	}

	// Trusted loopback proxy with X-Forwarded-Proto: https sets Secure cookie even on loopback Host.
	s := newWorkspaceTestServer(t, "")
	s.trustLocalProxy = true
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/api/rooms", strings.NewReader(`{"name":"Host"}`))
	req.RemoteAddr = "127.0.0.1:51810"
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Forwarded-Proto", "https")
	w := httptest.NewRecorder()
	s.handler().ServeHTTP(w, req)
	if w.Code != http.StatusCreated {
		t.Fatalf("create got %d, want 201", w.Code)
	}
	cookies := w.Result().Cookies()
	if len(cookies) != 1 || !cookies[0].Secure {
		t.Fatalf("trusted proxy missing Secure cookie: %+v", cookies)
	}
}
