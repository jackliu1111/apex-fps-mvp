package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/jackliu1111/apex-fps-mvp/local-helper/internal/helper"
)

func main() {
	addr := flag.String("addr", helper.DefaultAddr, "IPv4 loopback listen address (127.0.0.1:<port>)")
	strictAddr := flag.Bool("strict-addr", false, "Fail instead of falling back to an ephemeral port if --addr is busy")
	token := flag.String("token", "", "Session token (random 256-bit token generated if omitted)")
	configPath := flag.String("config", "", "Optional path to persisted helper config JSON")
	exportDir := flag.String("export-dir", "", "Optional preconfigured export output directory")
	watchDir := flag.String("watch-dir", "", "Optional preconfigured read-only watch directory")
	roomAutoCutDir := flag.String("room-auto-cut-dir", "", "Optional preconfigured room auto-cut root directory")
	roomCacheDir := flag.String("room-cache-dir", "", "Optional preconfigured review-room media cache directory")
	roomCacheMaxMB := flag.Int64("room-cache-max-mb", 0, "Optional review-room media cache capacity limit in MiB (default 8192)")
	openTarget := flag.String("open", "none", "Optional page to launch: none, room, workspace, landing, alt-room, alt-workspace, or an allowlisted URL")
	tray := flag.Bool("tray", false, "Also enable the system tray for a custom helper port")
	workspaceURL := flag.String("workspace-url", helper.DefaultWorkspaceURL, "Workspace entry point (product or loopback)")
	roomURL := flag.String("room-url", helper.DefaultReviewRoomURL, "Room entry point (product or loopback)")
	noTray := flag.Bool("no-tray", false, "Disable native system tray and single-instance wake-up")
	printJSON := flag.Bool("print-json", false, "Emit a single JSON startup summary line to stdout")
	allowLoopbackOrigins := flag.Bool("allow-loopback-origins", false, "Allow any loopback origin (127.0.0.1/localhost) to auto-pair")
	flag.Parse()

	pages, err := helper.NewLaunchPages(*workspaceURL, *roomURL)
	if err != nil {
		log.Fatal(err)
	}
	suffix, err := helper.TrayInstanceSuffix(*addr)
	if err != nil {
		log.Fatal(err)
	}
	envNoTray := strings.TrimSpace(os.Getenv("APEX_HELPER_NO_TRAY")) == "1"
	useTray := !*noTray && !*printJSON && !envNoTray && (*tray || *addr == helper.DefaultAddr)
	if useTray {
		activated, release := helper.TryActivateExistingInstance(suffix)
		if activated {
			return
		}
		defer release()
	}
	if *configPath == "" {
		*configPath = helper.DefaultConfigPath()
	}
	if err := helper.ValidateWatchLocation(*watchDir, *configPath); err != nil {
		log.Fatal("录像监听目录与助手配置目录必须分开，请检查目录及访问权限。")
	}
	// Acquire ownership before NewServer can resume any saved work. The
	// listening port can change, so it cannot guard the on-disk queues.
	if *configPath != "" {
		if err := os.MkdirAll(filepath.Dir(*configPath), 0700); err != nil {
			log.Fatal("无法打开助手设置目录，请检查写入权限。")
		}
		lock, err := lockConfig(*configPath + ".lock")
		if err != nil {
			log.Fatal("无法锁定助手设置，请检查目录权限或磁盘空间。")
		}
		if lock == nil {
			fmt.Fprintln(os.Stderr, "桌面助手已在运行，请直接在复盘页连接。")
			return
		}
		defer lock.Close()
	}

	var cacheMaxBytes int64
	if *roomCacheMaxMB > 0 {
		cacheMaxBytes = *roomCacheMaxMB * 1024 * 1024
	}

	baseCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ctx, stopSignals := signal.NotifyContext(baseCtx, os.Interrupt, syscall.SIGTERM)
	defer stopSignals()

	srv, err := helper.NewServer(helper.Config{
		Addr:                   *addr,
		StrictAddr:             *strictAddr,
		Token:                  *token,
		AllowAnyLoopbackOrigin: *allowLoopbackOrigins || *printJSON,
		Pages:                  pages,
		ConfigPath:             *configPath,
		ExportDir:              *exportDir,
		WatchDir:               *watchDir,
		RoomAutoCutDir:         *roomAutoCutDir,
		RoomCacheDir:           *roomCacheDir,
		RoomCacheMaxBytes:      cacheMaxBytes,
		OnShutdown:             cancel,
	})
	if err != nil {
		log.Fatalf("init local helper: %v", err)
	}
	ln, actualAddr, err := srv.Listen()
	if err != nil {
		log.Fatalf("listen failed: %v", err)
	}

	if *printJSON {
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
			"ok":           true,
			"addr":         actualAddr,
			"token":        srv.Token(),
			"version":      helper.Version,
			"roomUrl":      *roomURL,
			"workspaceUrl": *workspaceURL,
		})
	} else {
		fmt.Printf("Apex Desktop Helper v%s (Scheme %s)\n", helper.Version, helper.Scheme)
		fmt.Printf("已在后台运行 (%s)。请在复盘房的「桌面助手」中连接。\n", actualAddr)
	}

	httpServer := &http.Server{
		Handler:           srv.Handler(),
		BaseContext:       func(net.Listener) context.Context { return ctx },
		ReadHeaderTimeout: 5 * time.Second,
	}

	serverErrCh := make(chan error, 1)
	go func() {
		if err := httpServer.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			serverErrCh <- err
			cancel()
		}
		close(serverErrCh)
	}()

	if target := strings.TrimSpace(*openTarget); target != "" && !strings.EqualFold(target, "none") {
		var launchURL string
		switch strings.ToLower(target) {
		case "landing", "home":
			launchURL = helper.DefaultLandingURL
		case "alt-landing", "domain-landing":
			launchURL = helper.AltLandingURL
		case "workspace":
			launchURL = pages.WorkspaceURL(actualAddr)
		case "room":
			launchURL = pages.RoomURL(actualAddr)
		case "alt-workspace", "domain-workspace":
			launchURL = helper.AltWorkspaceURL + "?helper=" + actualAddr
		case "alt-room", "domain-room":
			launchURL = helper.AltReviewRoomURL + "?helper=" + actualAddr
		default:
			if helper.AllowedOrigin(target, nil) {
				launchURL = target
			}
		}
		if launchURL != "" {
			if err := helper.OpenBrowser(launchURL); err != nil {
				log.Printf("open browser failed: %v", err)
			}
		}
	}

	// AppKit can exit the process as soon as its termination callback returns.
	// Close the listener and queues there as well as on signal or API shutdown.
	shutdown := sync.OnceFunc(func() {
		cancel()
		shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer shutdownCancel()
		_ = httpServer.Shutdown(shutdownCtx)
		srv.Close()
	})
	if useTray {
		if err := helper.RunTray(ctx, helper.TrayOptions{
			Server: srv, Pages: pages, InstanceSuffix: suffix, Open: helper.OpenBrowser, OnQuit: shutdown,
		}); err != nil {
			log.Printf("无法启动助手菜单: %v", err)
		}
	} else {
		<-ctx.Done()
	}

	shutdown()
	if srvErr := <-serverErrCh; srvErr != nil {
		log.Fatalf("server error: %v", srvErr)
	}
}
