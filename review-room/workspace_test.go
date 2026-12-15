package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

func newWorkspaceTestServer(t *testing.T, key string) *server {
	t.Helper()
	limits, err := newStorageLimits(0)
	if err != nil {
		t.Fatal(err)
	}
	return &server{
		limits: limits,
		root:   t.TempDir(),
		key:    key,
		rooms:  map[string]*room{},
		now:    time.Now,
	}
}

func testFingerprint(data []byte) string {
	chunkHash := sha256.Sum256(data)
	final := sha256.Sum256(chunkHash[:])
	return hex.EncodeToString(final[:])
}

func TestCORSAndWSOrigins(t *testing.T) {
	s := newWorkspaceTestServer(t, "")
	ts := httptest.NewServer(s.handler())
	defer ts.Close()

	// Preflight from allowed prod origin
	req, _ := http.NewRequest(http.MethodOptions, ts.URL+"/api/rooms/workspace", nil)
	req.Header.Set("Origin", "https://www.fpslocalcut.top")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("expected 204 for allowed preflight, got %d", resp.StatusCode)
	}
	if got := resp.Header.Get("Access-Control-Allow-Origin"); got != "https://www.fpslocalcut.top" {
		t.Fatalf("unexpected ACAO: %q", got)
	}

	// Preflight from disallowed origin
	req2, _ := http.NewRequest(http.MethodOptions, ts.URL+"/api/rooms/workspace", nil)
	req2.Header.Set("Origin", "https://evil.example.com")
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for disallowed preflight, got %d", resp2.StatusCode)
	}
	if got := resp2.Header.Get("Access-Control-Allow-Origin"); got != "" {
		t.Fatalf("expected empty ACAO for disallowed origin, got %q", got)
	}

	// Loopback wildcard port allowed
	req3, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/config", nil)
	req3.Header.Set("Origin", "http://127.0.0.1:8792")
	resp3, err := http.DefaultClient.Do(req3)
	if err != nil {
		t.Fatal(err)
	}
	resp3.Body.Close()
	if got := resp3.Header.Get("Access-Control-Allow-Origin"); got != "http://127.0.0.1:8792" {
		t.Fatalf("expected loopback ACAO, got %q", got)
	}
}

func TestWorkspaceCreateHandoffAndNonSeatIngest(t *testing.T) {
	now := time.Date(2026, 12, 15, 14, 0, 0, 0, time.UTC)
	s := newWorkspaceTestServer(t, "")
	s.now = func() time.Time { return now }
	ts := httptest.NewServer(s.handler())
	defer ts.Close()

	// 1. Create room from workspace
	res, err := http.Post(ts.URL+"/api/rooms/workspace", "application/json", strings.NewReader(`{"name":"Alice"}`))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusCreated {
		t.Fatalf("workspace create status %d", res.StatusCode)
	}
	var created workspaceAdmission
	if err := json.NewDecoder(res.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	if created.Handoff == "" || !strings.Contains(created.HandoffURL, "#handoff=") {
		t.Fatal("missing handoff token or URL")
	}

	// 2. Connect ingest WebSocket from cross-origin loopback
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/rooms/" + created.Room + "/socket"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ingConn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Origin": []string{"http://127.0.0.1:8792"}},
	})
	if err != nil {
		t.Fatalf("ingest dial failed: %v", err)
	}
	defer ingConn.CloseNow()
	if err := wsjson.Write(ctx, ingConn, map[string]any{"token": created.Token, "mediaDeltas": true}); err != nil {
		t.Fatal(err)
	}
	var snap snapshot
	if err := wsjson.Read(ctx, ingConn, &snap); err != nil {
		t.Fatal(err)
	}
	if len(snap.Members) != 0 {
		t.Fatalf("ingest must not occupy viewing seats, got %d members", len(snap.Members))
	}

	// 3. Register a clip via ingest and announce source
	payload := bytes.Repeat([]byte("A"), chunkBytes+1)
	fp := testFingerprint(payload)
	regBody, _ := json.Marshal(map[string]any{
		"name": "clip-1.mp4", "size": len(payload), "duration": 5.0,
		"width": 1920, "height": 1080, "preferDirect": true, "fingerprint": fp,
	})
	regReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/rooms/"+created.Room+"/clips", bytes.NewReader(regBody))
	regReq.Header.Set("Authorization", "Bearer "+created.Token)
	regReq.Header.Set("Content-Type", "application/json")
	regResp, err := http.DefaultClient.Do(regReq)
	if err != nil {
		t.Fatal(err)
	}
	var clip1 publicClip
	json.NewDecoder(regResp.Body).Decode(&clip1)
	regResp.Body.Close()
	if regResp.StatusCode != http.StatusCreated {
		t.Fatalf("register clip failed: %d", regResp.StatusCode)
	}
	if clip1.PreferDirect {
		t.Fatalf("workspace ingest clip must force relay (preferDirect=false)")
	}
	if clip1.UploaderName != "Alice" {
		t.Fatalf("expected uploaderName Alice, got %q", clip1.UploaderName)
	}
	if err := wsjson.Write(ctx, ingConn, map[string]any{"type": "upload_sources", "clipIds": []string{clip1.ID}}); err != nil {
		t.Fatal(err)
	}

	// Drain until uploadFocus grants clip1
	for {
		var msg snapshot
		if err := wsjson.Read(ctx, ingConn, &msg); err != nil {
			t.Fatal(err)
		}
		if msg.UploadFocus == clip1.ID {
			break
		}
	}

	// 4. Redeem one-time host handoff BEFORE uploading chunk: must NOT break ingest upload!
	handResp, err := http.Post(ts.URL+"/api/rooms/"+created.Room+"/handoff", "application/json",
		strings.NewReader(`{"code":"`+created.Handoff+`"}`))
	if err != nil {
		t.Fatal(err)
	}
	var hostAdm admission
	json.NewDecoder(handResp.Body).Decode(&hostAdm)
	handResp.Body.Close()
	if handResp.StatusCode != http.StatusCreated {
		t.Fatalf("handoff claim failed: %d", handResp.StatusCode)
	}
	// Second redemption must fail (one-time)
	handResp2, _ := http.Post(ts.URL+"/api/rooms/"+created.Room+"/handoff", "application/json",
		strings.NewReader(`{"code":"`+created.Handoff+`"}`))
	handResp2.Body.Close()
	if handResp2.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on reused handoff code, got %d", handResp2.StatusCode)
	}

	viewer, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer viewer.CloseNow()
	if err := wsjson.Write(ctx, viewer, map[string]any{"token": hostAdm.Token, "sourceClipIds": []string{}, "p2p": false}); err != nil {
		t.Fatal(err)
	}
	var claimed snapshot
	if err := wsjson.Read(ctx, viewer, &claimed); err != nil {
		t.Fatal(err)
	}
	if claimed.UploadFocus != clip1.ID || !claimed.Clips[0].HasSource || claimed.Clips[0].Sender != created.Member {
		t.Fatal("viewer displaced ingest")
	}

	// 5. Upload chunk via still-alive ingest socket AFTER host claimed seat!
	putReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/rooms/"+created.Room+"/clips/"+clip1.ID+"/chunks/0", bytes.NewReader(payload[:chunkBytes]))
	putReq.Header.Set("Authorization", "Bearer "+created.Token)
	putResp, err := http.DefaultClient.Do(putReq)
	if err != nil {
		t.Fatal(err)
	}
	putResp.Body.Close()
	if putResp.StatusCode != http.StatusNoContent {
		t.Fatalf("ingest chunk upload after handoff failed: %d", putResp.StatusCode)
	}

	path := ts.URL + "/api/rooms/" + created.Room + "/clips/" + clip1.ID + "/chunks/"
	get, _ := http.NewRequest("GET", path+"0", nil)
	get.Header.Set("Authorization", "Bearer "+hostAdm.Token)
	resp, err := http.DefaultClient.Do(get)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatal("viewer cannot preload during upload", resp.StatusCode)
	}
	last, _ := http.NewRequest("PUT", path+"1", bytes.NewReader(payload[chunkBytes:]))
	last.Header.Set("Authorization", "Bearer "+created.Token)
	tail, err := http.DefaultClient.Do(last)
	if err != nil {
		t.Fatal(err)
	}
	tail.Body.Close()
	if tail.StatusCode != 204 {
		t.Fatal("lost second grant", tail.StatusCode)
	}
	// Verify host owns clip1 and room has 1 member
	s.mu.Lock()
	r := s.rooms[created.Room]
	if r.host != hostAdm.Member || r.clips[0].Uploader != hostAdm.Member {
		s.mu.Unlock()
		t.Fatalf("expected host %s to own clip1, got host=%s uploader=%s", hostAdm.Member, r.host, r.clips[0].Uploader)
	}
	s.mu.Unlock()

	// 6. Fill all 6 viewing seats, then verify a SECOND workspace ingest still succeeds!
	for i := 0; i < 5; i++ {
		jResp, err := http.Post(ts.URL+"/api/rooms/"+created.Room+"/join", "application/json",
			strings.NewReader(`{"name":"Mate","pass":"`+created.Pass+`"}`))
		if err != nil {
			t.Fatal(err)
		}
		jResp.Body.Close()
		if jResp.StatusCode != http.StatusCreated {
			t.Fatalf("join %d failed: %d", i, jResp.StatusCode)
		}
	}
	ing2Resp, err := http.Post(ts.URL+"/api/rooms/"+created.Room+"/ingest", "application/json",
		strings.NewReader(`{"name":"MateWorkspace","pass":"`+created.Pass+`"}`))
	if err != nil {
		t.Fatal(err)
	}
	ing2Resp.Body.Close()
	if ing2Resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected ingest into full 6-seat room to succeed, got %d", ing2Resp.StatusCode)
	}
}

func TestDownloadChunkRateLimit(t *testing.T) {
	s := newWorkspaceTestServer(t, "")
	ts := httptest.NewServer(s.handler())
	defer ts.Close()

	// Create room, connect uploader & downloader
	res, _ := http.Post(ts.URL+"/api/rooms", "application/json", strings.NewReader(`{"name":"Alice"}`))
	var alice admission
	json.NewDecoder(res.Body).Decode(&alice)
	res.Body.Close()

	res2, _ := http.Post(ts.URL+"/api/rooms/"+alice.Room+"/join", "application/json",
		strings.NewReader(`{"name":"Bob","pass":"`+alice.Pass+`"}`))
	var bob admission
	json.NewDecoder(res2.Body).Decode(&bob)
	res2.Body.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/rooms/" + alice.Room + "/socket"
	aConn, _, _ := websocket.Dial(ctx, wsURL, nil)
	defer aConn.CloseNow()
	bConn, _, _ := websocket.Dial(ctx, wsURL, nil)
	defer bConn.CloseNow()
	wsjson.Write(ctx, aConn, map[string]any{"token": alice.Token, "mediaDeltas": true, "p2p": false})
	wsjson.Write(ctx, bConn, map[string]any{"token": bob.Token, "mediaDeltas": true, "p2p": false})
	// Wait for both sockets to complete authentication before HTTP clip registration.
	for {
		var initA snapshot
		if err := wsjson.Read(ctx, aConn, &initA); err != nil {
			t.Fatal(err)
		}
		if len(initA.Members) >= 1 {
			break
		}
	}
	for {
		var initB snapshot
		if err := wsjson.Read(ctx, bConn, &initB); err != nil {
			t.Fatal(err)
		}
		if len(initB.Members) == 2 {
			break
		}
	}

	// Register and upload a 192 KiB clip
	payload := bytes.Repeat([]byte("R"), 192*1024)
	regBody, _ := json.Marshal(map[string]any{
		"name": "rate.mp4", "size": len(payload), "duration": 2.0,
		"width": 1280, "height": 720, "preferDirect": false,
	})
	regReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/rooms/"+alice.Room+"/clips", bytes.NewReader(regBody))
	regReq.Header.Set("Authorization", "Bearer "+alice.Token)
	regReq.Header.Set("Content-Type", "application/json")
	regResp, _ := http.DefaultClient.Do(regReq)
	var clip publicClip
	json.NewDecoder(regResp.Body).Decode(&clip)
	regResp.Body.Close()
	if regResp.StatusCode != http.StatusCreated {
		t.Fatalf("register failed: %d", regResp.StatusCode)
	}

	// Wait for uploadFocus then upload chunk 0
	for {
		var msg snapshot
		if err := wsjson.Read(ctx, aConn, &msg); err != nil {
			t.Fatal(err)
		}
		if msg.UploadFocus == clip.ID {
			break
		}
	}
	putReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/rooms/"+alice.Room+"/clips/"+clip.ID+"/chunks/0", bytes.NewReader(payload))
	putReq.Header.Set("Authorization", "Bearer "+alice.Token)
	putResp, _ := http.DefaultClient.Do(putReq)
	putResp.Body.Close()
	if putResp.StatusCode != http.StatusNoContent {
		t.Fatalf("put chunk failed: %d", putResp.StatusCode)
	}

	// Wait for downloadFocus AND ready chunk on Bob
	for {
		var raw map[string]any
		if err := wsjson.Read(ctx, bConn, &raw); err != nil {
			t.Fatal(err)
		}
		if raw["downloadFocus"] == clip.ID {
			if clipsList, ok := raw["clips"].([]any); ok && len(clipsList) > 0 {
				if firstClip, ok := clipsList[0].(map[string]any); ok {
					if readyList, ok := firstClip["ready"].([]any); ok && len(readyList) > 0 && readyList[0] == true {
						break
					}
				}
			}
		}
	}

	// Download 192 KiB at 512 KiB/s (~375ms expected, minus 32 KiB initial burst -> >= 250ms)
	start := time.Now()
	dlReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/rooms/"+alice.Room+"/clips/"+clip.ID+"/chunks/0?rate=524288", nil)
	dlReq.Header.Set("Authorization", "Bearer "+bob.Token)
	dlResp, err := http.DefaultClient.Do(dlReq)
	if err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(dlResp.Body)
	dlResp.Body.Close()
	elapsed := time.Since(start)
	if err != nil || dlResp.StatusCode != http.StatusOK {
		t.Fatalf("download failed: status=%d err=%v", dlResp.StatusCode, err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("payload mismatch: got %d bytes", len(got))
	}
	if elapsed < 200*time.Millisecond {
		t.Fatalf("expected rate-limited download to take >=200ms, took %v", elapsed)
	}
}

func TestAutoPurgeLazyP2PAndCrossMemberFingerprintRestore(t *testing.T) {
	now := time.Date(2026, 12, 15, 15, 0, 0, 0, time.UTC)
	s := newWorkspaceTestServer(t, "")
	var elapsed atomic.Int64
	s.now = func() time.Time { return now.Add(time.Duration(elapsed.Load())) }
	s.autoPurgeDelay = 5 * time.Second
	ts := httptest.NewServer(s.handler())
	defer ts.Close()

	// 1. Alice creates room & connects
	res, _ := http.Post(ts.URL+"/api/rooms", "application/json", strings.NewReader(`{"name":"Alice"}`))
	var alice admission
	json.NewDecoder(res.Body).Decode(&alice)
	res.Body.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/rooms/" + alice.Room + "/socket"
	aConn, _, _ := websocket.Dial(ctx, wsURL, nil)
	defer aConn.CloseNow()
	wsjson.Write(ctx, aConn, map[string]any{"token": alice.Token, "mediaDeltas": true, "p2p": true})
	var initSnap snapshot
	wsjson.Read(ctx, aConn, &initSnap)

	// 2. Lazy P2P reservation: preferDirect=true consumes 0 server storage until relay PUT
	p2pBody, _ := json.Marshal(map[string]any{
		"name": "p2p.mp4", "size": 10000, "duration": 3.0, "width": 1280, "height": 720, "preferDirect": true,
	})
	p2pReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/rooms/"+alice.Room+"/clips", bytes.NewReader(p2pBody))
	p2pReq.Header.Set("Authorization", "Bearer "+alice.Token)
	p2pReq.Header.Set("Content-Type", "application/json")
	p2pResp, _ := http.DefaultClient.Do(p2pReq)
	p2pResp.Body.Close()
	if p2pResp.StatusCode != http.StatusCreated {
		t.Fatalf("p2p register failed: %d", p2pResp.StatusCode)
	}
	s.mu.Lock()
	if s.storageBytes != 0 {
		s.mu.Unlock()
		t.Fatalf("expected lazy P2P storage reservation to be 0, got %d", s.storageBytes)
	}
	s.mu.Unlock()

	// 3. Register relay clip with fingerprint & upload chunk 0
	payload := bytes.Repeat([]byte("Z"), 64*1024)
	fp := testFingerprint(payload)
	regBody, _ := json.Marshal(map[string]any{
		"name": "relay.mp4", "size": len(payload), "duration": 4.0,
		"width": 1920, "height": 1080, "preferDirect": false, "fingerprint": fp,
	})
	regReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/rooms/"+alice.Room+"/clips", bytes.NewReader(regBody))
	regReq.Header.Set("Authorization", "Bearer "+alice.Token)
	regReq.Header.Set("Content-Type", "application/json")
	regResp, _ := http.DefaultClient.Do(regReq)
	var clip publicClip
	json.NewDecoder(regResp.Body).Decode(&clip)
	regResp.Body.Close()
	wsjson.Write(ctx, aConn, map[string]any{"type": "upload_sources", "clipIds": []string{clip.ID}})
	wsjson.Write(ctx, aConn, map[string]any{"type": "media_progress", "clipId": clip.ID, "progress": 1})
	for {
		var raw map[string]any
		wsjson.Read(ctx, aConn, &raw)
		if raw["uploadFocus"] == clip.ID {
			break
		}
	}
	putReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/rooms/"+alice.Room+"/clips/"+clip.ID+"/chunks/0", bytes.NewReader(payload))
	putReq.Header.Set("Authorization", "Bearer "+alice.Token)
	putResp, _ := http.DefaultClient.Do(putReq)
	putResp.Body.Close()
	if putResp.StatusCode != http.StatusNoContent {
		t.Fatalf("upload chunk 0 failed: %d", putResp.StatusCode)
	}

	// 4. 1-person room must NEVER auto-purge even after 10s
	elapsed.Add(int64(10 * time.Second))
	s.sweep()
	s.mu.Lock()
	if s.storageBytes != int64(len(payload)) {
		s.mu.Unlock()
		t.Fatalf("1-person room must not auto-purge, storage=%d", s.storageBytes)
	}
	s.mu.Unlock()

	// 5. Bob joins and reaches progress=1 -> after 5s debounce, server backing file auto-purges while clip stays in playlist!
	resB, _ := http.Post(ts.URL+"/api/rooms/"+alice.Room+"/join", "application/json",
		strings.NewReader(`{"name":"Bob","pass":"`+alice.Pass+`"}`))
	var bob admission
	json.NewDecoder(resB.Body).Decode(&bob)
	resB.Body.Close()
	bConn, _, _ := websocket.Dial(ctx, wsURL, nil)
	defer bConn.CloseNow()
	wsjson.Write(ctx, bConn, map[string]any{"token": bob.Token, "mediaDeltas": true, "p2p": false})
	var snapB snapshot
	wsjson.Read(ctx, bConn, &snapB)
	wsjson.Write(ctx, bConn, map[string]any{"type": "media_progress", "clipId": clip.ID, "progress": 1})
	for {
		var msg json.RawMessage
		if err := wsjson.Read(ctx, bConn, &msg); err != nil {
			t.Fatal(err)
		}
		s.mu.Lock()
		ready := !s.rooms[alice.Room].clip(clip.ID).purgeAt.IsZero()
		s.mu.Unlock()
		if ready {
			break
		}
	}

	// Before 5s debounce -> still present
	elapsed.Add(int64(3 * time.Second))
	s.sweep()
	s.mu.Lock()
	if s.storageBytes != int64(len(payload)) {
		s.mu.Unlock()
		t.Fatalf("auto-purge fired before 5s debounce")
	}
	s.mu.Unlock()

	// After 5s debounce -> auto-purged! Storage freed to 0, clip entry preserved with CloudPurged=true
	elapsed.Add(int64(3 * time.Second))
	s.sweep()
	s.mu.Lock()
	r := s.rooms[alice.Room]
	c := r.clip(clip.ID)
	if s.storageBytes != 0 || c == nil || !c.CloudPurged || c.file != nil {
		s.mu.Unlock()
		t.Fatalf("expected auto-purge to free storage and keep clip entry: storage=%d purged=%v", s.storageBytes, c != nil && c.CloudPurged)
	}
	s.mu.Unlock()

	// 6. Charlie joins late; Bob (NOT original uploader Alice!) restores via fingerprint -> Charlie downloads!
	resC, _ := http.Post(ts.URL+"/api/rooms/"+alice.Room+"/join", "application/json",
		strings.NewReader(`{"name":"Charlie","pass":"`+alice.Pass+`"}`))
	var charlie admission
	json.NewDecoder(resC.Body).Decode(&charlie)
	resC.Body.Close()
	cConn, _, _ := websocket.Dial(ctx, wsURL, nil)
	defer cConn.CloseNow()
	wsjson.Write(ctx, cConn, map[string]any{"token": charlie.Token, "mediaDeltas": true, "p2p": false})
	var snapC snapshot
	wsjson.Read(ctx, cConn, &snapC)

	// Wrong fingerprint must be rejected with 409
	badRestoreReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/rooms/"+alice.Room+"/clips/"+clip.ID+"/restore",
		strings.NewReader(`{"fingerprint":"`+strings.Repeat("0", 64)+`"}`))
	badRestoreReq.Header.Set("Authorization", "Bearer "+bob.Token)
	badRestoreReq.Header.Set("Content-Type", "application/json")
	badRestoreResp, _ := http.DefaultClient.Do(badRestoreReq)
	badRestoreResp.Body.Close()
	if badRestoreResp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 for mismatched fingerprint restore, got %d", badRestoreResp.StatusCode)
	}

	// Correct fingerprint from Bob succeeds and increments CloudGen
	restoreReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/rooms/"+alice.Room+"/clips/"+clip.ID+"/restore",
		strings.NewReader(`{"fingerprint":"`+fp+`"}`))
	restoreReq.Header.Set("Authorization", "Bearer "+bob.Token)
	restoreReq.Header.Set("Content-Type", "application/json")
	restoreResp, _ := http.DefaultClient.Do(restoreReq)
	var restored publicClip
	json.NewDecoder(restoreResp.Body).Decode(&restored)
	restoreResp.Body.Close()
	if restoreResp.StatusCode != http.StatusOK || restored.CloudPurged || restored.CloudGen <= clip.CloudGen {
		t.Fatalf("restore failed: status=%d clip=%+v", restoreResp.StatusCode, restored)
	}

	// Bob uploads restored chunk 0
	put2Req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/rooms/"+alice.Room+"/clips/"+clip.ID+"/chunks/0", bytes.NewReader(payload))
	put2Req.Header.Set("Authorization", "Bearer "+bob.Token)
	put2Resp, _ := http.DefaultClient.Do(put2Req)
	put2Resp.Body.Close()
	if put2Resp.StatusCode != http.StatusNoContent {
		t.Fatalf("restorer Bob upload chunk 0 failed: %d", put2Resp.StatusCode)
	}

	// Wait for Charlie to get downloadFocus on restored clip, then download chunk 0
	for {
		var raw map[string]any
		if err := wsjson.Read(ctx, cConn, &raw); err != nil {
			t.Fatal(err)
		}
		if raw["downloadFocus"] == clip.ID {
			break
		}
	}
	dlReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/rooms/"+alice.Room+"/clips/"+clip.ID+"/chunks/0", nil)
	dlReq.Header.Set("Authorization", "Bearer "+charlie.Token)
	dlResp, err := http.DefaultClient.Do(dlReq)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := io.ReadAll(dlResp.Body)
	dlResp.Body.Close()
	if dlResp.StatusCode != http.StatusOK || !bytes.Equal(got, payload) {
		t.Fatalf("Charlie download of restored clip failed: status=%d bytes=%d", dlResp.StatusCode, len(got))
	}
}
