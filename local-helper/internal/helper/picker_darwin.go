//go:build darwin

package helper

import (
	"bytes"
	"context"
	"os/exec"
	"strings"
)

func darwinPickerArgs(prompt string) []string {
	if strings.TrimSpace(prompt) == "" {
		prompt = "Choose directory"
	}
	return []string{
		"-e", "on run argv",
		"-e", "POSIX path of (choose folder with prompt (item 1 of argv))",
		"-e", "end run",
		"--", prompt,
	}
}

func pickDirectoryNative(ctx context.Context, prompt, _ string) (string, error) {
	cmd := exec.CommandContext(ctx, "osascript", darwinPickerArgs(prompt)...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		if strings.Contains(stderr.String(), "-128") {
			return "", errPickerCancelled
		}
		return "", err
	}
	selected := strings.TrimSpace(stdout.String())
	if selected == "" {
		return "", errPickerCancelled
	}
	return selected, nil
}
