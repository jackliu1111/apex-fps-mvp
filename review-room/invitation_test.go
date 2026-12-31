package main

import (
	"encoding/json"
	"net/http"
	"testing"
)

func TestInvitationRequiresLiveViewerInSameRoom(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	path := "/api/rooms/" + host.Room + "/invitation"
	other := f.create(t, "")
	clipRequest(t, f, "GET", path, other.Token, nil, http.StatusUnauthorized)
	ing := startAssistantIngest(t, f, host, "")
	clipRequest(t, f, "GET", path, ing.Token, nil, http.StatusForbidden)
	viewer := f.join(t, host, "普通成员")
	clipRequest(t, f, "GET", path, viewer.Token, nil, http.StatusConflict)
	f.connect(t, viewer)
	readState(t, ws, host.Member, 2, 2)
	for _, seat := range []admission{host, viewer} {
		req, _ := http.NewRequest("GET", f.url+path, nil)
		req.Header.Set("Authorization", "Bearer "+seat.Token)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		var data map[string]string
		err = json.NewDecoder(res.Body).Decode(&data)
		res.Body.Close()
		if err != nil || res.StatusCode != 200 || res.Header.Get("Cache-Control") != "no-store" ||
			len(data) != 2 || data["pass"] != host.Pass || data["invite"] != host.Invite {
			t.Fatal("viewer could not recover an uncached invitation")
		}
	}
}

func TestViewerGrantCanOnlyStartAnIngestInItsOwnRoom(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	readState(t, f.connect(t, host), host.Member, 1, 1)
	path := "/api/rooms/" + host.Room
	var auth struct{ Grant string }
	if json.Unmarshal(clipRequest(t, f, "POST", path+"/viewer-grant", host.Token, nil, 200), &auth) != nil || auth.Grant == "" || auth.Grant == host.Token {
		t.Fatal("missing scoped grant")
	}
	clipRequest(t, f, "GET", path+"/invitation", auth.Grant, nil, 401)
	clipRequest(t, f, "POST", "/api/rooms/"+f.create(t, "").Room+"/ingest", auth.Grant, []byte(`{"name":"A","assistant":true}`), 401)
	ing := startAssistantIngest(t, f, host, auth.Grant)
	if ing.Owner != host.Member || ing.Pass != "" {
		t.Fatal("viewer grant must identify the seat without disclosing the pass")
	}
	clipRequest(t, f, "POST", path+"/viewer-grant", ing.Token, nil, 403)
	guest := f.join(t, host, "Observer")
	readState(t, f.connect(t, guest), host.Member, 2, 2)
	clipRequest(t, f, "POST", path+"/leave", host.Token, nil, 204)
	clipRequest(t, f, "POST", path+"/ingest", auth.Grant, []byte(`{"name":"A","assistant":true}`), 401)
}
