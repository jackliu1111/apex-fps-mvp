package helper

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestRoomViewerAuthorizesOnlySelectedWorkspaceAndSeat(t *testing.T) {
	var admissions atomic.Int32
	var epoch atomic.Int32
	epoch.Store(1)
	room := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/rooms/room1/viewer-check", "/api/rooms/room2/viewer-check":
			relayResponse(w, 200, map[string]any{"member": "public_member", "name": "房主", "epoch": epoch.Load()})
		case "/api/rooms/room1/ingest":
			if r.Header.Get("Authorization") != "Bearer viewer_upload_only" {
				t.Error("wrong authorization")
				w.WriteHeader(403)
				return
			}
			admissions.Add(1)
			relayResponse(w, 201, map[string]string{"room": "room1", "token": "private_ingest", "claimToken": "private_claim", "owner": "public_member", "pass": "local-password"})
		default:
			w.WriteHeader(204)
		}
	}))
	defer room.Close()
	f := autoTest(t)
	f.cfg.Pages, _ = NewLaunchPages(f.origin, room.URL)
	f.start()
	const endpoint = "/local-api/room-viewer"
	call := func(origin, path string, data any, want int) map[string]any {
		t.Helper()
		method := "POST"
		if data == nil {
			method = "GET"
		}
		b, _ := json.Marshal(data)
		res := doReq(t, f.h, method, path, b, map[string]string{"Origin": origin})
		if res.Code != want {
			t.Fatalf("%s from %s: got %d, want %d", path, origin, res.Code, want)
		}
		for _, secret := range []string{"viewer_upload_only", "local-password", "private_ingest", "private_claim"} {
			if strings.Contains(res.Body.String(), secret) {
				t.Fatal("viewer credentials leaked")
			}
		}
		var out map[string]any
		if want < 400 && json.Unmarshal(res.Body.Bytes(), &out) != nil {
			t.Fatal("missing response")
		}
		return out
	}
	input := map[string]string{"action": "announce", "origin": room.URL, "basePath": "", "roomId": "room1", "member": "public_member", "memberToken": "viewer_upload_only", "name": "房主", "instance": "tab-a"}
	call(f.origin, endpoint, input, 403)
	b, _ := json.Marshal(input)
	if res := doReq(t, f.h, "POST", endpoint, b, map[string]string{"Origin": room.URL, "X-Helper-Token": ""}); res.Code != 401 {
		t.Fatal("missing helper auth")
	}
	first := call(room.URL, endpoint, input, 200)["viewerId"]
	id := call(room.URL, endpoint, input, 200)["viewerId"]
	if id != first || id == nil || id == "" {
		t.Fatal("missing viewer ID")
	}
	epoch.Add(1)
	input["control"] = testControl
	input["instance"] = "tab-b"
	registered := call(room.URL, endpoint, input, 200)
	epoch.Add(1)
	registered = call(room.URL, endpoint, input, 200)
	if registered["control"] != testControl {
		t.Fatal("initial handoff lost on same-page reconnect")
	}
	id2 := registered["viewerId"]
	epoch.Store(1)
	input["instance"] = "tab-a"
	call(room.URL, endpoint, input, 410)
	epoch.Store(3)
	input["instance"] = "tab-b"
	if id == id2 {
		t.Fatal("lost tab isolation")
	}
	input["roomId"] = "room2"
	call(room.URL, endpoint, input, 409)
	delete(input, "control")
	call(room.URL, endpoint, input, 200)
	if v := call(f.origin, autoPath, nil, 200)["viewers"].([]any); len(v) != 2 || v[0].(map[string]any)["member"] != input["member"] {
		t.Fatal(v)
	}
	outsider := "http://127.0.0.1:9032"
	if v := call(outsider, autoPath, nil, 200)["viewers"]; v != nil {
		t.Fatal("viewers visible to unrelated workspace")
	}
	input["roomId"] = "room1"
	input["instance"] = "tab-a"
	input["action"] = "forget"
	input["memberToken"] = "stale_token"
	call(room.URL, endpoint, input, 200)
	if len(call(f.origin, autoPath, nil, 200)["viewers"].([]any)) != 2 {
		t.Fatal("wrong token removed viewer")
	}
	input["memberToken"] = "viewer_upload_only"
	call(room.URL, endpoint, input, 200)
	if len(call(f.origin, autoPath, nil, 200)["viewers"].([]any)) != 2 {
		t.Fatal("late forget removed the replacement tab")
	}
	bind := map[string]any{"action": "start", "generation": f.s.AutoUploadStatus().Generation, "origin": room.URL, "basePath": "", "roomId": "room1", "name": "房主", "viewerId": id, "control": registered["control"]}
	call(f.origin, autoPath, bind, 410)
	bind["viewerId"] = id2
	call(outsider, autoPath, bind, 410)
	bind["roomId"] = "room2"
	call(f.origin, autoPath, bind, 410)
	bind["roomId"] = "room1"
	bind["basePath"] = "/review"
	call(f.origin, autoPath, bind, 410)
	bind["basePath"] = ""
	bind["pass"] = "cannot_mix"
	call(f.origin, autoPath, bind, 410)
	delete(bind, "pass")
	bind["name"] = "其他"
	call(f.origin, autoPath, bind, 410)
	bind["name"] = "房主"
	if call(f.origin, autoPath, bind, 200)["active"] != true {
		t.Fatal("inactive")
	}
	artifact := f.write(stageWriteRequest{f.key, stagePrivate, "B.mp4"})
	manual := map[string]any{"origin": room.URL, "roomId": "room1", "name": "房主", "viewerId": id2, "control": registered["control"], "artifactId": artifact.ID, "operationId": "manual"}
	call(outsider, stagingPath+"/deliveries", manual, 410)
	call(f.origin, stagingPath+"/deliveries", manual, 202)
	if admissions.Load() != 2 {
		t.Fatalf("expected a manual and automatic ingest, got %d", admissions.Load())
	}
	f.s.viewers.mu.Lock()
	for i := range f.s.viewers.seats {
		f.s.viewers.seats[i].until = time.Now().Add(-time.Second)
	}
	f.s.viewers.mu.Unlock()
	call(f.origin, stagingPath+"/deliveries", manual, 410)
	if len(call(f.origin, autoPath, nil, 200)["viewers"].([]any)) != 0 {
		t.Fatal("expired viewer still available")
	}
	input["action"] = "announce"
	call(room.URL, endpoint, input, 200)
	f.start()
	if len(call(f.origin, autoPath, nil, 200)["viewers"].([]any)) != 0 {
		t.Fatal("viewer survived restart")
	}
}
