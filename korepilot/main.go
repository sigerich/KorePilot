// KorePilot — pilot your virtual infrastructure on Kubernetes (KubeVirt).
// Go backend (talks to the Kubernetes API with the kubeconfig / in-cluster credentials)
// + React SPA embedded in the binary.
//
//	korepilot --kubeconfig ~/.kube/config                    # outside the cluster, http://127.0.0.1:8080
//	korepilot --listen :8443 --tls-cert c.pem --tls-key k.pem --basic-auth admin:secret
package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"embed"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"path"
	"strings"
	"syscall"
	"time"
)

//go:embed all:web/dist
var webFS embed.FS

var version = "dev" // -ldflags "-X main.version=..."

func main() {
	var (
		kubeconfig = flag.String("kubeconfig", "", "kubeconfig path(s) (default: $KUBECONFIG, ~/.kube/config, then in-cluster)")
		kctx       = flag.String("context", "", "kubeconfig context (default: current-context)")
		listen     = flag.String("listen", envOr("KOREPILOT_LISTEN", "127.0.0.1:8080"), "listen address (env KOREPILOT_LISTEN)")
		basicAuth  = flag.String("basic-auth", os.Getenv("KOREPILOT_BASIC_AUTH"), "user:password required to open the UI (env KOREPILOT_BASIC_AUTH)")
		tlsCert    = flag.String("tls-cert", os.Getenv("KOREPILOT_TLS_CERT"), "serve HTTPS with this certificate (PEM)")
		tlsKey     = flag.String("tls-key", os.Getenv("KOREPILOT_TLS_KEY"), "private key for --tls-cert")
		showVer    = flag.Bool("version", false, "print version")
	)
	flag.Parse()
	if *showVer {
		fmt.Println("korepilot", version)
		return
	}
	if (*tlsCert == "") != (*tlsKey == "") {
		log.Fatal("--tls-cert and --tls-key go together")
	}
	if *basicAuth != "" && !strings.Contains(*basicAuth, ":") {
		log.Fatal("--basic-auth: expected user:password")
	}

	conn, err := loadKubeConn(*kubeconfig, *kctx)
	if err != nil {
		log.Fatalf("kubernetes: %v", err)
	}
	k := newKube(conn)
	log.Printf("korepilot %s — context %q, API %s", version, conn.Context, conn.Server)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	var ver struct {
		GitVersion string `json:"gitVersion"`
	}
	if err := k.get(ctx, "/version", nil, &ver); err != nil {
		log.Printf("WARN: API server not reachable yet: %v", err)
	} else {
		log.Printf("Kubernetes %s", ver.GitVersion)
	}
	cancel()

	mux := http.NewServeMux()
	a := &api{k: k}
	a.routes(mux)
	a.resourceRoutes(mux)
	mux.Handle("GET /api/vms/{ns}/{name}/vnc", consoleProxy(k, "vnc"))
	mux.Handle("GET /api/vms/{ns}/{name}/console", consoleProxy(k, "console"))
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("ok")) })
	mux.HandleFunc("/api/", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusNotFound, &apiError{Code: 404, Message: "no such endpoint"})
	})
	mux.Handle("/", spa())

	if *basicAuth == "" && !isLoopback(*listen) {
		log.Printf("WARN: listening on %s without --basic-auth: anyone reaching it gets this kubeconfig's rights", *listen)
	}
	h := logRequests(guard(mux))
	if *basicAuth != "" {
		h = requireBasicAuth(*basicAuth, h)
	}
	srv := &http.Server{Addr: *listen, Handler: h, ReadHeaderTimeout: 10 * time.Second}

	go func() {
		sig := make(chan os.Signal, 1)
		signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
		<-sig
		c, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(c)
	}()
	scheme := "http"
	if *tlsCert != "" {
		scheme = "https"
	}
	log.Printf("UI on %s://%s", scheme, displayAddr(*listen))
	if *tlsCert != "" {
		err = srv.ListenAndServeTLS(*tlsCert, *tlsKey)
	} else {
		err = srv.ListenAndServe()
	}
	if err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func isLoopback(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func displayAddr(addr string) string {
	if strings.HasPrefix(addr, ":") {
		return "<this-host>" + addr
	}
	return addr
}

// --- middleware -----------------------------------------------------------------------

// guard: CSRF / cross-site websocket protection for /api. State-changing calls must carry
// the X-KorePilot header (a cross-site page can't set it without a CORS preflight, which we
// never answer); websocket handshakes and any request with an Origin must be same-origin.
func guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/") {
			if o := r.Header.Get("Origin"); o != "" {
				if u, err := url.Parse(o); err != nil || u.Host != r.Host {
					http.Error(w, "cross-origin request refused", http.StatusForbidden)
					return
				}
			} else if r.Header.Get("Upgrade") != "" {
				http.Error(w, "websocket without Origin refused", http.StatusForbidden)
				return
			}
			if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Header.Get("X-KorePilot") != "1" {
				http.Error(w, "missing X-KorePilot header", http.StatusForbidden)
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func requireBasicAuth(cred string, next http.Handler) http.Handler {
	want := sha256.Sum256([]byte(cred))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			next.ServeHTTP(w, r)
			return
		}
		u, p, ok := r.BasicAuth()
		got := sha256.Sum256([]byte(u + ":" + p))
		if !ok || subtle.ConstantTimeCompare(got[:], want[:]) != 1 {
			w.Header().Set("WWW-Authenticate", `Basic realm="KorePilot", charset="UTF-8"`)
			http.Error(w, "authentication required", http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(w, r)
	})
}

type statusRecorder struct {
	http.ResponseWriter
	code int
}

func (s *statusRecorder) WriteHeader(c int) { s.code = c; s.ResponseWriter.WriteHeader(c) }

// Unwrap lets http.ResponseController / the reverse proxy reach Hijack and Flush
func (s *statusRecorder) Unwrap() http.ResponseWriter { return s.ResponseWriter }

func logRequests(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/") || r.Method == http.MethodGet && r.Header.Get("Upgrade") == "" {
			next.ServeHTTP(w, r) // log only actions and consoles, not the polling
			return
		}
		rec := &statusRecorder{ResponseWriter: w, code: 200}
		t := time.Now()
		next.ServeHTTP(rec, r)
		log.Printf("%s %s %d %s", r.Method, r.URL.Path, rec.code, time.Since(t).Round(time.Millisecond))
	})
}

// --- VNC / serial console -------------------------------------------------------------

// consoleProxy tunnels the browser's websocket to KubeVirt's vnc / console subresource.
// The browser must offer the "plain.kubevirt.io" subprotocol (raw bytes in binary frames);
// the API server picks it and the 101 answer is passed through unchanged.
func consoleProxy(k *kube, sub string) http.Handler {
	rp := &httputil.ReverseProxy{
		Transport:     k.rt,
		FlushInterval: -1,
		Rewrite: func(pr *httputil.ProxyRequest) {
			ns, name := pr.In.PathValue("ns"), pr.In.PathValue("name")
			pr.SetURL(k.conn.Server)
			pr.Out.URL.Path = strings.TrimSuffix(k.conn.Server.Path, "/") +
				objPath(subAPI, ns, "virtualmachineinstances", name) + "/" + sub
			pr.Out.URL.RawPath, pr.Out.URL.RawQuery = "", ""
			pr.Out.Host = k.conn.Server.Host
			pr.Out.Header.Del("Authorization") // the UI's basic auth must not reach the API server
			pr.Out.Header.Del("Cookie")
			pr.Out.Header.Del("Origin")
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			log.Printf("console %s: %v", r.URL.Path, err)
			http.Error(w, "console unavailable: "+err.Error(), http.StatusBadGateway)
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, _, err := nsName(r); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			http.Error(w, "websocket required", http.StatusBadRequest)
			return
		}
		rp.ServeHTTP(w, r)
	})
}

// --- SPA ---------------------------------------------------------------------------------

func spa() http.Handler {
	sub, err := fs.Sub(webFS, "web/dist")
	if err != nil {
		log.Fatal(err)
	}
	files := http.FileServer(http.FS(sub))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
		if p == "" {
			p = "index.html"
		}
		if _, err := fs.Stat(sub, p); err != nil { // client-side route → index.html
			r = r.Clone(r.Context())
			r.URL.Path = "/"
			p = "index.html"
		}
		if strings.HasPrefix(p, "assets/") {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable") // hashed names
		} else {
			w.Header().Set("Cache-Control", "no-cache")
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		files.ServeHTTP(w, r)
	})
}
