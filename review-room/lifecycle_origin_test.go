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
