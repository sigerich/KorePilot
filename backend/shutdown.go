package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"
)

// On SIGTERM (a rollout, a node drain) or Ctrl-C, KorePilot stops cleanly and exits 0:
//  1. it keeps serving for `delay`, while Kubernetes takes the pod out of the Service's endpoints, so
//     no client hits a closed port;
//  2. it stops accepting connections and ends the long-lived streams (watches, log follows), which
//     clients reopen on the new pod;
//  3. it lets requests in progress (uploads, downloads) finish, for up to `timeout`, then closes the rest.
//
// Hijacked connections (serial console, VNC websockets) end with the process; the UI reconnects them.
// delay + timeout must stay under the pod's terminationGracePeriodSeconds (30 s by default).
type shutdown struct {
	delay, timeout time.Duration
	streams        context.Context // cancelled at step 2
	endStreams     context.CancelFunc
}

func newShutdown(delay, timeout time.Duration) *shutdown {
	ctx, cancel := context.WithCancel(context.Background())
	return &shutdown{delay: delay, timeout: timeout, streams: ctx, endStreams: cancel}
}

// isStream: a response that only ends when the client leaves.
func isStream(r *http.Request) bool {
	q := r.URL.Query()
	return q.Get("watch") == "1" || q.Get("watch") == "true" || q.Get("follow") == "true" || q.Get("follow") == "1"
}

// wrap ties streaming requests to the shutdown, so they don't hold it up to the timeout.
func (sd *shutdown) wrap(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isStream(r) {
			ctx, cancel := context.WithCancel(r.Context())
			defer cancel()
			defer context.AfterFunc(sd.streams, cancel)()
			r = r.WithContext(ctx)
		}
		h.ServeHTTP(w, r)
	})
}

// serve runs the servers until one fails (log.Fatal) or a signal arrives (clean stop, then return).
func (sd *shutdown) serve(srvs ...*http.Server) {
	sig, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	for _, srv := range srvs {
		go func() {
			if err := srv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
				log.Fatal(err)
			}
		}()
	}
	<-sig.Done()
	stop() // a second signal kills at once
	if sd.delay > 0 {
		log.Printf("shutdown: serving %s more while the pod leaves the endpoints", sd.delay)
		time.Sleep(sd.delay)
	}
	log.Printf("shutdown: closing listeners, ending streams, waiting up to %s for requests in progress", sd.timeout)
	sd.endStreams()
	ctx, cancel := context.WithTimeout(context.Background(), sd.timeout)
	defer cancel()
	var wg sync.WaitGroup
	for _, srv := range srvs {
		wg.Go(func() {
			if err := srv.Shutdown(ctx); err != nil {
				log.Printf("shutdown %s: %v; closing what is left", srv.Addr, err)
				_ = srv.Close()
			}
		})
	}
	wg.Wait()
	log.Printf("shutdown: done")
}
