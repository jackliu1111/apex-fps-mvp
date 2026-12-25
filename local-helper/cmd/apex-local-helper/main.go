package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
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
	openTarget := flag.String("open", "", "Optional page to launch: none, panel, workspace, room, alt-workspace, alt-room, or an allowlisted URL")
	noTray := flag.Bool("no-tray", false, "Disable native system tray and single-instance wake-up")
	printJSON := flag.Bool("print-json", false, "Emit a single JSON startup summary line to stdout")
	flag.Parse()

	envNoTray := strings.TrimSpace(os.Getenv("APEX_HELPER_NO_TRAY")) == "1"
	useTray := !*noTray && !*printJSON && !envNoTray && *addr == helper.DefaultAddr
	if useTray {
		activated, release := helper.TryActivateExistingInstance()
		if activated {
			return
		}
		defer release()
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
		Addr:              *addr,
		StrictAddr:        *strictAddr,
		Token:             *token,
		ConfigPath:        *configPath,
		ExportDir:         *exportDir,
		WatchDir:          *watchDir,
		RoomAutoCutDir:    *roomAutoCutDir,
		RoomCacheDir:      *roomCacheDir,
		RoomCacheMaxBytes: cacheMaxBytes,
		OnShutdown:        cancel,
	})
	if err != nil {
		log.Fatalf("init local helper: %v", err)
	}
	defer srv.Close()

	ln, actualAddr, err := srv.Listen()
	if err != nil {
		log.Fatalf("listen failed: %v", err)
	}

	panelURL, err := helper.PanelURL(actualAddr, srv.Token())
	if err != nil {
		log.Fatalf("build panel url: %v", err)
	}
	landingPairURL, err := helper.PairingURL(helper.DefaultLandingURL, actualAddr, srv.Token(), nil)
	if err != nil {
		log.Fatalf("build landing pairing url: %v", err)
	}
	altLandingPairURL, err := helper.PairingURL(helper.AltLandingURL, actualAddr, srv.Token(), nil)
	if err != nil {
		log.Fatalf("build alternate landing pairing url: %v", err)
	}
	workspacePairURL, err := helper.PairingURL(helper.DefaultWorkspaceURL, actualAddr, srv.Token(), nil)
	if err != nil {
		log.Fatalf("build workspace pairing url: %v", err)
	}
	roomPairURL, err := helper.PairingURL(helper.DefaultReviewRoomURL, actualAddr, srv.Token(), nil)
	if err != nil {
		log.Fatalf("build review room pairing url: %v", err)
	}
	altWorkspacePairURL, err := helper.PairingURL(helper.AltWorkspaceURL, actualAddr, srv.Token(), nil)
	if err != nil {
		log.Fatalf("build alternate workspace pairing url: %v", err)
	}
	altRoomPairURL, err := helper.PairingURL(helper.AltReviewRoomURL, actualAddr, srv.Token(), nil)
	if err != nil {
		log.Fatalf("build alternate review room pairing url: %v", err)
	}

	if *printJSON {
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
			"ok":              true,
			"addr":            actualAddr,
			"token":           srv.Token(),
			"version":         helper.Version,
			"panelUrl":        panelURL,
			"landingUrl":      landingPairURL,
			"altLandingUrl":   altLandingPairURL,
			"workspaceUrl":    workspacePairURL,
			"roomUrl":         roomPairURL,
			"altWorkspaceUrl": altWorkspacePairURL,
			"altRoomUrl":      altRoomPairURL,
		})
	} else {
		fmt.Printf("Apex Local Disk Helper v%s (Scheme %s)\n", helper.Version, helper.Scheme)
		fmt.Println("本机磁盘助手已启动（保持在后台运行，不会自动创建房间）")
		fmt.Printf("统一主页: %s\n", landingPairURL)
		fmt.Printf("离线面板: %s\n", panelURL)
		fmt.Printf("本机配对码: %s\n", srv.Token())
	}

	httpServer := &http.Server{
		Handler:           srv.Handler(),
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

	target := strings.TrimSpace(*openTarget)
	if target == "" {
		if *printJSON || *noTray || envNoTray || *addr != helper.DefaultAddr {
			target = "none"
		} else {
			target = "landing"
		}
	}
	if target != "" && !strings.EqualFold(target, "none") {
		var launchURL string
		switch strings.ToLower(target) {
		case "landing", "home":
			launchURL = landingPairURL
		case "alt-landing", "domain-landing":
			launchURL = altLandingPairURL
		case "panel":
			launchURL = panelURL
		case "workspace":
			launchURL = workspacePairURL
		case "room":
			launchURL = roomPairURL
		case "alt-workspace", "domain-workspace":
			launchURL = altWorkspacePairURL
		case "alt-room", "domain-room":
			launchURL = altRoomPairURL
		default:
			launchURL, err = helper.PairingURL(target, actualAddr, srv.Token(), nil)
			if err != nil {
				log.Printf("skip --open %q: %v", target, err)
			}
		}
		if launchURL != "" {
			if err := helper.OpenBrowser(launchURL); err != nil {
				log.Printf("open browser failed: %v", err)
			}
		}
	}

	if useTray {
		_ = helper.RunTray(ctx, helper.TrayOptions{
			Tooltip: "Apex 本机磁盘助手（左键打开主页）",
			Token:   srv.Token(),
			OnOpenHome: func() {
				_ = helper.OpenBrowser(landingPairURL)
			},
			OnOpenRoom: func() {
				_ = helper.OpenBrowser(roomPairURL)
			},
			OnOpenPanel: func() {
				_ = helper.OpenBrowser(panelURL)
			},
			OnQuit: cancel,
		})
	} else {
		<-ctx.Done()
	}

	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer shutdownCancel()
	_ = httpServer.Shutdown(shutdownCtx)
	if srvErr := <-serverErrCh; srvErr != nil {
		log.Fatalf("server error: %v", srvErr)
	}
}
