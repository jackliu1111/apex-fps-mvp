package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

func browserRequest(t *testing.T, client *http.Client, method, url, token string, fields any, want int, out any) *http.Response {
	t.Helper()
	body, _ := json.Marshal(fields)
	req, err := http.NewRequestWithContext(t.Context(), method, url, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Room-Recover", "1")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != want {
		t.Fatalf("%s %s got %d, want %d", method, url, resp.StatusCode, want)
	}
	if out != nil {
		if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
			t.Fatal(err)
		}
	}
	return resp
}

func TestRoomIdentityRecoveryAcrossGrace(t *testing.T) {
	f := setup(t, "")
	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}
	var a, b admission
	intent := map[string]string{"name": "Jack", "attempt": randomID(24)}
	res := browserRequest(t, client, "POST", f.url+"/api/rooms", "", intent, 201, &a)
	if cookies := res.Cookies(); len(cookies) != 1 || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteStrictMode {
		t.Fatal("missing private recovery cookie")
	}
	browserRequest(t, client, "POST", f.url+"/api/rooms", "", intent, 201, &b)
	if a != b {
		t.Fatal("create retry duplicated the room")
	}
	path := "/api/rooms/" + a.Room
	page := f.connect(t, a)
	readState(t, page, a.Member, 1, 1)
	clip := addClip(t, f, a, 1, "A.mp4")
	guest := f.join(t, a, "Jack")
	peer := f.connect(t, guest)
	readState(t, peer, a.Member, 2, 2)
	page.CloseNow()
	readState(t, peer, a.Member, 1, 1)
	f.clock.Add(int64(30 * time.Minute))
	readState(t, peer, guest.Member, 1, 1)
	closed(t, f.connect(t, a), sessionEnded)
	var list struct {
		Members []struct {
			Member, Name string
			Host, Online bool
			Epoch        uint64
		}
	}
	target := f.url + path + "/recover"
	browserRequest(t, client, "GET", target, "", nil, 200, &list)
	if len(list.Members) != 1 || list.Members[0].Member != a.Member || list.Members[0].Host || list.Members[0].Online {
		t.Fatal("expected original offline identity, without host")
	}
	recover := map[string]any{"member": a.Member, "attempt": randomID(24), "epoch": list.Members[0].Epoch}
	browserRequest(t, http.DefaultClient, "POST", target, "", recover, 401, nil)
	browserRequest(t, client, "POST", target, "", recover, 201, &b)
	if a.Member != b.Member || a.Token == b.Token {
		t.Fatal("recovery did not rotate the session in place")
	}
	var retry admission
	browserRequest(t, client, "POST", target, "", recover, 201, &retry)
	if retry != b {
		t.Fatal("lost recovery response created a second session")
	}
	restored := f.connect(t, b)
	readState(t, restored, guest.Member, 2, 2)
	sendClipCommand(t, restored, map[string]any{"type": "delete_clip", "clipId": clip.ID})
	readArrangement(t, peer, func(s snapshot) bool { return len(s.Clips) == 0 })
	f.post(t, path+"/leave", a.Token, nil, 401)
	f.post(t, path+"/leave", b.Token, nil, 204)
	browserRequest(t, client, "POST", target, "", recover, 401, nil)
	f.post(t, path+"/leave", guest.Token, nil, 204)
	browserRequest(t, client, "GET", target, "", nil, 404, nil)
}

func TestRoomIdentityExitRevokesFutureUploads(t *testing.T) {
	f := setup(t, "")
	a := f.create(t, "")
	first := f.connect(t, a)
	b := f.join(t, a, "Other")
	f.connect(t, b)
	readState(t, first, a.Member, 2, 2)
	path := "/api/rooms/" + a.Room
	automatic := startAssistantIngest(t, f, a, a.Token)
	open := startAssistantIngest(t, f, a, "")
	f.post(t, path+"/leave", a.Token, nil, 204)
	clipRequest(t, f, "POST", path+"/ingest/pulse", automatic.Token, nil, 401)
	clipRequest(t, f, "POST", path+"/ingest/pulse", open.Token, nil, 204)
	pending := f.join(t, a, "Pending")
	f.post(t, path+"/leave", b.Token, nil, 204)
	closed(t, f.connect(t, pending), roomExpired)
	f.post(t, path+"/join", "", map[string]string{"name": "Jack", "pass": a.Pass}, 404)
	clipRequest(t, f, "POST", path+"/ingest/pulse", open.Token, nil, 404)
}

func TestRoomIdentityTransferRejectsStaleWindow(t *testing.T) {
	f := setup(t, "")
	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}
	a := f.create(t, "")
	ws := f.connect(t, a)
	guest := f.join(t, a, "Other")
	peer := f.connect(t, guest)
	readState(t, peer, a.Member, 2, 2)
	path := "/api/rooms/" + a.Room
	url := f.url + path
	browserRequest(t, client, "POST", url+"/remember", a.Token, nil, 204, nil)
	var original, verified viewerInfo
	browserRequest(t, client, "POST", url+"/viewer-grant", a.Token, nil, 200, &original)
	browserRequest(t, client, "POST", url+"/viewer-check", original.Grant, nil, 200, &verified)
	if original.Member != a.Member || verified.Epoch != original.Epoch || verified.Grant != "" || verified.Name != "Host" {
		t.Fatal("wrong assistant grant scope")
	}
	recover := map[string]any{"member": a.Member, "attempt": randomID(24), "epoch": original.Epoch}
	var b admission
	browserRequest(t, client, "POST", url+"/recover", "", recover, 201, &b)
	closed(t, ws, socketReplaced)
	closed(t, f.connect(t, a), sessionEnded)
	next := f.connect(t, b)
	readState(t, next, a.Member, 2, 2)
	readState(t, peer, a.Member, 2, 2)
	browserRequest(t, client, "POST", url+"/viewer-check", original.Grant, nil, 401, nil)
	browserRequest(t, client, "POST", url+"/leave", a.Token, recover, 410, nil)
	browserRequest(t, client, "POST", url+"/recover", "", recover, 410, nil)
	var grant viewerInfo
	browserRequest(t, client, "POST", url+"/viewer-grant", b.Token, nil, 200, &grant)
	if grant.Grant == original.Grant || grant.Epoch <= original.Epoch {
		t.Fatal("stale grant survived handoff")
	}
	next.CloseNow()
	readState(t, peer, a.Member, 1, 1)
	browserRequest(t, client, "POST", url+"/recover", "", recover, 410, nil)
	f.clock.Add(int64(reconnectGrace + time.Second))
	readState(t, peer, guest.Member, 1, 1)
	browserRequest(t, client, "POST", url+"/leave", "", map[string]any{"member": b.Member, "epoch": grant.Epoch}, 204, nil)
	browserRequest(t, client, "POST", url+"/recover", "", recover, 401, nil)
}

func TestRoomIdentityManualDrainOnlyRegisteredClip(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	readState(t, f.connect(t, host), host.Member, 1, 1)
	path := "/api/rooms/" + host.Room
	var ing ingestAdmission
	in := map[string]any{"name": "Other", "assistant": true, "manual": true}
	browserRequest(t, http.DefaultClient, "POST", f.url+path+"/ingest", host.Token, in, 201, &ing)
	c := registerAssistedClip(t, f, ing.admission, "B.mp4", false)
	f.post(t, path+"/leave", host.Token, nil, 204)
	f.post(t, path+"/join", "", map[string]string{"name": "Return", "pass": host.Pass}, 404)
	f.post(t, path+"/viewer-check", host.Token, nil, 404)
	f.post(t, path+"/ingest/pulse", ing.Token, nil, 404)
	clipRequest(t, f, "POST", path+"/clips", ing.Token, []byte(`{"name":"B.mp4","size":659726,"duration":60,"width":320,"height":180}`), 404)
	clipRequest(t, f, "PUT", c.base+"/chunks/0", ing.Token, c.media, 204)
	f.post(t, path+"/join", "", map[string]string{"name": "Return", "pass": host.Pass}, 404)
}

func TestRoomIdentityUploadRetryScopedToAuthor(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	first := f.connect(t, host)
	guest := f.join(t, host, "Host")
	f.connect(t, guest)
	readState(t, first, host.Member, 2, 2)
	path := "/api/rooms/" + host.Room
	original := startAssistantIngest(t, f, host, host.Token)
	c := registerAssistedClip(t, f, original.admission, "B.mp4", false)
	clipRequest(t, f, "PUT", c.base+"/chunks/0", original.Token, c.media, 204)
	f.post(t, path+"/leave", original.Token, nil, 204)
	another := startAssistantIngest(t, f, host, host.Token)
	payload := map[string]any{"name": c.Name, "size": c.Size, "width": c.Width, "height": c.Height, "duration": c.Duration, "operationId": "register-B", "fingerprint": c.fingerprint, "autoCut": c.AutoCut}
	var result publicClip
	browserRequest(t, http.DefaultClient, "POST", f.url+path+"/clips", another.Token, payload, 200, &result)
	if result.ID != c.ID || result.Uploader != host.Member {
		t.Fatal("retry should reuse original registration")
	}
	byGuest := startAssistantIngest(t, f, host, guest.Token)
	browserRequest(t, http.DefaultClient, "POST", f.url+path+"/clips", byGuest.Token, payload, 201, &result)
	if result.ID == c.ID || result.Uploader != guest.Member {
		t.Fatal("different same-named author collided with first registration")
	}
}

func TestRoomIdentityInviteFirstSocketCommitsClaim(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	upload := startAssistantIngest(t, f, host, "")
	path := "/api/rooms/" + host.Room + "/join"
	input := map[string]string{"name": "小林", "pass": host.Pass, "claimToken": upload.ClaimToken, "attempt": randomID(24)}
	pending := f.post(t, path, "", input, 201)
	if retry := f.post(t, path, "", input, 201); pending != retry {
		t.Fatal("lost response duplicated a seat")
	}
	claimAs(t, f, host, upload.ClaimToken, 409)
	input["attempt"] = randomID(24)
	f.post(t, path, "", input, 409)
	f.clock.Add(int64(reconnectGrace + time.Second))
	closed(t, f.connect(t, pending), sessionEnded)
	viewer := f.post(t, path, "", input, 201)
	readState(t, f.connect(t, viewer), host.Member, 2, 2)
	f.post(t, path, "", input, 409)
	claimAs(t, f, viewer, upload.ClaimToken, 200)
	claimAs(t, f, host, upload.ClaimToken, 409)
}

func TestRoomIdentityRecoveryWaitsForCapacity(t *testing.T) {
	f := setup(t, "")
	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}
	var a admission
	browserRequest(t, client, "POST", f.url+"/api/rooms", "", map[string]string{"name": "Jack"}, 201, &a)
	page := f.connect(t, a)
	guest := f.join(t, a, "Jack")
	view := f.connect(t, guest)
	readState(t, view, a.Member, 2, 2)
	page.CloseNow()
	readState(t, view, a.Member, 1, 1)
	f.clock.Add(int64(reconnectGrace + time.Second))
	readState(t, view, guest.Member, 1, 1)
	var last admission
	for i := 2; i <= maxMembers; i++ {
		last = f.join(t, guest, "Jack")
		readState(t, f.connect(t, last), guest.Member, i, i)
	}
	target := f.url + "/api/rooms/" + a.Room + "/recover"
	var restored admission
	browserRequest(t, client, "POST", target, "", map[string]any{"member": a.Member, "attempt": randomID(24), "epoch": 1}, 201, &restored)
	closed(t, f.connect(t, restored), roomFull)
	f.post(t, "/api/rooms/"+a.Room+"/leave", last.Token, nil, 204)
	state := readState(t, f.connect(t, restored), guest.Member, maxMembers, maxMembers)
	if state.Members[maxMembers-1].ID != a.Member {
		t.Fatal("original member could not take a newly free seat")
	}
}

func TestRoomIdentityPassiveDisconnectSurvivesOtherExits(t *testing.T) {
	f := setup(t, "")
	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}
	var a admission
	browserRequest(t, client, "POST", f.url+"/api/rooms", "", map[string]string{"name": "Jack"}, 201, &a)
	page := f.connect(t, a)
	guest := f.join(t, a, "Jack")
	peer := f.connect(t, guest)
	last := f.join(t, a, "Jack")
	readState(t, f.connect(t, last), a.Member, 3, 3)
	readState(t, peer, a.Member, 3, 3)
	path := "/api/rooms/" + a.Room
	auto := startAssistantIngest(t, f, a, a.Token)
	page.CloseNow()
	readState(t, peer, a.Member, 2, 2)
	f.clock.Add(int64(reconnectGrace + time.Second))
	readState(t, peer, guest.Member, 2, 2)
	f.post(t, path+"/leave", guest.Token, nil, 204)
	f.post(t, path+"/leave", last.Token, nil, 204)
	f.post(t, path+"/ingest/pulse", auto.Token, nil, 204)
	var restored admission
	browserRequest(t, client, "POST", f.url+path+"/recover", "", map[string]any{"member": a.Member, "attempt": randomID(24), "epoch": 1}, 201, &restored)
	state := readState(t, f.connect(t, restored), a.Member, 1, 1)
	if state.Members[0].Name != "Jack" || state.Members[0].ID != a.Member {
		t.Fatal("offline identity was mistaken for a voluntary departure")
	}
	f.post(t, path+"/leave", restored.Token, nil, 204)
	f.post(t, path+"/ingest/pulse", auto.Token, nil, 404)
	browserRequest(t, client, "GET", f.url+path+"/recover", "", nil, 404, nil)
}

func (f *fixture) connectEpoch(t *testing.T, a admission, epoch uint64, attempt string) *websocket.Conn {
	t.Helper()
	ws, _, err := websocket.Dial(t.Context(), "ws"+strings.TrimPrefix(f.url, "http")+"/api/rooms/"+a.Room+"/socket", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ws.CloseNow() })
	if err := wsjson.Write(t.Context(), ws, map[string]any{"token": a.Token, "epoch": epoch, "attempt": attempt}); err != nil {
		t.Fatal(err)
	}
	return ws
}

func TestRoomIdentitySocketEpoch(t *testing.T) {
	f := setup(t, "")
	a := f.create(t, "")
	page := f.connectEpoch(t, a, 0, randomID(24))
	readState(t, page, a.Member, 1, 1)
	closed(t, f.connectEpoch(t, a, 0, randomID(24)), socketReplaced)
	next := f.connectEpoch(t, a, 1, randomID(24))
	readState(t, next, a.Member, 1, 1)
	closed(t, page, socketReplaced)
	closed(t, f.connectEpoch(t, a, 1, randomID(24)), socketReplaced)
	var grant viewerInfo
	browserRequest(t, http.DefaultClient, "POST", f.url+"/api/rooms/"+a.Room+"/viewer-grant", a.Token, nil, 200, &grant)
	if grant.Epoch != 2 {
		t.Fatalf("stale transport changed epoch to %d", grant.Epoch)
	}
}

func TestRoomIdentityLeaveEpoch(t *testing.T) {
	f := setup(t, "")
	a := f.create(t, "")
	first := f.connect(t, a)
	readState(t, first, a.Member, 1, 1)
	second := f.connect(t, a)
	readState(t, second, a.Member, 1, 1)
	path := f.url + "/api/rooms/" + a.Room + "/leave"
	browserRequest(t, http.DefaultClient, "POST", path, a.Token, map[string]any{"member": a.Member, "epoch": 1}, 410, nil)
	browserRequest(t, http.DefaultClient, "POST", path, a.Token, map[string]any{"member": a.Member}, 410, nil)
	browserRequest(t, http.DefaultClient, "POST", path, a.Token, map[string]any{"member": a.Member, "epoch": 2}, 204, nil)
	closed(t, second, sessionEnded)
}

func TestRoomIdentityMissedSocketAck(t *testing.T) {
	f := setup(t, "")
	a := f.create(t, "")
	attempt := randomID(24)
	page := f.connectEpoch(t, a, 0, attempt)
	guest := f.join(t, a, "Peer")
	peer := f.connect(t, guest)
	readState(t, peer, a.Member, 2, 2)
	closed(t, f.connectEpoch(t, a, 0, attempt), websocket.StatusTryAgainLater)
	page.CloseNow()
	readState(t, peer, a.Member, 1, 1)
	closed(t, f.connectEpoch(t, a, 0, randomID(24)), socketReplaced)
	resumed := f.connectEpoch(t, a, 0, attempt)
	readState(t, resumed, a.Member, 2, 2)
	var grant viewerInfo
	browserRequest(t, http.DefaultClient, "POST", f.url+"/api/rooms/"+a.Room+"/viewer-grant", a.Token, nil, 200, &grant)
	if grant.Epoch != 1 {
		t.Fatalf("same attempt advanced epoch to %d", grant.Epoch)
	}
	next := f.connectEpoch(t, a, 1, randomID(24))
	readState(t, next, a.Member, 2, 2)
	closed(t, f.connectEpoch(t, a, 0, attempt), socketReplaced)
}

func TestRoomIdentityExitRevokesAutoTickets(t *testing.T) {
	for _, scenario := range []string{"member", "offline", "last"} {
		t.Run(scenario, func(t *testing.T) {
			f := setup(t, "")
			jar, _ := cookiejar.New(nil)
			client := &http.Client{Jar: jar}
			var host admission
			browserRequest(t, client, "POST", f.url+"/api/rooms", "", map[string]string{"name": "Host"}, 201, &host)
			page := f.connect(t, host)
			readState(t, page, host.Member, 1, 1)
			var peer *websocket.Conn
			want := 401
			if scenario != "last" {
				peer = f.connect(t, f.join(t, host, "Guest"))
				readState(t, peer, host.Member, 2, 2)
			} else {
				want = 404
			}
			active := registerAssistedClip(t, f, host, "A.mp4", false)
			grant := active.issue(t, f, host, "active", 200)
			active.checkHandoff(t, f, grant, "/claim", active.claimBody(false), "active", true, false)
			paused := registerAssistedClip(t, f, host, "B.mp4", false)
			other := paused.issue(t, f, host, "paused", 200)
			paused.checkHandoff(t, f, other, "/claim", paused.claimBody(true), "paused", false, false)
			path := "/api/rooms/" + host.Room + "/leave"
			if scenario == "offline" {
				page.CloseNow()
				readState(t, peer, host.Member, 1, 1)
				f.clock.Add(int64(reconnectGrace + time.Second))
				browserRequest(t, client, "POST", f.url+path, "", map[string]any{"member": host.Member, "epoch": 1}, 204, nil)
			} else {
				f.post(t, path, host.Token, nil, 204)
			}
			clipRequest(t, f, "PUT", active.base+"/handoff/chunks/0", grant.Ticket, active.media, want)
			clipRequest(t, f, "POST", paused.base+"/handoff/pause", other.Ticket, []byte(`{"paused":false}`), want)
			clipRequest(t, f, "PUT", paused.base+"/handoff/chunks/0", other.Ticket, paused.media, want)
		})
	}
}

func TestRoomIdentityStatusDoesNotRenewOrDisclose(t *testing.T) {
	f := setup(t, "")
	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}
	var a admission
	browserRequest(t, client, "POST", f.url+"/api/rooms", "", map[string]string{"name": "Jack"}, 201, &a)
	page := f.connect(t, a)
	guest := f.join(t, a, "Jack")
	peer := f.connect(t, guest)
	readState(t, peer, a.Member, 2, 2)
	path := "/api/rooms/" + a.Room
	status := func(id string, want int) {
		t.Helper()
		in, _ := json.Marshal(map[string]string{"member": id})
		res, err := http.Post(f.url+path+"/viewer-status", "application/json", bytes.NewReader(in))
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body := new(bytes.Buffer)
		if _, err := body.ReadFrom(res.Body); err != nil {
			t.Fatal(err)
		}
		if res.StatusCode != want || res.Header.Get("X-Room-Status") != "1" || res.Header.Get("Cache-Control") != "no-store" || len(res.Cookies()) > 0 || body.Len() != 0 {
			t.Fatalf("status got %d, want %d with authoritative marker, no caching, no cookies or body", res.StatusCode, want)
		}
	}
	status(a.Member, 204)
	status("Jack", 410)
	status("", 400)
	page.CloseNow()
	readState(t, peer, a.Member, 1, 1)
	f.clock.Add(int64(reconnectGrace - time.Second))
	status(a.Member, 204)
	f.clock.Add(int64(2 * time.Second))
	status(a.Member, 204)
	closed(t, f.connect(t, a), sessionEnded)
	browserRequest(t, client, "POST", f.url+path+"/leave", "", map[string]any{"member": a.Member, "epoch": 1}, 204, nil)
	status(a.Member, 410)
	status(guest.Member, 204)
	f.post(t, path+"/leave", guest.Token, nil, 204)
	status(guest.Member, 404)
}

func TestRoomIdentityRejectsProtocolDowngrade(t *testing.T) {
	f := setup(t, "")
	a := f.create(t, "")
	page := f.connectEpoch(t, a, 0, "")
	readState(t, page, a.Member, 1, 1)
	path := "/api/rooms/" + a.Room + "/leave"
	t.Run("missing socket epoch", func(t *testing.T) {
		closed(t, f.connect(t, a), socketReplaced)
	})
	t.Run("bare token leave", func(t *testing.T) {
		f.post(t, path, a.Token, nil, 410)
	})
	browserRequest(t, http.DefaultClient, "POST", f.url+path, a.Token, map[string]any{"member": a.Member, "epoch": 1}, 204, nil)
	closed(t, page, sessionEnded)
}

func TestAdmissionCyclingDoesNotSaturateGlobalAdmissions(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	s := &server{rooms: map[string]*room{}, root: t.TempDir(), now: func() time.Time { return now }}
	handler := s.handler()
	doJSON := func(method, path, token string, body any, want int) admission {
		t.Helper()
		var buf bytes.Buffer
		if body != nil {
			if err := json.NewEncoder(&buf).Encode(body); err != nil {
				t.Fatal(err)
			}
		}
		req, err := http.NewRequestWithContext(t.Context(), method, "http://127.0.0.1:8080"+path, &buf)
		if err != nil {
			t.Fatal(err)
		}
		req.RemoteAddr = "127.0.0.1:50000"
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("%s %s: got %d (%s), want %d", method, path, w.Code, w.Body.String(), want)
		}
		var out admission
		if want == http.StatusCreated {
			if err := json.NewDecoder(w.Body).Decode(&out); err != nil {
				t.Fatal(err)
			}
		}
		return out
	}

	hostAttempt := randomID(24)
	host := doJSON(http.MethodPost, "/api/rooms", "", map[string]string{
		"name": "Host", "attempt": hostAttempt,
	}, http.StatusCreated)
	// Keep the room alive with a connected host while a guest cycles join+leave.
	s.mu.Lock()
	r := s.rooms[host.Room]
	hostMember := r.seat(host.Member)
	hostMember.peer = &peer{updates: make(chan any, 32), ended: make(chan websocket.StatusCode, 1)}
	hostMember.everConnected = true
	r.identities[host.Member].connected = true
	s.mu.Unlock()

	joinPath := "/api/rooms/" + host.Room + "/join"
	leavePath := "/api/rooms/" + host.Room + "/leave"
	for i := 0; i < 5000; i++ {
		guest := doJSON(http.MethodPost, joinPath, "", map[string]string{
			"name":    "Guest",
			"pass":    host.Pass,
			"attempt": randomID(24),
		}, http.StatusCreated)
		doJSON(http.MethodPost, leavePath, guest.Token, nil, http.StatusNoContent)
	}

	// Unrelated room creation and join with distinct attempts must still succeed.
	other := doJSON(http.MethodPost, "/api/rooms", "", map[string]string{
		"name": "OtherHost", "attempt": randomID(24),
	}, http.StatusCreated)
	doJSON(http.MethodPost, "/api/rooms/"+other.Room+"/join", "", map[string]string{
		"name": "OtherGuest", "pass": other.Pass, "attempt": randomID(24),
	}, http.StatusCreated)

	// Replaying a live connected member's attempt still returns 409 instead of creating a duplicate room.
	doJSON(http.MethodPost, "/api/rooms", "", map[string]string{
		"name": "Host", "attempt": hostAttempt,
	}, http.StatusConflict)

	s.mu.Lock()
	if got := len(s.admissions); got > 4 {
		s.mu.Unlock()
		t.Fatalf("s.admissions leaked departed seats: len=%d", got)
	}
	// Overflow pruning: stale/expired entries at maxAdmissionWindows must be reclaimed instead of returning 429.
	for i := 0; i < maxAdmissionWindows; i++ {
		s.admissions[admissionAttempt{room: "gone", nonce: randomID(24)}] = pendingAdmission{
			room: "gone", id: "gone", expires: now.Add(time.Minute),
		}
	}
	s.mu.Unlock()

	doJSON(http.MethodPost, "/api/rooms/"+other.Room+"/join", "", map[string]string{
		"name": "AfterPrune", "pass": other.Pass, "attempt": randomID(24),
	}, http.StatusCreated)
}
