package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestRoomSpoolReclaimsCrashFilesWithoutTouchingOtherStorage(t *testing.T) {
	parent := t.TempDir()
	unrelated := filepath.Join(parent, "other-service.part")
	if err := os.WriteFile(unrelated, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	crash := exec.Command(os.Args[0], "-test.run=^TestAbruptRoomSpoolExit$")
	crash.Env = append(os.Environ(), "REVIEW_ROOM_TEST_SPOOL="+parent, "GORACE=atexit_sleep_ms=0")
	if output, err := crash.CombinedOutput(); err != nil {
		t.Fatalf("could not stage previous instance storage: %v: %s", err, output)
	}
	root, closeSpool, err := openRoomSpool(parent)
	if err != nil {
		t.Fatal(err)
	}
	defer closeSpool()
	if files, err := os.ReadDir(root); err != nil || len(files) != 0 {
		t.Fatalf("restarted room spool contains old files: %v, %v", files, err)
	}
	if got, err := os.ReadFile(unrelated); err != nil || string(got) != "keep" {
		t.Fatalf("other service affected by restart: %q, %v", got, err)
	}
	if _, closeSecond, err := openRoomSpool(parent); err == nil {
		closeSecond()
		t.Fatal("second server entered the same room spool")
	}
}

func TestRoomSpoolRequiresAnOwnershipMarkerBeforeCleaning(t *testing.T) {
	parent := t.TempDir()
	unrelated := filepath.Join(parent, fmt.Sprintf("apex-review-room-%d", os.Getuid()), "rooms")
	if err := os.MkdirAll(unrelated, 0700); err != nil {
		t.Fatal(err)
	}
	if _, closeSpool, err := openRoomSpool(parent); err == nil {
		closeSpool()
		t.Fatal("unmarked populated spool was adopted")
	}
	if _, err := os.Stat(unrelated); errors.Is(err, os.ErrNotExist) {
		t.Fatal("unmarked data was removed")
	}
}

func TestAbruptRoomSpoolExit(t *testing.T) {
	parent := os.Getenv("REVIEW_ROOM_TEST_SPOOL")
	if parent == "" {
		return
	}
	root, _, err := openRoomSpool(parent)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "abandoned.part"), []byte("stale"), 0600); err != nil {
		t.Fatal(err)
	}
	// Bypass registered cleanup, as a process death would.
	os.Exit(0)
}
