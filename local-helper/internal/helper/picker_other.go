//go:build !windows && !darwin

package helper

import (
	"bytes"
	"context"
	"errors"
	"os/exec"
	"strings"
)

func pickDirectoryNative(ctx context.Context, prompt, _ string) (string, error) {
	if prompt == "" {
		prompt = "Choose directory"
	}
	cmd := exec.CommandContext(ctx, "zenity", "--file-selection", "--directory", "--title="+prompt)
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	if err := cmd.Run(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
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
