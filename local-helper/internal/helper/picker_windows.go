//go:build windows

package helper

import (
	"bytes"
	"context"
	"errors"
	"os/exec"
	"strings"
)

func pickDirectoryNative(ctx context.Context, prompt string) (string, error) {
	if prompt == "" {
		prompt = "选择目录"
	}
	safePrompt := strings.ReplaceAll(prompt, "'", "''")
	script := `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = '` + safePrompt + `'
$dlg.UseDescriptionForTitle = $true
$dlg.ShowNewFolderButton = $true
$res = $dlg.ShowDialog()
if ($res -eq [System.Windows.Forms.DialogResult]::OK) {
  Write-Output $dlg.SelectedPath
} else {
  exit 2
}
`
	cmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-STA", "-Command", script)
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	err := cmd.Run()
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == 2 {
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
