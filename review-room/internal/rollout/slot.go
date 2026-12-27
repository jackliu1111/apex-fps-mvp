package rollout

import (
	"fmt"
	"net/netip"
	"os"
	"strings"
)

type Version struct {
	Web      string `json:"web"`
	Service  string `json:"service"`
	Protocol string `json:"protocol"`
	Slot     string `json:"slot"`
}

type Status struct {
	Version
	State   string `json:"state"`
	Rooms   int    `json:"rooms"`
	Pending int    `json:"pending"`
}

const StatusPath = "/internal/review-slot"
const StatusHeader = "X-Review-Slot-Check"

func Loopback(addr string) bool {
	ap, err := netip.ParseAddrPort(addr)
	return err == nil && ap.Port() != 0 && ap.Addr().Zone() == "" && ap.Addr().Unmap().IsLoopback()
}

func DistinctLoopbacks(addresses ...string) bool {
	seen := make(map[netip.AddrPort]bool)
	for _, raw := range addresses {
		if !Loopback(raw) {
			return false
		}
		ap := netip.MustParseAddrPort(raw)
		addr := netip.AddrPortFrom(ap.Addr().Unmap(), ap.Port())
		if seen[addr] {
			return false
		}
		seen[addr] = true
	}
	return true
}

func ValidSlot(s string) bool { return s == "a" || s == "b" }

func Active(path string) (string, error) {
	body, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	slot := strings.TrimSpace(string(body))
	if !ValidSlot(slot) {
		return "", fmt.Errorf("invalid active slot in %s", path)
	}
	return slot, nil
}
