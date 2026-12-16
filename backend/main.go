// korepilot backend: a minimal Headlamp-style proxy.
//
//   - reads your local kubeconfig (KUBECONFIG / ~/.kube/config / -kubeconfig)
//   - GET  /api/contexts            -> list of contexts + current one
//   - ANY  /k8s/{context}/<k8s path> -> reverse proxy to that context's API server
//     (auth, TLS, exec plugins like kubelogin/oidc-login handled by client-go;
//     WebSocket upgrades for VNC/serial console and streaming watches pass through)
//   - everything else               -> embedded SPA (web/dist)
//
// Binds 127.0.0.1 by default and rejects non-local Host headers (DNS rebinding guard):
// anyone who can reach this port gets your kubeconfig's permissions.
package main

import (
	"embed"
	"encoding/json"
	"flag"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"path"
	"sort"
	"strings"
	"sync"

	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

//go:embed all:web/dist
var webFS embed.FS

type server struct {
	rules   *clientcmd.ClientConfigLoadingRules
	raw     clientcmdapi.Config
	proxies sync.Map // context name -> *httputil.ReverseProxy
}

func main() {
	listen := flag.String("listen", "127.0.0.1:8080", "listen address (keep it on loopback)")
	kubeconfig := flag.String("kubeconfig", "", "kubeconfig path (default: $KUBECONFIG or ~/.kube/config)")
	flag.Parse()

	rules := clientcmd.NewDefaultClientConfigLoadingRules()
	if *kubeconfig != "" {
		rules.ExplicitPath = *kubeconfig
	}
	raw, err := clientcmd.NewNonInteractiveDeferredLoadingClientConfig(rules, &clientcmd.ConfigOverrides{}).RawConfig()
	if err != nil {
		log.Fatalf("load kubeconfig: %v", err)
	}
	s := &server{rules: rules, raw: raw}

	dist, _ := fs.Sub(webFS, "web/dist")
	mux := http.NewServeMux()
	mux.HandleFunc("/api/contexts", s.contexts)
	mux.HandleFunc("/k8s/", s.k8s)
	mux.Handle("/", spa(http.FS(dist)))

	log.Printf("korepilot on http://%s (%d contexts, current=%q)", *listen, len(raw.Contexts), raw.CurrentContext)
	log.Fatal(http.ListenAndServe(*listen, localOnly(mux)))
}

func (s *server) contexts(w http.ResponseWriter, _ *http.Request) {
	names := make([]string, 0, len(s.raw.Contexts))
	for n := range s.raw.Contexts {
		names = append(names, n)
	}
	sort.Strings(names)
	type ctx struct {
		Name      string `json:"name"`
		Cluster   string `json:"cluster"`
		Namespace string `json:"namespace"`
	}
	out := struct {
		Current  string `json:"current"`
		Contexts []ctx  `json:"contexts"`
	}{Current: s.raw.CurrentContext}
	for _, n := range names {
		c := s.raw.Contexts[n]
		out.Contexts = append(out.Contexts, ctx{n, c.Cluster, c.Namespace})
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(out)
}

// /k8s/{url-encoded context}/api/v1/... -> https://apiserver/api/v1/...
func (s *server) k8s(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.EscapedPath(), "/k8s/")
	encCtx, k8sPath, _ := strings.Cut(rest, "/")
	ctxName, err := url.PathUnescape(encCtx)
	if err != nil || ctxName == "" {
		http.Error(w, "bad context", http.StatusBadRequest)
		return
	}
	p, err := s.proxyFor(ctxName)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	r2 := r.Clone(r.Context())
	r2.URL.RawPath = "/" + k8sPath
	r2.URL.Path, _ = url.PathUnescape(r2.URL.RawPath)
	p.ServeHTTP(w, r2)
}

func (s *server) proxyFor(ctxName string) (*httputil.ReverseProxy, error) {
	if p, ok := s.proxies.Load(ctxName); ok {
		return p.(*httputil.ReverseProxy), nil
	}
	if _, ok := s.raw.Contexts[ctxName]; !ok {
		return nil, &httpErr{"unknown context " + ctxName}
	}
	cfg, err := clientcmd.NewNonInteractiveClientConfig(s.raw, ctxName, &clientcmd.ConfigOverrides{}, s.rules).ClientConfig()
	if err != nil {
		return nil, err
	}
	// TransportFor = TLS (CA, client certs) + bearer token / exec plugin / auth-provider.
	tr, err := rest.TransportFor(cfg)
	if err != nil {
		return nil, err
	}
	target, err := url.Parse(cfg.Host)
	if err != nil {
		return nil, err
	}
	p := &httputil.ReverseProxy{
		Transport:     tr,
		FlushInterval: -1, // stream watch responses immediately
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.Out.URL.Scheme = target.Scheme
			pr.Out.URL.Host = target.Host
			pr.Out.URL.Path = path.Join("/", target.Path, pr.In.URL.Path)
			pr.Out.URL.RawPath = ""
			pr.Out.Host = target.Host
			// never forward browser credentials; client-go sets its own Authorization
			pr.Out.Header.Del("Authorization")
			pr.Out.Header.Del("Cookie")
			pr.Out.Header.Del("Origin")
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			log.Printf("proxy %s %s: %v", ctxName, r.URL.Path, err)
			http.Error(w, err.Error(), http.StatusBadGateway)
		},
	}
	actual, _ := s.proxies.LoadOrStore(ctxName, p)
	return actual.(*httputil.ReverseProxy), nil
}

type httpErr struct{ msg string }

func (e *httpErr) Error() string { return e.msg }

// SPA: serve file if it exists, else index.html (client-side routing).
func spa(root http.FileSystem) http.Handler {
	files := http.FileServer(root)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if f, err := root.Open(path.Clean(r.URL.Path)); err == nil {
			f.Close()
			files.ServeHTTP(w, r)
			return
		}
		r2 := r.Clone(r.Context())
		r2.URL.Path = "/"
		files.ServeHTTP(w, r2)
	})
}

// Reject requests whose Host isn't loopback (DNS-rebinding / LAN exposure guard).
func localOnly(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, err := net.SplitHostPort(r.Host)
		if err != nil {
			host = r.Host
		}
		if host != "localhost" && host != "127.0.0.1" && host != "::1" {
			http.Error(w, "forbidden host", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}
