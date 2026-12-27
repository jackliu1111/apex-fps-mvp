package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestOnlyOneProcessMayResumeAConfig(t *testing.T) {
	const key = "APEX_HELPER_LOCK_TEST_PATH"
	if path := os.Getenv(key); path != "" {
		file, err := lockConfig(path)
		if err != nil || file != nil {
			t.Fatalf("another helper was able to load the same queue: %v", err)
		}
		return
	}
	path := filepath.Join(t.TempDir(), "助手.json.lock")
	first, err := lockConfig(path)
	if err != nil || first == nil {
		t.Fatal("failed to claim configuration", err)
	}
	defer first.Close()
	child := exec.Command(os.Args[0], "-test.run=^TestOnlyOneProcessMayResumeAConfig$")
	child.Env = append(os.Environ(), key+"="+path)
	if output, err := child.CombinedOutput(); err != nil {
		t.Fatalf("second helper: %v %s", err, output)
	}
	if err = first.Close(); err != nil {
		t.Fatal(err)
	}
	again, err := lockConfig(path)
	if err != nil || again == nil {
		t.Fatal("failed to reacquire after exit", err)
	}
	again.Close()
}
