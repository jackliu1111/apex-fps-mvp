package helper

import "testing"

func TestTrayLaunchTargets(t *testing.T) {
	for _, bad := range []string{"https://evil.test/", "http://127.0.0.1@evil.test:8793/", "http://localhost:7890/?bind=1", "http://localhost:0/", "http://127.0.0.1:99999/", "http://127.0.0.2:8793/", "http://127.0.0.1:8793/#token", "http://localhost:8793/../", "http://localhost:8793/redirect", "https://112.126.89.38/?pass=abc", "file:///tmp/x"} {
		if _, err := NewLaunchPages(bad, DefaultReviewRoomURL); err == nil {
			t.Errorf("accepted workspace %q", bad)
		}
		if _, err := NewLaunchPages(DefaultWorkspaceURL, bad); err == nil {
			t.Errorf("accepted room %q", bad)
		}
	}
	for _, pair := range [][2]string{{DefaultWorkspaceURL, DefaultReviewRoomURL}, {AltWorkspaceURL, AltReviewRoomURL}, {"http://127.0.0.1:8793/", "http://localhost:18811/review/"}} {
		if _, err := NewLaunchPages(pair[0], pair[1]); err != nil {
			t.Fatal(err)
		}
	}
	preview, _ := NewLaunchPages("http://127.0.0.1:18934/", "http://127.0.0.1:18812/")
	if preview.WorkspaceURL(DefaultAddr) != "http://127.0.0.1:18934/?helper="+DefaultAddr+"&reviewRoomOrigin=http%3A%2F%2F127.0.0.1%3A18812" {
		t.Fatal("tray link lost the preview room origin")
	}
	for address, want := range map[string]string{DefaultAddr: "", "127.0.0.1:18795": "-18795"} {
		if got, err := TrayInstanceSuffix(address); err != nil || got != want {
			t.Fatalf("%q = %q, %v", address, got, err)
		}
	}
	for _, bad := range []string{"localhost:18795", "127.0.0.1:abc", "10.0.0.5:18795", "127.0.0.1:65536"} {
		if _, err := TrayInstanceSuffix(bad); err == nil {
			t.Fatalf("accepted address %q", bad)
		}
	}
}
