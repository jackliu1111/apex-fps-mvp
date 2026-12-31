package rollout

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

type upstream struct {
	target url.URL
	proxy  *httputil.ReverseProxy
}

type Gateway struct {
	state string
	slots map[string]*upstream
}

func NewGateway(a, b, state string, trustProxy bool) (*Gateway, error) {
	if !DistinctLoopbacks(a, b) || !filepath.IsAbs(state) {
		return nil, errors.New("provide two distinct loopback IP:port addresses and an absolute selector path")
	}
	g := &Gateway{state: state, slots: make(map[string]*upstream)}
	transport := &http.Transport{IdleConnTimeout: 90 * time.Second}
	for slot, addr := range map[string]string{"a": a, "b": b} {
		up := &upstream{target: url.URL{Scheme: "http", Host: addr}}
		up.proxy = &httputil.ReverseProxy{
			Transport:     transport,
			FlushInterval: -1,
			Rewrite: func(p *httputil.ProxyRequest) {
				p.SetURL(&up.target)
				p.Out.Host = p.In.Host
				p.Out.Header.Del(StatusHeader)
				p.Out.Header.Del("X-Real-IP")
				for key := range p.Out.Header {
					if strings.HasPrefix(strings.ToLower(key), "x-forwarded-") {
						p.Out.Header.Del(key)
					}
				}
				if trustProxy && Loopback(p.In.RemoteAddr) {
					if values := p.In.Header.Values("X-Real-IP"); len(values) == 1 {
						if ip, err := netip.ParseAddr(values[0]); err == nil && ip.Zone() == "" {
							p.Out.Header.Set("X-Real-IP", ip.Unmap().String())
						}
					}
					if values := p.In.Header.Values("X-Forwarded-Proto"); len(values) == 1 {
						if proto := strings.ToLower(strings.TrimSpace(values[0])); proto == "http" || proto == "https" {
							p.Out.Header.Set("X-Forwarded-Proto", proto)
						}
					}
				}
				if origin := p.In.Header.Get("Origin"); origin != "" {
					p.Out.Header.Set("Origin", origin)
				}
			},
		}
		g.slots[slot] = up
	}
	return g, nil
}

var roomID = regexp.MustCompile(`^[ab][A-Za-z0-9_-]{15}$`)

const WebPath = "/_web/"

func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	name := r.URL.Path
	if r.Method == http.MethodConnect || r.URL.IsAbs() || name != path.Clean(name) ||
		strings.HasPrefix(name, "/internal/") || strings.HasPrefix(name, "/api/") && r.URL.EscapedPath() != name {
		http.NotFound(w, r)
		return
	}
	var slot string
	if tail, ok := strings.CutPrefix(name, WebPath); ok {
		slot, _, _ = strings.Cut(tail, "/")
		if !ValidSlot(slot) || r.URL.EscapedPath() != name || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
			http.NotFound(w, r)
			return
		}
	} else if tail, ok := strings.CutPrefix(name, "/api/rooms/"); ok && tail != "workspace" {
		id, _, _ := strings.Cut(tail, "/")
		if !roomID.MatchString(id) {
			http.NotFound(w, r)
			return
		}
		slot = id[:1]
	} else {
		active, err := Active(g.state)
		if err != nil {
			http.Error(w, "复盘服务暂时不可用", http.StatusServiceUnavailable)
			return
		}
		slot = active
	}
	g.slots[slot].proxy.ServeHTTP(w, r)
}

func (g *Gateway) check(slot string) (Status, error) {
	up := g.slots[slot]
	if up == nil {
		return Status{}, errors.New("expected slot a or b")
	}
	client := http.Client{
		Transport:     &http.Transport{DisableKeepAlives: true},
		Timeout:       3 * time.Second,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
	}
	req, err := http.NewRequest(http.MethodGet, up.target.String()+StatusPath, nil)
	if err != nil {
		return Status{}, err
	}
	req.Header.Set(StatusHeader, "1")
	resp, err := client.Do(req)
	if err != nil {
		return Status{}, err
	}
	defer resp.Body.Close()
	info := Status{Rooms: -1, Pending: -1}
	if resp.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(resp.Body, 8192)).Decode(&info) != nil ||
		info.Rooms < 0 || info.Pending < 0 ||
		info.Slot != slot || info.State != g.state || info.Web == "" || info.Service == "" || info.Protocol == "" {
		return Status{}, fmt.Errorf("slot %s failed its identity or health check", slot)
	}
	return info, nil
}

func (g *Gateway) Activate(slot string) error {
	target, err := g.check(slot)
	if err != nil {
		return err
	}
	current, err := Active(g.state)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if current == slot {
		return nil
	}
	if current != "" {
		previous, err := g.check(current)
		if err != nil {
			return err
		}
		if previous.Protocol != target.Protocol {
			return fmt.Errorf("incompatible room protocols %q and %q", previous.Protocol, target.Protocol)
		}
	}
	tmp, err := os.CreateTemp(filepath.Dir(g.state), ".review-slot-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.WriteString(slot + "\n")
	if err == nil {
		err = tmp.Chmod(0o644)
	}
	if err == nil {
		err = tmp.Sync()
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp.Name(), g.state)
}

func (g *Gateway) Drained(slot string) error {
	active, err := Active(g.state)
	if err != nil {
		return err
	}
	if active == slot {
		return fmt.Errorf("slot %s is active", slot)
	}
	info, err := g.check(slot)
	if err != nil {
		return err
	}
	if info.Rooms != 0 || info.Pending != 0 {
		return fmt.Errorf("slot %s still has %d rooms and %d creates in flight", slot, info.Rooms, info.Pending)
	}
	if current, err := Active(g.state); err != nil || current != active {
		return errors.New("active slot changed during drain check")
	}
	return nil
}
