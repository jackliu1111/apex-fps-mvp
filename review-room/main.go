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

func instanceStorageLimit(slot string) (int64, error) {
	budget := int64(defaultStorageLimit)
	if slot != "" {
		budget /= 2
	}
	return storageLimitFromEnv("REVIEW_ROOM_STORAGE_LIMIT_BYTES", budget)
}

func run() error {
	addr := os.Getenv("REVIEW_ROOM_ADDR")
	if addr == "" {
		addr = "127.0.0.1:8080"
	}
	slot, state := os.Getenv("REVIEW_ROOM_SLOT"), os.Getenv("REVIEW_ROOM_STATE")
	if err := validateSlot(slot, state, addr); err != nil {
		return err
	}
	if _, err := currentBuild(); err != nil {
		return err
	}
	storageLimit, err := instanceStorageLimit(slot)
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
		slot:            slot,
		slotState:       state,
		stunURLs:        stunURLs,
		corsOrigins:     parseCORSOrigins(os.Getenv("REVIEW_ROOM_CORS_ORIGINS")),
		trustLocalProxy: os.Getenv("REVIEW_ROOM_TRUST_LOCAL_PROXY") == "1",
		rooms:           map[string]*room{},
		root:            root,
		key:             os.Getenv("REVIEW_ROOM_CREATE_KEY"),
		now:             time.Now,
		limits:          limits,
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
