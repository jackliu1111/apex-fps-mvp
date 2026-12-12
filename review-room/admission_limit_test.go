package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestAdmissionLimitCreate(t *testing.T) {
	t.Setenv("REVIEW_ROOM_TRUST_LOCAL_PROXY", "")
	now := time.Unix(0, 0)
	s := &server{rooms: map[string]*room{}, root: t.TempDir(), key: "secret", now: func() time.Time { return now }}
	handler := s.handler()
	create := func(remote, key string, status int, retry string) {
		t.Helper()
		req := httptest.NewRequest("POST", "/api/rooms", strings.NewReader(fmt.Sprintf(`{"name":"Host","key":%q}`, key)))
		req.RemoteAddr = remote
		req.Header.Set("X-Forwarded-For", "198.51.100.8")
		req.Header.Set("X-Real-IP", "198.51.100.9")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != status || w.Header().Get("Retry-After") != retry {
			t.Fatalf("got %d Retry-After %q, want %d %q", w.Code, w.Header().Get("Retry-After"), status, retry)
		}
	}
	for i := 0; i < 9; i++ {
		create("192.0.2.1:1234", "bad", 403, "")
	}
	create("192.0.2.1:1234", "secret", 201, "")
	create("192.0.2.1:1235", "secret", 429, "60")
	create("[::ffff:192.0.2.1]:1236", "bad", 429, "60")
	create("192.0.2.2:1234", "secret", 201, "")
	now = now.Add(60*time.Second - time.Millisecond)
	create("192.0.2.1:1234", "bad", 429, "1")
	now = now.Add(time.Millisecond)
	create("192.0.2.1:1234", "secret", 201, "")
	if len(s.rooms) != 3 {
		t.Fatalf("unexpected room count: %d", len(s.rooms))
	}
}

func TestAdmissionLimitPasscode(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	sock := f.connect(t, host)
	readState(t, sock, host.Member, 1, 1)
	other := f.create(t, "")
	path := "/api/rooms/" + host.Room + "/join"
	guess := func(pass string, status int) {
		t.Helper()
		f.post(t, path, "", map[string]string{"name": "Guest", "pass": pass}, status)
	}
	for i := 0; i < 9; i++ {
		guess("bad", 403)
	}
	for i := 1; i < maxMembers; i++ {
		guess(host.Pass, 201)
	}
	guess(host.Pass, 409)
	guess("bad", 403)
	guess("bad", 429)
	guess(host.Pass, 429)
	f.join(t, other, "Another")
	replacement := f.connect(t, host)
	readState(t, replacement, host.Member, 1, maxMembers)
	f.clock.Add(int64(time.Minute))
	guess(host.Pass, 201)
}

func TestAdmissionLimitProxy(t *testing.T) {
	for _, tc := range []struct {
		name, trust, remote string
		want                int
	}{
		{"direct", "", "127.0.0.1:1234", 429},
		{"external", "1", "203.0.113.2:1234", 429},
		{"local proxy", "1", "127.0.0.1:1234", 201},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("REVIEW_ROOM_TRUST_LOCAL_PROXY", tc.trust)
			s := &server{rooms: map[string]*room{}, root: t.TempDir(), now: time.Now}
			handler := s.handler()
			for i := 0; i <= 10; i++ {
				req := httptest.NewRequest(http.MethodPost, "/api/rooms", strings.NewReader(`{"name":"Host"}`))
				req.RemoteAddr = tc.remote
				req.Header.Set("X-Real-IP", fmt.Sprintf("192.0.2.%d", i+1))
				req.Header.Set("X-Forwarded-For", fmt.Sprintf("203.0.113.%d", i+1))
				w := httptest.NewRecorder()
				handler.ServeHTTP(w, req)
				want := 201
				if i == 10 {
					want = tc.want
				}
				if w.Code != want {
					t.Fatalf("attempt %d got %d, want %d", i+1, w.Code, want)
				}
			}
		})
	}
}

func TestAdmissionLimitBoundedState(t *testing.T) {
	now := time.Unix(0, 0)
	var w admissionWindows
	for i := 0; i < maxAdmissionWindows+2; i++ {
		w.record(admissionKey{room: fmt.Sprint(i)}, now)
	}
	if len(w.counters) != maxAdmissionWindows || len(w.order) != maxAdmissionWindows || w.order[0].room != "2" {
		t.Fatalf("expected bounded FIFO, got %d counters and %d entries", len(w.counters), len(w.order))
	}
	w.record(admissionKey{room: "2"}, now.Add(time.Minute))
	if len(w.order) != 1 || len(w.counters) != 1 || w.counters[w.order[0]].attempts != 1 {
		t.Fatal("expired counters were not reclaimed on next admission")
	}
}

func TestAdmissionLimitSource(t *testing.T) {
	t.Setenv("REVIEW_ROOM_TRUST_LOCAL_PROXY", "1")
	for _, tc := range []struct {
		values []string
		want   string
	}{
		{nil, "127.0.0.1"},
		{[]string{"192.0.2.1, 192.0.2.2"}, "127.0.0.1"},
		{[]string{"192.0.2.1", "192.0.2.2"}, "127.0.0.1"},
		{[]string{"2001:db8:1:2::3"}, "2001:db8:1:2::"},
		{[]string{"::ffff:192.0.2.1"}, "192.0.2.1"},
	} {
		req := httptest.NewRequest("POST", "/api/rooms", nil)
		req.RemoteAddr = "127.0.0.1:1234"
		req.Header.Set("X-Forwarded-For", "203.0.113.3")
		for _, value := range tc.values {
			req.Header.Add("X-Real-IP", value)
		}
		if got := admissionSource(req).String(); got != tc.want {
			t.Errorf("source with %q = %s, want %s", tc.values, got, tc.want)
		}
	}
}
