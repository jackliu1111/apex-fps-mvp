package helper

import (
	"fmt"
	"net/netip"
	"net/url"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
)

const (
	DefaultLandingURL    = "https://112.126.89.38/landing.html"
	DefaultWorkspaceURL  = "https://112.126.89.38/"
	DefaultReviewRoomURL = "https://112.126.89.38/review/"
	AltLandingURL        = "https://www.fpslocalcut.top/landing.html"
	AltWorkspaceURL      = "https://www.fpslocalcut.top/"
	AltReviewRoomURL     = "https://review.fpslocalcut.top/"
)

// LaunchPages contains only trusted entry points, without query strings,
// fragments, invitations or credentials. Test builds can target local servers.
type LaunchPages struct {
	workspace, room string
}

func NewLaunchPages(workspace, room string) (LaunchPages, error) {
	allowed := func(raw string, review bool) bool {
		if review && (raw == DefaultReviewRoomURL || raw == AltReviewRoomURL) || !review && (raw == DefaultWorkspaceURL || raw == AltWorkspaceURL) {
			return true
		}
		u, err := url.Parse(raw)
		if err != nil || u.Scheme != "http" && u.Scheme != "https" || u.Hostname() != "127.0.0.1" && u.Hostname() != "localhost" {
			return false
		}
		port, err := strconv.ParseUint(u.Port(), 10, 16)
		if err != nil || port == 0 {
			return false
		}
		root := u.Scheme + "://" + u.Host + "/"
		return raw == root || review && raw == root+"review/"
	}
	workspace = strings.TrimSuffix(workspace, "/") + "/"
	room = strings.TrimSuffix(room, "/") + "/"
	if !allowed(workspace, false) || !allowed(room, true) {
		return LaunchPages{}, fmt.Errorf("请使用主站、复盘房或本机测试地址")
	}
	return LaunchPages{workspace: workspace, room: room}, nil
}

// TrayInstanceSuffix keeps the installed helper's original Windows singleton
// names. A test process must never wake that helper or claim its window.
func TrayInstanceSuffix(addr string) (string, error) {
	if addr == DefaultAddr {
		return "", nil
	}
	ap, err := netip.ParseAddrPort(addr)
	if err != nil || ap.Addr().String() != "127.0.0.1" {
		return "", fmt.Errorf("请使用 127.0.0.1 和有效端口")
	}
	return fmt.Sprintf("-%d", ap.Port()), nil
}

func (p LaunchPages) WorkspaceBaseURL() string { return p.workspace }
func (p LaunchPages) RoomBaseURL() string      { return p.room }
func (p LaunchPages) origins() []string {
	var out []string
	for _, raw := range []string{p.workspace, p.room} {
		if origin := extractURLOrigin(raw); origin != "" {
			out = append(out, origin)
		}
	}
	return out
}
func (p LaunchPages) WorkspaceURL(addr string) string {
	target := p.workspace + "?helper=" + addr
	if p.room == DefaultReviewRoomURL || p.room == AltReviewRoomURL || p.room == "http://127.0.0.1:18811/" {
		return target
	}
	if room, err := url.Parse(p.room); err == nil && room.Host != "" {
		target += "&reviewRoomOrigin=" + url.QueryEscape(room.Scheme+"://"+room.Host)
		if room.Path == "/review/" {
			target += "&roomPath=/review"
		}
	}
	return target
}
func (p LaunchPages) RoomURL(addr string) string { return p.room + "?helper=" + addr }

// OpenBrowser opens targetURL using the platform's default browser handler.
func OpenBrowser(targetURL string) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("rundll32.exe", "url.dll,FileProtocolHandler", targetURL)
	case "darwin":
		cmd = exec.Command("open", targetURL)
	default:
		cmd = exec.Command("xdg-open", targetURL)
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	go cmd.Wait()
	return nil
}
