package main

import (
	"io"
	"net"
	"net/http"
	"syscall"
	"testing"
	"time"
)

func TestShutdownOnSIGTERM(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := l.Addr().String()
	l.Close()

	started := make(chan string, 2)
	mux := http.NewServeMux()
	mux.HandleFunc("/slow", func(w http.ResponseWriter, r *http.Request) { // an upload in progress
		started <- "slow"
		time.Sleep(700 * time.Millisecond)
		_, _ = io.WriteString(w, "done")
	})
	mux.HandleFunc("/watch", func(w http.ResponseWriter, r *http.Request) { // a watch: ends only with the client
		w.(http.Flusher).Flush()
		started <- "watch"
		<-r.Context().Done()
	})
	mux.HandleFunc("/ok", func(w http.ResponseWriter, r *http.Request) {})

	sd := newShutdown(100*time.Millisecond, 5*time.Second)
	served := make(chan struct{})
	go func() { sd.serve(&http.Server{Addr: addr, Handler: sd.wrap(mux)}); close(served) }()
	for i := 0; ; i++ { // up and listening (the signal handler too)
		if resp, err := http.Get("http://" + addr + "/ok"); err == nil {
			resp.Body.Close()
			break
		}
		if i > 100 {
			t.Fatal("server did not start")
		}
		time.Sleep(10 * time.Millisecond)
	}

	slow := make(chan string, 1)
	go func() {
		resp, err := http.Get("http://" + addr + "/slow")
		if err != nil {
			slow <- err.Error()
			return
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		slow <- string(b)
	}()
	watchEnded := make(chan struct{})
	go func() {
		if resp, err := http.Get("http://" + addr + "/watch?watch=1"); err == nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
		}
		close(watchEnded)
	}()
	<-started
	<-started

	t0 := time.Now()
	if err := syscall.Kill(syscall.Getpid(), syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	select {
	case <-watchEnded:
	case <-time.After(2 * time.Second):
		t.Fatal("the watch held the shutdown")
	}
	if got := <-slow; got != "done" {
		t.Fatalf("request in progress: %q", got)
	}
	select {
	case <-served:
	case <-time.After(3 * time.Second):
		t.Fatal("serve did not return")
	}
	if d := time.Since(t0); d > 2*time.Second {
		t.Fatalf("shutdown took %s (the timeout is 5s: something waited for it)", d)
	}
	if _, err := http.Get("http://" + addr + "/ok"); err == nil {
		t.Fatal("still listening after shutdown")
	}
}

func TestIsStream(t *testing.T) {
	for u, want := range map[string]bool{"/k8s/x/api/v1/pods?watch=1": true, "/x?watch=true": true, "/x/log?follow=true": true, "/x": false, "/x?watch=0": false} {
		r, _ := http.NewRequest("GET", u, nil)
		if isStream(r) != want {
			t.Errorf("isStream(%s) != %v", u, want)
		}
	}
}
