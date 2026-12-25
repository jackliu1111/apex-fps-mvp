package helper

import (
	"fmt"
	"net/url"
	"os/exec"
	"runtime"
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

// PairingURL builds an allowlisted web URL carrying loopback pairing parameters
// in its fragment (#helper_addr=...&helper_token=...) so credentials are never
// sent to remote web servers.
func PairingURL(targetURL, listenAddr, token string, extraAllowedOrigins []string) (string, error) {
	if listenAddr == "" || token == "" {
		return "", fmt.Errorf("listen address and token are required")
	}
	if err := ValidateLoopbackListenAddr(listenAddr); err != nil {
		return "", err
	}
	parsed, err := url.Parse(strings.TrimSpace(targetURL))
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return "", fmt.Errorf("invalid target URL %q", targetURL)
	}
	origin := strings.ToLower(parsed.Scheme) + "://" + strings.ToLower(parsed.Host)
	if !AllowedOrigin(origin, extraAllowedOrigins) {
		return "", fmt.Errorf("target origin %q is not allowlisted", origin)
	}
	fragParams, err := url.ParseQuery(parsed.Fragment)
	if err != nil {
		fragParams = url.Values{}
	}
	fragParams.Set("helper_addr", listenAddr)
	fragParams.Set("helper_token", token)
	encodedFrag := fragParams.Encode()
	parsed.RawFragment = encodedFrag
	if decodedFrag, err := url.PathUnescape(encodedFrag); err == nil {
		parsed.Fragment = decodedFrag
	} else {
		parsed.Fragment = encodedFrag
	}
	return parsed.String(), nil
}

// OpenBrowser opens targetURL using the platform's default browser handler.
func OpenBrowser(targetURL string) error {
	switch runtime.GOOS {
	case "windows":
		return exec.Command("rundll32.exe", "url.dll,FileProtocolHandler", targetURL).Start()
	case "darwin":
		return exec.Command("open", targetURL).Start()
	default:
		return exec.Command("xdg-open", targetURL).Start()
	}
}
