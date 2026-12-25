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
	openTarget := flag.String("open", "none", "Optional page to launch with pairing fragment: none, workspace, room, alt-workspace, alt-room, or an allowlisted URL")
	printJSON := flag.Bool("print-json", false, "Emit a single JSON startup summary line to stdout")
	flag.Parse()

	var cacheMaxBytes int64
	if *roomCacheMaxMB > 0 {
		cacheMaxBytes = *roomCacheMaxMB * 1024 * 1024
	}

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
	})
	if err != nil {
		log.Fatalf("init local helper: %v", err)
	}
	defer srv.Close()

	ln, actualAddr, err := srv.Listen()
	if err != nil {
		log.Fatalf("listen failed: %v", err)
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
			"workspaceUrl":    workspacePairURL,
			"roomUrl":         roomPairURL,
			"altWorkspaceUrl": altWorkspacePairURL,
			"altRoomUrl":      altRoomPairURL,
		})
	} else {
		fmt.Printf("Apex Local Disk Helper v%s (Scheme %s)\n", helper.Version, helper.Scheme)
		fmt.Println("本机磁盘助手已启动（保持此窗口在后台运行，不会自动创建房间）")
		fmt.Println()
		fmt.Println("本机配对码 (Pairing Code):")
		fmt.Printf("  %s\n", srv.Token())
		fmt.Println()
		fmt.Println("如何使用:")
		fmt.Println("  1. 房主建房 / 自己本地选片: 打开下方快捷链接，进页后点右上角「本机助手 -> 连接本机助手」。")
		fmt.Println("  2. 队友加入别人的房间: 直接点队友发给你的房间邀请链接，进页后点右上角「本机助手」粘贴上方配对码即可。")
		fmt.Println("\n[高速节点 · 默认 / Primary Node]")
		fmt.Printf("  本地选片:  %s\n", workspacePairURL)
		fmt.Printf("  复盘大厅:  %s\n", roomPairURL)
		fmt.Println("\n[域名节点 / Domain Node]")
		fmt.Printf("  本地选片:  %s\n", altWorkspacePairURL)
		fmt.Printf("  复盘大厅:  %s\n", altRoomPairURL)
		fmt.Printf("\n本机端口: http://%s  |  关闭本窗口即停止助手 (Ctrl+C)\n", actualAddr)
	}

	if target := strings.TrimSpace(*openTarget); target != "" && !strings.EqualFold(target, "none") {
		var launchURL string
		switch strings.ToLower(target) {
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

	httpServer := &http.Server{
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = httpServer.Shutdown(shutdownCtx)
	}()

	if err := httpServer.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("server error: %v", err)
	}
}
