package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func run() error {
	storageLimit, err := storageLimitFromEnv("REVIEW_ROOM_STORAGE_LIMIT_BYTES", defaultStorageLimit)
	if err != nil {
		return err
	}
	limits, err := newStorageLimits(storageLimit)
	if err != nil {
		return err
	}
	stunURLs, err := parseSTUNURLs(os.Getenv("REVIEW_ROOM_STUN_URLS"))
	if err != nil {
		return err
	}
	root, closeSpool, err := openRoomSpool(os.TempDir())
	if err != nil {
		return err
	}
	defer closeSpool()
	s := &server{
		stunURLs:    stunURLs,
		corsOrigins: parseCORSOrigins(os.Getenv("REVIEW_ROOM_CORS_ORIGINS")),
		rooms:       map[string]*room{},
		root:        root,
		key:         os.Getenv("REVIEW_ROOM_CREATE_KEY"),
		now:         time.Now,
		limits:      limits,
	}
	addr := os.Getenv("REVIEW_ROOM_ADDR")
	if addr == "" {
		addr = "127.0.0.1:8080"
	}
	srv := &http.Server{Addr: addr, Handler: s.handler(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go s.reap(ctx)
	go func() {
		<-ctx.Done()
		srv.Close()
	}()
	log.Printf("review room listening on %s", addr)
	err = srv.ListenAndServe()
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
