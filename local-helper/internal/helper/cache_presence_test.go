package helper

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Exercise the live server handler in process, while its SSE stream is open.
type cachePresenceResponse struct {
	*httptest.ResponseRecorder
	onFlush func()
}

func (r *cachePresenceResponse) Flush() {
	r.ResponseRecorder.Flush()
	r.onFlush()
}

func TestCachePresenceProtectsStaging(t *testing.T) {
	for _, receiver := range []string{"opfs", "disk"} {
		t.Run(receiver, func(t *testing.T) {
			cfg := Config{Token: "tok-143", ConfigPath: filepath.Join(t.TempDir(), "helper.json")}
			if receiver == "disk" {
				cfg.RoomCacheDir = t.TempDir()
			}
			data, err := os.ReadFile(stageSource)
			if err != nil {
				t.Fatal(err)
			}
			watch := t.TempDir()
			if err := os.WriteFile(filepath.Join(watch, "B.mp4"), data, 0600); err != nil {
				t.Fatal(err)
			}
			open := func() *Server {
				t.Helper()
				s, err := NewServer(cfg)
				if err != nil {
					t.Fatal(err)
				}
				return s
			}
			const origin = "https://review.fpslocalcut.top"
			var artifact stageArtifact
			func() {
				s := open()
				defer s.Close()
				if _, err := s.setScope(ScopeWatch, watch); err != nil {
					t.Fatal(err)
				}
				state := s.offline.TrayStatus()
				if len(state.Jobs) != 1 || s.staging == nil {
					t.Fatalf("missing recording or private staging: %+v", state)
				}
				f := stageTest{t: t, h: s.Handler(), origin: origin, file: data}
				key := stageKey{state.Jobs[0].ID, state.WatchRevision, stageRange{1, 59}, 0, "copy"}
				artifact = f.write(stageWriteRequest{key, stagePrivate, "B.mp4"})
				// Load a completed delivery receipt on restart. No room or network
				// service is needed to exercise the helper's cache lifetime.
				receipt := deliveryView{stageKey: key, ID: artifact.ID, ArtifactID: artifact.ID,
					roomAddress: roomAddress{Origin: origin, RoomID: "room1"}, ClipID: "clip1",
					State: uploadComplete, Fingerprint: artifact.Fingerprint, CreatedAt: time.Now().UnixMilli()}
				if err := s.staging.persist(receipt.ID, ".sent", receipt); err != nil {
					t.Fatal(err)
				}
				old := time.Now().Add(-5 * time.Minute)
				if err := os.Chtimes(s.staging.path(artifact.ID, ".json"), old, old); err != nil {
					t.Fatal(err)
				}
			}()

			s := open()
			defer s.Close()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			req := httptest.NewRequestWithContext(ctx, http.MethodGet, "http://127.0.0.1:18794/local-api/cache/rooms/room1/presence/viewer", nil)
			req.Header.Set("Origin", origin)
			req.Header.Set("X-Helper-Token", cfg.Token)
			res := &cachePresenceResponse{httptest.NewRecorder(), func() {
				defer cancel()
				if s.cache.Stats().Configured != (receiver == "disk") {
					t.Fatal("presence changed the receive directory grant")
				}
				if receiver == "opfs" {
					if _, err := s.cache.Open("room1", "clip1", "B.mp4", 4, 4, 1); err != errScopeUnset {
						t.Fatalf("presence enabled disk writes: %v", err)
					}
				}
				if n := s.ClearIdleCache(); n != 0 {
					t.Fatalf("manual cleanup removed %d active clips", n)
				}
				if n := s.staging.sweep(time.Now().Add(24*time.Hour), false); n != 0 {
					t.Fatalf("automatic cleanup removed %d active clips", n)
				}
			}}
			s.Handler().ServeHTTP(res, req)
			if res.Code != http.StatusOK || !res.Flushed || res.Header().Get("Content-Type") != "text/event-stream" {
				t.Fatalf("presence HTTP %d, manual cleanup removed %d clips: %s", res.Code, s.ClearIdleCache(), res.Body.String())
			}
			path := s.staging.path(artifact.ID, ".mp4")
			if n := s.staging.sweep(time.Now().Add(9*time.Minute), false); n != 0 {
				t.Fatal("disconnect did not refresh the grace period")
			}
			(&stageTest{t: t, file: data}).assertFile(path)
			if n := s.staging.sweep(time.Now().Add(11*time.Minute), false); n != 1 {
				t.Fatalf("expired staging not reclaimed: %d", n)
			}
			if _, err := os.Stat(path); !os.IsNotExist(err) {
				t.Fatal("expired file still on disk", err)
			}
		})
	}
}
