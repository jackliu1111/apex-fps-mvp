//go:build darwin

package helper

import (
	"bytes"
	"context"
	"os/exec"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestDarwinPickerArgsNeverInterpolatesPrompt(t *testing.T) {
	defaultArgs := darwinPickerArgs("   ")
	sepIdx := slices.Index(defaultArgs, "--")
	if sepIdx < 0 || sepIdx != len(defaultArgs)-2 {
		t.Fatalf("expected '--' immediately before single prompt arg, got %#v", defaultArgs)
	}
	if defaultArgs[sepIdx+1] != "Choose directory" {
		t.Fatalf("blank prompt = %q, want %q", defaultArgs[sepIdx+1], "Choose directory")
	}

	payloads := []string{
		`\" & (do shell script "id")`,
		`" & (do shell script "echo pwned") & "`,
		`-e`,
		`--`,
		`back\slash and "quotes"`,
		"line1\nline2",
	}

	wantPrefix := []string{
		"-e", "on run argv",
		"-e", "POSIX path of (choose folder with prompt (item 1 of argv))",
		"-e", "end run",
	}

	for _, payload := range payloads {
		args := darwinPickerArgs(payload)
		idx := slices.Index(args, "--")
		if idx < 0 || idx != len(args)-2 {
			t.Fatalf("payload %q: expected '--' before single prompt arg, got %#v", payload, args)
		}
		if !slices.Equal(args[:idx], wantPrefix) {
			t.Fatalf("payload %q: script prefix = %#v, want constant %#v", payload, args[:idx], wantPrefix)
		}
		if args[idx+1] != payload {
			t.Fatalf("payload %q: prompt arg = %q, want verbatim payload", payload, args[idx+1])
		}

		// Verify with real macOS osascript (without triggering any UI dialog) that
		// the same on-run-argv + '--' invocation treats malicious payloads strictly as data.
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		cmd := exec.CommandContext(ctx, "osascript",
			"-e", "on run argv",
			"-e", "return item 1 of argv",
			"-e", "end run",
			"--", payload,
		)
		var stdout, stderr bytes.Buffer
		cmd.Stdout = &stdout
		cmd.Stderr = &stderr
		err := cmd.Run()
		cancel()
		if err != nil {
			t.Fatalf("osascript argv probe failed for %q: err=%v stderr=%q", payload, err, stderr.String())
		}
		// osascript appends a single trailing newline to return values.
		got := strings.TrimSuffix(stdout.String(), "\n")
		if got != payload {
			t.Fatalf("osascript altered payload %q -> %q", payload, got)
		}
	}
}
