package rollout

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestGatewayRefusesUnsafeRoutes(t *testing.T) {
	state := filepath.Join(t.TempDir(), "active")
	if err := os.WriteFile(state, []byte("a\n"), 0600); err != nil {
		t.Fatal(err)
	}
	const local = "127.0.0.1:42001"
	for _, bad := range []string{"0.0.0.0:8888", "localhost:8080", "http://127.0.0.1:80", local, "[::ffff:127.0.0.1]:42001", "127.0.0.1:0"} {
		if _, err := NewGateway(local, bad, state, false); err == nil {
			t.Fatalf("accepted invalid upstream %q", bad)
		}
	}
	seen := make(chan *http.Request, 8)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.Clone(t.Context())
		w.WriteHeader(204)
	}))
	t.Cleanup(srv.Close)
	for _, trust := range []bool{false, true} {
		g, err := NewGateway(srv.Listener.Addr().String(), local, state, trust)
		if err != nil {
			t.Fatal(err)
		}
		for _, url := range []string{StatusPath, "/api/rooms/b/../workspace", "/api/rooms/babcdefghijklmno%2Fjoin", "/api/rooms/xabcdefghijklmno/join"} {
			w := httptest.NewRecorder()
			g.ServeHTTP(w, httptest.NewRequest("GET", url, nil))
			if w.Code != 404 {
				t.Fatalf("unexpected route %s got %d", url, w.Code)
			}
		}
		req := httptest.NewRequest("GET", "/api/version", nil)
		req.RemoteAddr, req.Host = "127.0.0.1:51810", "review.example"
		req.Header.Set("Origin", "https://review.example")
		req.Header.Set("Connection", "Origin")
		req.Header.Set(StatusHeader, "1")
		req.Header.Set("X-Forwarded-For", "1.2.3.4")
		req.Header.Set("X-Forwarded-Port", "99")
		req.Header.Set("X-Forwarded-Proto", "https")
		req.Header.Set("X-Real-IP", "192.0.2.1")
		w := httptest.NewRecorder()
		g.ServeHTTP(w, req)
		if w.Code != http.StatusNoContent {
			t.Fatal(w.Code)
		}
		got := <-seen
		if got.Host != req.Host || got.Header.Get("Origin") != req.Header.Get("Origin") {
			t.Fatal("origin check would not reach the backend")
		}
		for _, h := range []string{StatusHeader, "X-Forwarded-For", "X-Forwarded-Port"} {
			if got.Header.Get(h) != "" {
				t.Errorf("forwarded %s", h)
			}
		}
		if (got.Header.Get("X-Real-IP") == "192.0.2.1") != trust {
			t.Fatal("proxy trust mismatch")
		}
		if (got.Header.Get("X-Forwarded-Proto") == "https") != trust {
			t.Fatalf("X-Forwarded-Proto trust mismatch (trust=%v): got %q", trust, got.Header.Get("X-Forwarded-Proto"))
		}
		if trust {
			// Non-loopback remote and invalid protocol values must never forward X-Forwarded-Proto.
			for _, tc := range []struct{ remote, proto string }{
				{"203.0.113.5:51810", "https"},
				{"127.0.0.1:51810", "javascript"},
			} {
				badReq := httptest.NewRequest("GET", "/api/version", nil)
				badReq.RemoteAddr, badReq.Host = tc.remote, "review.example"
				badReq.Header.Set("X-Forwarded-Proto", tc.proto)
				rw := httptest.NewRecorder()
				g.ServeHTTP(rw, badReq)
				if rw.Code != http.StatusNoContent {
					t.Fatal(rw.Code)
				}
				if forwarded := (<-seen).Header.Get("X-Forwarded-Proto"); forwarded != "" {
					t.Fatalf("unexpectedly forwarded X-Forwarded-Proto=%q for %+v", forwarded, tc)
				}
			}
		}
	}
}

func TestUnhealthyOrIncompatibleSwitchIsAtomic(t *testing.T) {
	state := filepath.Join(t.TempDir(), "active")
	current := Status{Version: Version{Slot: "a", Web: "web-a", Service: "service-a", Protocol: "1"}, State: state}
	start := func(code int, body any) string {
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(code)
			json.NewEncoder(w).Encode(body)
		}))
		t.Cleanup(s.Close)
		return s.Listener.Addr().String()
	}
	a := start(200, current)
	if err := os.WriteFile(state, []byte("a\n"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, change := range []string{"protocol", "upstream", "state", "unavailable", "missing-counts"} {
		next := current
		next.Slot = "b"
		code := 200
		switch change {
		case "protocol":
			next.Protocol = "2"
		case "upstream":
			next.Slot = "a"
		case "state":
			next.State = state + ".other"
		case "unavailable":
			code = 503
		}
		var body any = next
		if change == "missing-counts" {
			body = map[string]string{"slot": "b", "web": "web-b", "service": "service-b", "protocol": "1", "state": state}
		}
		g, err := NewGateway(a, start(code, body), state, false)
		if err != nil {
			t.Fatal(err)
		}
		if g.Activate("b") == nil {
			t.Fatalf("ignored invalid %s", change)
		}
		if got, err := Active(state); err != nil || got != "a" {
			t.Fatalf("active slot changed after failed %s", change)
		}
	}
}

func TestActivateWritesReadableStateFileMode0644(t *testing.T) {
	state := filepath.Join(t.TempDir(), "active")
	start := func(slot string) string {
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			json.NewEncoder(w).Encode(Status{
				Version: Version{Slot: slot, Web: "web-" + slot, Service: "service-" + slot, Protocol: "1"},
				State:   state,
			})
		}))
		t.Cleanup(s.Close)
		return s.Listener.Addr().String()
	}
	g, err := NewGateway(start("a"), start("b"), state, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, slot := range []string{"a", "b"} {
		if slot == "b" {
			if err := os.Chmod(state, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		if err := g.Activate(slot); err != nil {
			t.Fatalf("Activate(%s): %v", slot, err)
		}
		info, err := os.Stat(state)
		if err != nil {
			t.Fatal(err)
		}
		if runtime.GOOS != "windows" {
			if got := info.Mode().Perm(); got != 0o644 {
				t.Fatalf("Activate(%s) state mode = %04o, want 0644", slot, got)
			}
		}
	}
}
