package helper

import (
	"embed"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"runtime"
	"strings"
)

//go:embed panel/index.html panel/panel.js panel/icon.png
var panelFS embed.FS

var (
	inviteURLRe  = regexp.MustCompile(`https?://[^\s<>"]+`)
	invitePassRe = regexp.MustCompile(`(?:房间口令|口令)[：:\s]+([A-Za-z0-9]{4,32})`)
)

// TrayIconPNG returns the embedded 32x32 PNG icon used by the control panel and system tray.
func TrayIconPNG() []byte {
	data, err := panelFS.ReadFile("panel/icon.png")
	if err != nil {
		return nil
	}
	return data
}

// PanelURL builds the loopback control panel URL with the session token in its fragment.
func PanelURL(listenAddr, token string) (string, error) {
	if err := ValidateLoopbackListenAddr(listenAddr); err != nil {
		return "", err
	}
	if token == "" {
		return "", fmt.Errorf("token is required")
	}
	return fmt.Sprintf("http://%s/panel#token=%s", listenAddr, url.QueryEscape(token)), nil
}

type panelNodeInfo struct {
	ID           string `json:"id"`
	Label        string `json:"label"`
	Host         string `json:"host"`
	WorkspaceURL string `json:"workspaceUrl"`
	RoomURL      string `json:"roomUrl"`
}

func (s *Server) setPanelHeaders(w http.ResponseWriter) {
	w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'")
}

func (s *Server) handlePanelHTML(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" && r.URL.Path != "/panel" {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
		return
	}
	s.setPanelHeaders(w)
	data, err := panelFS.ReadFile("panel/index.html")
	if err != nil {
		http.Error(w, "panel unavailable", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = w.Write(data)
}

func (s *Server) handlePanelJS(w http.ResponseWriter, r *http.Request) {
	s.setPanelHeaders(w)
	data, err := panelFS.ReadFile("panel/panel.js")
	if err != nil {
		http.Error(w, "panel script unavailable", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
	_, _ = w.Write(data)
}

func (s *Server) handlePanelIcon(w http.ResponseWriter, r *http.Request) {
	s.setPanelHeaders(w)
	data := TrayIconPNG()
	if len(data) == 0 {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "image/png")
	_, _ = w.Write(data)
}

func (s *Server) handlePanelInfo(w http.ResponseWriter, r *http.Request) {
	addr := s.ListenAddr()
	tok := s.Token()
	primaryWS, _ := PairingURL(DefaultWorkspaceURL, addr, tok, s.cfg.ExtraOrigins)
	primaryRoom, _ := PairingURL(DefaultReviewRoomURL, addr, tok, s.cfg.ExtraOrigins)
	altWS, _ := PairingURL(AltWorkspaceURL, addr, tok, s.cfg.ExtraOrigins)
	altRoom, _ := PairingURL(AltReviewRoomURL, addr, tok, s.cfg.ExtraOrigins)

	resp := map[string]any{
		"ok":       true,
		"version":  s.cfg.Version,
		"platform": runtime.GOOS,
		"addr":     addr,
		"nodes": []panelNodeInfo{
			{
				ID:           "primary",
				Label:        "高速节点（默认）",
				Host:         "112.126.89.38",
				WorkspaceURL: primaryWS,
				RoomURL:      primaryRoom,
			},
			{
				ID:           "domain",
				Label:        "域名节点",
				Host:         "fpslocalcut.top",
				WorkspaceURL: altWS,
				RoomURL:      altRoom,
			},
		},
		"scopes": s.scopes.StatusMap(),
	}
	if s.cache != nil {
		resp["cacheStats"] = s.cache.Stats()
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handlePanelBuildInvite(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Text string `json:"text"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16*1024)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "请求格式无效"})
		return
	}
	raw := strings.TrimSpace(body.Text)
	if raw == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "请先粘贴邀请链接或邀请文字"})
		return
	}
	matched := inviteURLRe.FindString(raw)
	if matched == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "未在文本中找到有效的 http/https 链接"})
		return
	}
	matched = strings.TrimRight(matched, ".,;!?，。；！？）)]")
	paired, err := PairingURL(matched, s.ListenAddr(), s.Token(), s.cfg.ExtraOrigins)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "该链接不属于受支持的复盘房地址"})
		return
	}
	pass := ""
	if m := invitePassRe.FindStringSubmatch(raw); len(m) >= 2 {
		pass = m[1]
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":   true,
		"url":  paired,
		"pass": pass,
	})
}

func (s *Server) handleShutdown(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	if s.cfg.OnShutdown != nil {
		go s.cfg.OnShutdown()
	}
}
