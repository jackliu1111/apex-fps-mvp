package main

import (
	"slices"
	"testing"
	"time"
)

func TestRefreshPreservesHostWithoutClaimingSeat(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	page := f.connect(t, host)
	other := f.join(t, host, "Other")
	viewer := f.connect(t, other)
	readState(t, viewer, host.Member, 2, 2)
	path := "/api/rooms/" + host.Room + "/refresh"

	// A new document can reach HTTP before the old socket detaches.
	clipRequest(t, f, "POST", path, host.Token, nil, 409)
	page.CloseNow()
	if away := readState(t, viewer, host.Member, 1, 1); len(away.Updating) != 0 {
		t.Fatal("early request marked a live connection")
	}
	f.clock.Add(int64(10*time.Second - time.Nanosecond))
	clipRequest(t, f, "POST", path, host.Token, nil, 204)
	away := readState(t, viewer, host.Member, 1, 1)
	if !slices.Equal(away.Updating, []string{host.Member}) || away.Members[0].ID != other.Member {
		t.Fatal("missing refresh notice or seat changed")
	}
	f.clock.Add(int64(2 * time.Second))
	returned := f.connect(t, host)
	readState(t, returned, host.Member, 2, 2)
	if back := readState(t, viewer, host.Member, 2, 2); len(back.Updating) != 0 {
		t.Fatal("refresh notice survived reconnection")
	}

	// A delayed request cannot pre-authorize the next ordinary close.
	clipRequest(t, f, "POST", path, host.Token, nil, 409)
	returned.CloseNow()
	if away := readState(t, viewer, host.Member, 1, 1); len(away.Updating) != 0 {
		t.Fatal("ordinary close inherited refresh intent")
	}
	f.clock.Add(int64(10 * time.Second))
	clipRequest(t, f, "POST", path, host.Token, nil, 410)
	readState(t, viewer, other.Member, 1, 1)
	readState(t, f.connect(t, host), other.Member, 2, 2)
}

func TestRefreshRetriesKeepOriginalDeadline(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	page := f.connect(t, host)
	other := f.join(t, host, "Other")
	viewer := f.connect(t, other)
	readState(t, viewer, host.Member, 2, 2)
	page.CloseNow()
	readState(t, viewer, host.Member, 1, 1)
	path := "/api/rooms/" + host.Room + "/refresh"
	f.clock.Add(int64(3 * time.Second))
	clipRequest(t, f, "POST", path, host.Token, nil, 204)
	readState(t, viewer, host.Member, 1, 1)
	f.clock.Add(int64(26 * time.Second))
	clipRequest(t, f, "POST", path, host.Token, nil, 204)
	f.join(t, host, "Waiting")
	readState(t, viewer, host.Member, 1, 2)
	f.clock.Add(int64(time.Second))
	clipRequest(t, f, "POST", path, host.Token, nil, 401)
	if state := readState(t, viewer, other.Member, 1, 2); len(state.Updating) != 0 {
		t.Fatal("refresh survived the original 30-second deadline")
	}
	closed(t, f.connect(t, host), sessionEnded)
}

func TestRefreshFullRoomHandsOverToOnlineMember(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	page := f.connect(t, host)
	other := f.join(t, host, "Other")
	viewer := f.connect(t, other)
	for range 4 {
		f.join(t, host, "Pending")
	}
	readState(t, viewer, host.Member, 2, 6)
	page.CloseNow()
	readState(t, viewer, host.Member, 1, 5)
	path := "/api/rooms/" + host.Room
	clipRequest(t, f, "POST", path+"/refresh", host.Token, nil, 204)
	last := f.join(t, host, "Last")
	replacement := f.connect(t, last)
	readState(t, replacement, host.Member, 2, 6)
	closed(t, f.connect(t, host), roomFull)
	readState(t, replacement, other.Member, 2, 6)
	f.post(t, path+"/leave", last.Token, nil, 204)
	readState(t, f.connect(t, host), other.Member, 2, 6)
}

func TestRefreshRejectsIneligibleSessions(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	path := "/api/rooms/" + host.Room
	pending := f.join(t, host, "Pending")
	ingest := f.post(t, path+"/ingest", "", map[string]string{"name": "Workspace", "pass": host.Pass}, 201)
	readState(t, f.connect(t, ingest), host.Member, 0, 2)
	clipRequest(t, f, "POST", path+"/refresh", ingest.Token, nil, 403)
	clipRequest(t, f, "POST", path+"/refresh", pending.Token, nil, 403)
	clipRequest(t, f, "POST", path+"/refresh", f.create(t, "").Token, nil, 401)
	clipRequest(t, f, "POST", path+"/refresh", "", nil, 401)
	page := f.connect(t, host)
	readState(t, page, host.Member, 1, 2)
	f.post(t, path+"/leave", host.Token, nil, 204)
	clipRequest(t, f, "POST", path+"/refresh", host.Token, nil, 404)
}

func TestRefreshGuestRoutedToExistingSlot(t *testing.T) {
	g, f, _ := newRolloutTestGateway(t)
	if err := g.Activate("a"); err != nil {
		t.Fatal(err)
	}
	host := f.create(t, "")
	viewer := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	page := f.connect(t, guest)
	readState(t, viewer, host.Member, 2, 2)
	if err := g.Activate("b"); err != nil {
		t.Fatal(err)
	}
	page.CloseNow()
	readState(t, viewer, host.Member, 1, 1)
	clipRequest(t, f, "POST", "/api/rooms/"+host.Room+"/refresh", guest.Token, nil, 204)
	if away := readState(t, viewer, host.Member, 1, 1); !slices.Equal(away.Updating, []string{guest.Member}) {
		t.Fatal("teammates did not see the guest refreshing in the original room")
	}
	readState(t, f.connect(t, guest), host.Member, 2, 2)
}
