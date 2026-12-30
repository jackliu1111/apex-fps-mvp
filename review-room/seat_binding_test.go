package main

import (
	"testing"
)

func TestAssistantInvitationEntersExactlyOnceAndKeepsOwner(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	upload := startAssistantIngest(t, f, host, "")
	path := "/api/rooms/" + host.Room + "/join"
	payload := map[string]string{"name": "小林", "pass": host.Pass, "claimToken": upload.ClaimToken}
	viewer := f.post(t, path, "", payload, 201)
	f.connect(t, viewer)
	readState(t, ws, host.Member, 2, 2)
	f.post(t, path, "", payload, 409)
	claimAs(t, f, host, upload.ClaimToken, 409)
	c := registerAssistedClip(t, f, upload.admission, "A.mp4", true)
	if c.Uploader != viewer.Member {
		t.Fatal("guest upload did not retain guest identity")
	}
}
