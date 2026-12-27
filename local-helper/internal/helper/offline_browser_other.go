//go:build !windows

package helper

import "os/exec"

func hideCutWindow(*exec.Cmd) {}
