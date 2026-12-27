package main

import (
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"time"

	"github.com/jackliu1111/apex-fps-mvp/review-room/internal/rollout"
)

func run() error {
	addr := flag.String("addr", "127.0.0.1:8080", "gateway loopback IP:port")
	a := flag.String("a", "127.0.0.1:8081", "slot A loopback IP:port")
	b := flag.String("b", "127.0.0.1:8082", "slot B loopback IP:port")
	state := flag.String("state", "", "absolute path shared with REVIEW_ROOM_STATE")
	flag.Parse()
	if !rollout.DistinctLoopbacks(*addr, *a, *b) {
		return fmt.Errorf("gateway and slots require distinct loopback IP:port addresses")
	}
	g, err := rollout.NewGateway(*a, *b, *state, os.Getenv("REVIEW_ROOM_TRUST_LOCAL_PROXY") == "1")
	if err != nil {
		return err
	}
	switch {
	case flag.NArg() == 1 && flag.Arg(0) == "serve":
		if _, err := rollout.Active(*state); err != nil {
			return err
		}
		server := http.Server{Addr: *addr, Handler: g, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 90 * time.Second}
		return server.ListenAndServe()
	case flag.NArg() == 2 && flag.Arg(0) == "activate":
		return g.Activate(flag.Arg(1))
	case flag.NArg() == 2 && flag.Arg(0) == "drained":
		return g.Drained(flag.Arg(1))
	default:
		return fmt.Errorf("usage: room-gateway -state PATH [flags] serve | activate a|b | drained a|b")
	}
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
	fmt.Println(flag.Arg(0), flag.Arg(1))
}
