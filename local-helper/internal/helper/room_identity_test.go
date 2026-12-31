package helper

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestRegisteredOwnerControlsUploads(t *testing.T) {
	f := autoTest(t)
	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer grant-")
		switch r.URL.Path {
		case "/api/rooms/room1/viewer-check":
			if auth != "A" && auth != "B" {
				w.WriteHeader(401)
				return
			}
			relayResponse(w, 200, map[string]any{"member": auth, "name": "同名", "epoch": 1})
		case "/api/rooms/fail/ingest":
			w.WriteHeader(403)
		case "/api/rooms/room1/ingest":
			relayResponse(w, 201, map[string]string{"room": "room1", "owner": auth, "token": "private_ingest", "claimToken": "private_claim"})
		case "/api/rooms/room1/clips":
			f.clip(w, r.Header.Get("Authorization")[7:])
		default:
			w.WriteHeader(204)
		}
	}))
	defer relay.Close()
	f.cfg.Pages, _ = NewLaunchPages(f.origin, relay.URL)
	f.start()
	call := func(origin, path string, payload any, want int) map[string]any {
		t.Helper()
		body, _ := json.Marshal(payload)
		res := doReq(t, f.h, "POST", "/local-api/"+path, body, map[string]string{"Origin": origin})
		if res.Code != want {
			t.Fatalf("%s returned %d want %d", path, res.Code, want)
		}
		var out map[string]any
		json.Unmarshal(res.Body.Bytes(), &out)
		return out
	}
	announce := func(member, token string, want int) map[string]any {
		t.Helper()
		return call(relay.URL, "room-viewer", map[string]string{"action": "announce", "origin": relay.URL, "roomId": "room1", "name": "同名", "member": member, "memberToken": token, "instance": member}, want)
	}
	announce("A", "grant-B", 410)
	a := announce("A", "grant-A", 200)
	b := announce("B", "grant-B", 200)
	if a["control"] == b["control"] || a["control"] == nil {
		t.Fatal("missing unique controls")
	}
	start := map[string]any{"action": "start", "generation": f.s.AutoUploadStatus().Generation, "origin": relay.URL, "roomId": "room1", "name": "同名", "viewerId": a["viewerId"], "control": b["control"]}
	call(f.origin, "auto-upload", start, 410)
	start["control"] = a["control"]
	call(f.origin, "auto-upload", start, 200)
	gen := f.s.AutoUploadStatus().Generation
	start["generation"] = gen
	start["viewerId"] = b["viewerId"]
	start["control"] = b["control"]
	call(f.origin, "auto-upload", start, 409)
	call(f.origin, "auto-upload", map[string]any{"action": "start", "origin": relay.URL, "roomId": "fail", "name": "临时", "pass": "bad", "control": testControl, "replaceControl": a["control"], "generation": gen}, 410)
	if current := f.s.AutoUploadStatus(); !current.Active || current.Member != "A" || current.Generation != gen {
		t.Fatal("failed switch dropped original owner")
	}
	stop := map[string]any{"action": "stop", "generation": gen}
	call(f.origin, "auto-upload", stop, 403)
	stop["control"] = b["control"]
	call(f.origin, "auto-upload", stop, 403)
	if f.s.AutoUploadStatus().Member != "A" {
		t.Fatal("another member stopped or replaced A")
	}
	start["replaceControl"] = a["control"]
	call(f.origin, "auto-upload", start, 200)
	swapped := f.s.AutoUploadStatus()
	if !swapped.Active || swapped.Generation == gen || swapped.Member != "B" {
		t.Fatal("authorized swap failed")
	}
	stop["generation"] = swapped.Generation
	stop["control"] = a["control"]
	call(f.origin, "auto-upload", stop, 403)
	stop["control"] = b["control"]
	call(f.origin, "auto-upload", stop, 200)
	direct := map[string]any{"origin": relay.URL, "name": "同名", "roomId": "room1", "action": "start", "generation": f.s.AutoUploadStatus().Generation, "memberToken": "grant-A"}
	call(relay.URL, "auto-upload", direct, 200)
	direct["action"] = "stop"
	direct["generation"] = f.s.AutoUploadStatus().Generation
	call(relay.URL, "auto-upload", map[string]any{"action": "stop", "generation": direct["generation"]}, 403)
	direct["memberToken"] = "grant-B"
	call(relay.URL, "auto-upload", direct, 403)
	direct["memberToken"] = "grant-A"
	call(relay.URL, "auto-upload", direct, 200)
	id := f.write(stageWriteRequest{f.key, stagePrivate, "B.mp4"}).ID
	send := func(v map[string]any) map[string]any {
		return call(f.origin, "staging/deliveries", map[string]any{"origin": relay.URL, "roomId": "room1", "name": "同名", "viewerId": v["viewerId"], "control": v["control"], "artifactId": id, "operationId": "same-op"}, 202)
	}
	x, y := send(a), send(b)
	if x["member"] != "A" || y["member"] != "B" || x["id"] == y["id"] || send(a)["id"] != x["id"] {
		t.Fatal("delivery ownership mismatch")
	}
	call(f.origin, "staging/deliveries/"+x["id"].(string), map[string]any{"action": "cancel", "control": b["control"]}, 403)
	f.start()
	res := doReq(t, f.h, "GET", autoPath, nil, map[string]string{"Origin": f.origin})
	var state struct{ RecentRooms, Viewers []roomViewer }
	if json.Unmarshal(res.Body.Bytes(), &state) != nil || len(state.RecentRooms) != 2 || len(state.Viewers) != 0 {
		t.Fatal("restart did not distinguish historical from online")
	}
	data, err := os.ReadFile(f.cfg.ConfigPath + ".rooms")
	if err != nil || strings.Contains(string(data), "grant-") || strings.Contains(string(data), a["control"].(string)) {
		t.Fatal("unsafe recent room data", err)
	}
}
