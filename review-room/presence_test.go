package main

import (
	"encoding/json"
	"slices"
	"testing"
	"time"
)

func TestHostRefreshAndLateReturn(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	hws := f.connect(t, host)
	f.join(t, host, "Pending")
	first := f.join(t, host, "First")
	viewer := f.connect(t, first)
	readState(t, viewer, host.Member, 2, 3)
	hws.CloseNow()
	readState(t, viewer, host.Member, 1, 2)
	f.clock.Add(int64(10*time.Second - time.Nanosecond))
	hws = f.connect(t, host)
	readState(t, hws, host.Member, 2, 3)
	f.clock.Add(int64(time.Second))
	sameName := f.join(t, host, "Host")
	other := f.connect(t, sameName)
	state := readState(t, other, host.Member, 3, 4)
	if state.Members[3].ID == host.Member {
		t.Fatal("same nickname claimed the host identity")
	}

	hws.CloseNow()
	readState(t, other, host.Member, 2, 3)
	f.clock.Add(int64(10 * time.Second))
	readState(t, other, first.Member, 2, 3)
	late := f.connect(t, host)
	readState(t, late, first.Member, 3, 4)

	f.post(t, "/api/rooms/"+host.Room+"/leave", first.Token, nil, 204)
	closed(t, viewer, sessionEnded)
	closed(t, f.connect(t, first), sessionEnded)
	readState(t, late, host.Member, 2, 3)
}

func TestUpdatingHostReclaimsRoleButNotSeat(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	page := f.connect(t, host)
	other := f.join(t, host, "Other")
	viewer := f.connect(t, other)
	readState(t, viewer, host.Member, 2, 2)
	if err := page.Close(4002, ""); err != nil {
		t.Fatal(err)
	}
	away := readState(t, viewer, host.Member, 1, 1)
	if !slices.Equal(away.Updating, []string{host.Member}) {
		t.Fatalf("missing update notice for the absent host: %v", away.Updating)
	}
	f.clock.Add(int64(6 * time.Second))
	returned := f.connect(t, host)
	readState(t, returned, host.Member, 2, 2)
	if state := readState(t, viewer, host.Member, 2, 2); len(state.Updating) != 0 {
		t.Fatal("returning member still marked as updating")
	}

	// Closing this new page normally must not get a second update window.
	returned.CloseNow()
	if state := readState(t, viewer, host.Member, 1, 1); len(state.Updating) != 0 {
		t.Fatal("ordinary close inherited update intent")
	}
	f.clock.Add(int64(10 * time.Second))
	readState(t, viewer, other.Member, 1, 1)
}

func TestUpdateDoesNotDisplaceAnotherMember(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	page := f.connect(t, host)
	other := f.join(t, host, "Other")
	viewer := f.connect(t, other)
	for range 4 {
		f.join(t, host, "Pending")
	}
	readState(t, viewer, host.Member, 2, 6)
	if err := page.Close(4002, ""); err != nil {
		t.Fatal(err)
	}
	readState(t, viewer, host.Member, 1, 5)
	last := f.join(t, host, "Host")
	replacement := f.connect(t, last)
	closed(t, f.connect(t, host), roomFull)
	readState(t, replacement, other.Member, 2, 6)
	f.post(t, "/api/rooms/"+host.Room+"/leave", last.Token, nil, 204)
	readState(t, f.connect(t, host), other.Member, 2, 6)
}

func TestUpdateExpiresWithReconnectWindow(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	page := f.connect(t, host)
	other := f.join(t, host, "Other")
	viewer := f.connect(t, other)
	readState(t, viewer, host.Member, 2, 2)
	if err := page.Close(4002, ""); err != nil {
		t.Fatal(err)
	}
	readState(t, viewer, host.Member, 1, 1)
	f.clock.Add(int64(29 * time.Second))
	f.join(t, host, "Waiting")
	readState(t, viewer, host.Member, 1, 2)
	f.clock.Add(int64(time.Second))
	if state := readState(t, viewer, other.Member, 1, 2); len(state.Updating) != 0 {
		t.Fatal("expired update still visible")
	}
	closed(t, f.connect(t, host), sessionEnded)
}

func TestFullRoomRechecksReturningSeatAndColor(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	hws := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	gws := f.connect(t, guest)
	var pending admission
	for range 4 {
		pending = f.join(t, host, "Pending")
	}
	readState(t, hws, host.Member, 2, 6)
	gws.CloseNow()
	readState(t, hws, host.Member, 1, 5)
	path := "/api/rooms/" + host.Room
	newSeat := f.join(t, host, "Guest")
	f.post(t, path+"/join", "", map[string]string{"name": "Extra", "pass": host.Pass}, 409)
	closed(t, f.connect(t, guest), 4003)
	clipRequest(t, f, "POST", path+"/clips", guest.Token, []byte(`{"name":"clip.mp4","width":2,"height":2,"size":8,"duration":1}`), 409)
	replacement := f.connect(t, host)
	closed(t, hws, socketReplaced)
	readState(t, replacement, host.Member, 1, 6)
	second := f.connect(t, newSeat)
	readState(t, second, host.Member, 2, 6)
	f.post(t, path+"/leave", pending.Token, nil, 204)
	returning := f.connect(t, guest)
	state := readState(t, returning, host.Member, 3, 6)
	if state.Members[1].ID != guest.Member || state.Members[5].ID != newSeat.Member {
		t.Fatal("rejoin displaced a different seat")
	}
	used := map[string]bool{}
	for _, m := range state.Members {
		if m.Color == "" || used[m.Color] {
			t.Fatal("two seats share a color after reconnect")
		}
		used[m.Color] = true
	}
}

func TestWorkspaceHandoffReusesDisconnectedSeat(t *testing.T) {
	f := setup(t, "")
	var sender workspaceAdmission
	body := clipRequest(t, f, "POST", "/api/rooms/workspace", "", []byte(`{"name":"Workspace"}`), 201)
	if err := json.Unmarshal(body, &sender); err != nil {
		t.Fatal(err)
	}
	ingest := f.connect(t, sender.admission)
	readState(t, ingest, "", 0, 0)
	former := f.join(t, sender.admission, "Former")
	viewer := f.connect(t, former)
	readState(t, viewer, former.Member, 1, 1)
	for range 5 {
		f.join(t, sender.admission, "Pending")
	}
	readState(t, ingest, former.Member, 1, 6)
	path := "/api/rooms/" + sender.Room + "/handoff"
	fields := map[string]string{"code": sender.Handoff, "attempt": "claim"}
	f.post(t, path, "", fields, 409)
	viewer.CloseNow()
	readState(t, ingest, former.Member, 0, 5)
	host := f.post(t, path, "", fields, 201)
	if replay := f.post(t, path, "", fields, 201); replay != host {
		t.Fatal("handoff replay consumed a second seat")
	}
	closed(t, f.connect(t, former), 4003)
	f.clock.Add(int64(5 * time.Second))
	hws := f.connect(t, host)
	readState(t, hws, host.Member, 1, 6)
	readState(t, ingest, host.Member, 1, 6)
	f.post(t, path, "", fields, 403)
}

func TestRapidRejoinsKeepOnlyRecentDisconnectedCredentials(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	hws := f.connect(t, host)
	observer := f.connect(t, f.join(t, host, "Observer"))
	readState(t, observer, host.Member, 2, 2)
	hws.CloseNow()
	readState(t, observer, host.Member, 1, 1)
	var first, latest admission
	for i := 0; i < 2*maxMembers+1; i++ {
		f.clock.Add(int64(time.Millisecond))
		latest = f.join(t, host, "Guest")
		if i == 0 {
			first = latest
		}
		ws := f.connect(t, latest)
		readState(t, observer, host.Member, 2, 2)
		ws.CloseNow()
		readState(t, observer, host.Member, 1, 1)
	}
	closed(t, f.connect(t, first), sessionEnded)
	readState(t, f.connect(t, host), host.Member, 2, 2)
	readState(t, f.connect(t, latest), host.Member, 3, 3)
}
