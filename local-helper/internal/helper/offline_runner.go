package helper

import (
	"context"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
	"time"
)

func offlineBrowser() string {
	var paths []string
	switch runtime.GOOS {
	case "windows":
		for _, dir := range []string{"ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"} {
			if base := os.Getenv(dir); filepath.IsAbs(base) {
				paths = append(paths,
					filepath.Join(base, "Microsoft", "Edge", "Application", "msedge.exe"),
					filepath.Join(base, "Google", "Chrome", "Application", "chrome.exe"))
			}
		}
	case "darwin":
		paths = []string{
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
		}
	case "linux":
		paths = []string{"/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"}
	}
	for _, path := range paths {
		if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() {
			return path
		}
	}
	return ""
}

// Each job uses an isolated, short-lived browser profile. The helper never opens
// a room, shares the user's browser profile, or passes its pairing token to it.
func (s *Server) runOfflineAnalysis(parent context.Context, in offlineInput, report func(string, int)) (offlineResult, error) {
	var empty offlineResult
	if !in.Valid() {
		return empty, errRecordingUnavailable
	}
	if previous, err := loadAnalysis(in); err == nil {
		return previous.result(), nil
	}
	browser := offlineBrowser()
	if browser == "" {
		return empty, errNoBrowser
	}
	profile, err := os.MkdirTemp("", "apex-clip-worker-")
	if err != nil {
		return empty, errBrowserProfile
	}
	defer func() {
		// A browser subprocess on Windows may briefly hold profile files open.
		for attempt := 0; os.RemoveAll(profile) != nil && attempt < 8; attempt++ {
			time.Sleep(125 * time.Millisecond)
		}
	}()
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	worker, err := newOfflineSession(ctx, in, report)
	if err != nil {
		return empty, errAnalysisStart
	}
	worker.auto = s.binding.plan(in)
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return empty, errAnalysisStart
	}
	host := ln.Addr().String()
	url := "http://" + host + "/#" + worker.key
	handler := worker.handler(host)
	var requests sync.RWMutex
	serve := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.RLock()
		defer requests.RUnlock()
		handler.ServeHTTP(w, r)
	})
	server := &http.Server{Handler: serve, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 15 * time.Second, ErrorLog: log.New(io.Discard, "", 0)}
	go server.Serve(ln)
	defer func() {
		cancel()
		server.Close()
		// A result handler can still be publishing its record after the socket closes.
		requests.Lock()
		requests.Unlock()
	}()
	cmd := exec.CommandContext(ctx, browser,
		"--headless=new", "--no-first-run", "--no-default-browser-check",
		"--disable-extensions", "--disable-sync", "--disable-background-networking",
		"--disable-component-update", "--disable-domain-reliability", "--no-proxy-server",
		"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
		"--disk-cache-size=16777216", "--user-data-dir="+profile)
	if runtime.GOOS == "darwin" {
		// A missing login keychain can block Chrome on interactive authorization before /begin.
		cmd.Args = append(cmd.Args, "--use-mock-keychain")
	}
	cmd.Args = append(cmd.Args, url)
	hideCutWindow(cmd)
	if err := cmd.Start(); err != nil {
		return empty, errBrowserStart
	}
	exit := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exit) }()
	defer func() {
		cancel()
		<-exit
	}()
	// A launch failure must not strand the queue behind an empty browser.
	timeout := time.NewTimer(90 * time.Second)
	defer timeout.Stop()
	select {
	case <-worker.started:
	case <-ctx.Done():
		return empty, ctx.Err()
	case <-exit:
		return empty, errBrowserStart
	case <-timeout.C:
		return empty, errBrowserStartTimeout
	}
	for {
		timeout.Reset(10 * time.Minute)
		select {
		case <-ctx.Done():
			return empty, ctx.Err()
		case <-exit:
			return empty, errAnalysisExit
		case <-timeout.C:
			return empty, errAnalysisTimeout
		case <-worker.activity:
			continue
		case result := <-worker.done:
			// The recording is already reviewable. A failed or cancelled cut
			// must not turn a committed analysis into a failed job.
			worker.waitForCuts(exit, timeout)
			if result.Status == "ready" || result.Status == "empty" || result.Status == "pending" {
				return result, nil
			}
			if result.Status == "recording_invalid" {
				return result, errInvalidRecording
			}
			return result, errAnalysisFailed
		}
	}
}
