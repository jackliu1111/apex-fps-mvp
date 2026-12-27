package helper

import (
	"os/exec"
	"syscall"
)

func hideCutWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
}
