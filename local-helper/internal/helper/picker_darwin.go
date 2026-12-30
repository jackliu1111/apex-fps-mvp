//go:build darwin

package helper

import (
	"bytes"
	"context"
	"os/exec"
	"strings"
)

func pickDirectoryNative(ctx context.Context, prompt, _ string) (string, error) {
	if prompt == "" {
		prompt = "Choose directory"
	}
	safePrompt := strings.ReplaceAll(prompt, `"`, `\"`)
	script := `POSIX path of (choose folder with prompt "` + safePrompt + `")`
	cmd := exec.CommandContext(ctx, "osascript", "-e", script)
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
