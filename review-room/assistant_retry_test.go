package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestAssistantDuplicateClaimsAndUploadRateLimit(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	c := registerAssistedClip(t, f, host, "B.mp4", true)
	u := c.base + "/handoff"
	grants := make(chan ticketResponse, 8)
	t.Run("overlap", func(t *testing.T) {
		for range cap(grants) {
			t.Run("issue", func(t *testing.T) {
				t.Parallel()
				grant := c.issue(t, f, host, "same", 200)
				grants <- grant
				c.checkHandoff(t, f, grant, "/claim", c.claimBody(false), "active", true, false)
			})
		}
	})
	close(grants)
	grant := <-grants
	if !regexp.MustCompile(`^up_[A-Za-z0-9_-]{43}$`).MatchString(grant.Ticket) {
		t.Fatal("upload ticket is not distinct from a viewing token")
	}
	for other := range grants {
		if grant != other {
			t.Fatal("concurrent claim issued a second token")
		}
	}
	files, err := os.ReadDir(filepath.Join(f.root, host.Room))
	if err != nil || len(files) != 1 {
		t.Fatal("duplicate backing files", err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), clipTestTimeout)
	defer cancel()
	for {
		_, data, err := ws.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if bytes.Contains(data, []byte(grant.Ticket)) || bytes.Contains(data, []byte(host.Token)) || bytes.Contains(data, []byte(c.fingerprint)) || bytes.Contains(data, []byte(c.hashes[0])) {
			t.Fatal("room socket returned private task data")
		}
		var snap snapshot
		if err := json.Unmarshal(data, &snap); err != nil {
			t.Fatal(err)
		}
		if snap.AssistantUpload && len(snap.Clips) == 1 && snap.Clips[0].AssistantUploading {
			break
		}
	}
	clipRequest(t, f, "GET", u, host.Token, nil, 401)
	clipRequest(t, f, "POST", u+"/pause", grant.Ticket, []byte(`{}`), 400)
	clipRequest(t, f, "PUT", u+"/chunks/1", grant.Ticket, c.media, 404)
	start := time.Now()
	clipRequest(t, f, "PUT", u+"/chunks/0?rate=1048576", grant.Ticket, c.media, 204)
	if time.Since(start) < 400*time.Millisecond {
		t.Fatal("assistant bypassed relay upload throttling")
	}
	c.checkHandoff(t, f, grant, "", nil, "complete", false, true)
}

func TestAssistantCannotTakeManualOrRemovedClip(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	page := f.connect(t, host)
	readState(t, page, host.Member, 1, 1)
	c := registerAssistedClip(t, f, host, "A.mp4", true)
	base := "/api/rooms/" + host.Room + "/clips"
	manual := c
	body, _ := json.Marshal(map[string]any{"name": "A.mp4", "size": c.Size, "fingerprint": c.fingerprint, "duration": 60, "width": 320, "height": 180, "operationId": "manual"})
	var item publicClip
	if json.Unmarshal(clipRequest(t, f, "POST", base, host.Token, body, 201), &item) != nil || item.ID == "" {
		t.Fatal("manual upload did not register")
	}
	manual.base = base + "/" + item.ID
	manual.issue(t, f, host, "manual-delegate", 403)
	grant := c.issue(t, f, host, "first", 200)
	c.checkHandoff(t, f, grant, "/claim", c.claimBody(false), "active", true, false)
	sendClipCommand(t, page, map[string]any{"type": "delete_clip", "clipId": c.ID})
	readArrangement(t, page, func(s snapshot) bool { return len(s.Clips) == 1 && s.Clips[0].ID == item.ID })
	u := c.base + "/handoff"
	clipRequest(t, f, "GET", u, grant.Ticket, nil, 404)
	clipRequest(t, f, "POST", u+"/claim", grant.Ticket, c.claimBody(false), 404)
	clipRequest(t, f, "PUT", u+"/chunks/0", grant.Ticket, c.media, 404)
	c.issue(t, f, host, "late", 404)
}

func TestAssistantQuotaFailureDoesNotTakeWebSource(t *testing.T) {
	capacity := max(relayRecordingSize(t, "A.mp4"), relayRecordingSize(t, "B.mp4"))
	f := setupWithStorage(t, "", capacity, time.Hour)
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	a := registerAssistedClip(t, f, host, "A.mp4", true)
	b := registerAssistedClip(t, f, host, "B.mp4", true)
	sendClipCommand(t, ws, map[string]any{"type": "upload_sources", "clipIds": []string{a.ID, b.ID}})
	sendClipCommand(t, ws, map[string]any{"type": "media_progress", "clipId": a.ID, "progress": 1})
	readArrangement(t, ws, func(s snapshot) bool { return len(s.Clips) == 2 && s.Clips[0].Progress[host.Member] == 1 })
	first := a.issue(t, f, host, "first", 200)
	a.checkHandoff(t, f, first, "/claim", a.claimBody(true), "paused", false, false)
	second := b.issue(t, f, host, "second", 200)
	clipRequest(t, f, "POST", b.base+"/handoff/claim", second.Ticket, b.claimBody(false), 507)
	b.checkHandoff(t, f, second, "", nil, "pending", false, false)
	clipRequest(t, f, "DELETE", b.base+"/handoff", second.Ticket, nil, 204)
	a.checkHandoff(t, f, first, "", nil, "paused", false, false)
	latest := f.connect(t, host, b.ID)
	s := readState(t, latest, host.Member, 1, 1)
	if len(s.Clips) != 2 || !s.Clips[0].AssistantUploading || s.Clips[0].CloudPurged || !s.Clips[1].HasSource || !s.Clips[1].PreferDirect || s.Clips[1].Sender != host.Member {
		t.Fatal("failed handoff changed the active helper or web source")
	}
	req, _ := http.NewRequestWithContext(t.Context(), "OPTIONS", f.url+b.base+"/handoff", nil)
	req.Header.Set("Origin", "http://localhost:8793")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 204 || !bytes.Contains([]byte(resp.Header.Get("Access-Control-Allow-Methods")), []byte("DELETE")) {
		t.Fatal("web author cannot cancel the handoff")
	}
}

func TestAssistantAlreadyReadyViewersDoNotCompleteUnsentData(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	a, b := f.join(t, host, "A"), f.join(t, host, "B")
	other := f.connect(t, a)
	third := f.connect(t, b)
	readState(t, ws, host.Member, 3, 3)
	c := registerAssistedClip(t, f, host, "C.mp4", true)
	for _, viewer := range []*websocket.Conn{ws, other, third} {
		sendClipCommand(t, viewer, map[string]any{"type": "media_progress", "clipId": c.ID, "progress": 1})
	}
	readArrangement(t, other, func(s snapshot) bool {
		return len(s.Clips) == 1 && s.Clips[0].Progress[host.Member] == 1 && s.Clips[0].Progress[a.Member] == 1 && s.Clips[0].Progress[b.Member] == 1
	})
	grant := c.issue(t, f, host, "ready", 200)
	c.checkHandoff(t, f, grant, "/claim", c.claimBody(true), "paused", false, false)
	f.clock.Add(int64(2 * defaultAutoPurgeDelay))
	c.checkHandoff(t, f, grant, "/pause", []byte(`{"paused":false}`), "active", true, false)
	clipRequest(t, f, "PUT", c.base+"/handoff/chunks/0", grant.Ticket, c.media, 204)
	f.clock.Add(int64(defaultAutoPurgeDelay))
	readArrangement(t, other, func(s snapshot) bool { return len(s.Clips) == 1 && s.Clips[0].CloudPurged })
	c.checkHandoff(t, f, grant, "", nil, "complete", false, true)
}

func TestAssistantPendingRevocationKeepsWebWriter(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	peer := f.connect(t, guest)
	readState(t, ws, host.Member, 2, 2)
	c := registerAssistedClip(t, f, host, "C.mp4", false)
	sendClipCommand(t, ws, map[string]any{"type": "upload_sources", "clipIds": []string{c.ID}})
	readArrangement(t, peer, func(s snapshot) bool { return s.UploadFocus == c.ID })
	pending := c.issue(t, f, host, "pending", 200)
	clipRequest(t, f, "DELETE", c.base+"/handoff", pending.Ticket, nil, 204)
	c.issue(t, f, host, "pending", 409)
	clipRequest(t, f, "POST", c.base+"/handoff/claim", pending.Ticket, c.claimBody(false), 401)
	pending = c.issue(t, f, host, "new-attempt", 200)
	clipRequest(t, f, "PUT", c.base+"/chunks/0", host.Token, c.media, 204)
	c.checkHandoff(t, f, pending, "/claim", c.claimBody(true), "complete", false, true)
	next := registerAssistedClip(t, f, host, "B.mp4", true)
	unclaimed := next.issue(t, f, host, "left", 200)
	f.post(t, "/api/rooms/"+host.Room+"/leave", host.Token, nil, 204)
	clipRequest(t, f, "POST", next.base+"/handoff/claim", unclaimed.Ticket, next.claimBody(false), 401)
}
