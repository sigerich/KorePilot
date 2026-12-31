// korepilot backend: a minimal Headlamp-style proxy. Two modes:
//
//	kubeconfig (default on a workstation)
//	  - reads your local kubeconfig (KUBECONFIG / ~/.kube/config / -kubeconfig)
//	  - every request carries that kubeconfig's identity (auth, TLS, exec plugins handled by client-go)
//	  - binds 127.0.0.1 and rejects non-local Host headers: anyone reaching the port gets your permissions
//
//	token (default inside a cluster, see deploy/helm)
//	  - one API server (in-cluster, or -api-server), the user pastes a Kubernetes bearer token in the UI
//	  - POST /api/login checks it with a SelfSubjectReview and keeps it in an HttpOnly cookie;
//	    every proxied request uses that token, so each user gets exactly their own RBAC
//	  - the pod itself needs no service-account token or permissions, unless password sign-in is on:
//	    then it reads password hashes from a Secret and asks for tokens of tenant accounts (accounts.go)
//	  - a tenant user (a ServiceAccount annotated korepilot.io/vm-namespace) sees that namespace
//
// Routes (both modes):
//
//	GET  /api/contexts               -> contexts + current one, the VM namespace (+ auth state in token mode)
//	POST /api/login, /api/logout     -> token mode only: {token} or {username, password}
//	ANY  /k8s/{context}/<k8s path>   -> reverse proxy to that context's API server
//	                                    (WebSocket upgrades for VNC/serial and streaming watches pass through)
//	/api/images[/{name}]             -> image store (list / upload / delete, see images.go)
//	/api/artifacts[/{path}]          -> artifact store (list / upload / delete, see artifacts.go)
//	GET  /healthz                    -> 200
//	everything else                  -> embedded SPA (web/dist)
//
// With an image store (on by default outside a cluster, -images-dir), uploaded disk images are served for CDI importers at /images/{name}, on
// -images-listen (its own port, kept off the UI port) or else on the UI port.
// With an artifact store (likewise, -artifacts-dir), its files are served to anyone at /artifacts/{path}, on
// the UI port (the UI's own address, inside and outside the cluster) or on -artifacts-listen if set.
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path"
	"sort"
	"strings"
	"sync"
	"time"

	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

//go:embed all:web/dist
var webFS embed.FS

const (
	tokenCookie    = "korepilot_token"
	bearer         = "Bearer "
	inClusterCA    = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt"
	inClusterToken = "/var/run/secrets/kubernetes.io/serviceaccount/token"
	maxTokenBytes  = 16 << 10
)

type server struct {
	mode string // "kubeconfig" | "token"
	vmNS string // namespace holding the VMs, shown by the UI

	// kubeconfig mode
	rules   *clientcmd.ClientConfigLoadingRules
	raw     clientcmdapi.Config
	proxies sync.Map // context name -> *httputil.ReverseProxy

	// token mode
	cluster   string // the single context name shown in the UI
	apiServer *url.URL
	transport http.RoundTripper // TLS only, no credentials: the user's token is added per request
	tokenTTL  time.Duration
	secureCk  bool // always mark the cookie Secure (TLS terminated by a proxy in front)
	tokenProx *httputil.ReverseProxy
	tls       rest.TLSClientConfig // how to trust the API server
	pw        *passwords           // nil: no password sign-in

	images    *imageStore    // nil: no image store
	artifacts *artifactStore // nil: no artifact store
}

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

// envDuration: a duration from the environment, or def; a bad value stops KorePilot.
func envDuration(k string, def time.Duration) time.Duration {
	v := os.Getenv(k)
	if v == "" {
		return def
	}
	d, err := time.ParseDuration(v)
	if err != nil {
		log.Fatalf("%s: %v", k, err)
	}
	return d
}

func main() {
	inCluster := os.Getenv("KUBERNETES_SERVICE_HOST") != ""
	defMode := "kubeconfig"
	if inCluster && os.Getenv("KUBECONFIG") == "" {
		defMode = "token"
	}
	mode := flag.String("mode", env("KOREPILOT_MODE", defMode), "kubeconfig | token")
	listen := flag.String("listen", env("KOREPILOT_LISTEN", "127.0.0.1:8080"), "listen address")
	kubeconfig := flag.String("kubeconfig", "", "kubeconfig mode: kubeconfig path (default: $KUBECONFIG or ~/.kube/config)")
	apiServer := flag.String("api-server", env("KOREPILOT_API_SERVER", ""), "token mode: API server URL (default: in-cluster)")
	caFile := flag.String("ca-file", env("KOREPILOT_CA_FILE", ""), "token mode: CA bundle of the API server (default: in-cluster CA)")
	insecure := flag.Bool("insecure-skip-tls-verify", env("KOREPILOT_INSECURE_SKIP_TLS_VERIFY", "") == "true", "token mode: don't verify the API server certificate")
	cluster := flag.String("cluster-name", env("KOREPILOT_CLUSTER_NAME", "in-cluster"), "token mode: name shown for the cluster")
	defTTL, err := time.ParseDuration(env("KOREPILOT_SESSION_TTL", "12h"))
	if err != nil {
		log.Fatalf("KOREPILOT_SESSION_TTL: %v", err)
	}
	ttl := flag.Duration("session-ttl", defTTL, "token mode: how long the browser keeps the token")
	secureCookie := flag.Bool("secure-cookie", env("KOREPILOT_SECURE_COOKIE", "") == "true",
		"token mode: always mark the session cookie Secure (set when a TLS-terminating proxy such as Envoy is in front);\n"+
			"otherwise it is Secure only when the request came over TLS or with X-Forwarded-Proto: https")
	imagesDir := flag.String("images-dir", env("KOREPILOT_IMAGES_DIR", defaultImagesDir(inCluster)),
		"keep uploaded disk images here and serve them to CDI (\"off\": no image store; default outside a cluster: ~/.local/share/korepilot/images)")
	imagesListen := flag.String("images-listen", env("KOREPILOT_IMAGES_LISTEN", ""), "address serving /images/ to CDI importers (empty: the UI address)")
	imagesURL := flag.String("images-url", env("KOREPILOT_IMAGES_URL", ""), "how importer pods reach /images/, e.g. http://korepilot.korepilot.svc:8081/images/")
	vmNS := flag.String("vm-namespace", env("KOREPILOT_VM_NAMESPACE", "korepilot-vms"), "namespace holding the VMs (the UI manages VMs, disks and snapshots there)")
	artifactsDir := flag.String("artifacts-dir", env("KOREPILOT_ARTIFACTS_DIR", defaultArtifactsDir(inCluster)),
		"keep artifacts here and serve them to anyone (\"off\": no artifact store; default outside a cluster: ~/.local/share/korepilot/artifacts)")
	artifactsListen := flag.String("artifacts-listen", env("KOREPILOT_ARTIFACTS_LISTEN", ""), "a port of its own for /artifacts/ (empty: the UI address, the usual)")
	artifactsURL := flag.String("artifacts-url", env("KOREPILOT_ARTIFACTS_URL", ""), "how clients in the cluster reach /artifacts/, shown in the UI, e.g. http://korepilot.korepilot.svc/artifacts/")
	artifactsMax := flag.String("artifacts-max-size", env("KOREPILOT_ARTIFACTS_MAX_SIZE", ""), "largest artifact upload accepted, e.g. 10Gi (empty: no limit)")
	s3Endpoint := flag.String("s3-endpoint", env("KOREPILOT_S3_ENDPOINT", ""), "S3 API for the image and artifact stores instead of directories, e.g. http://rustfs.storage.svc:9000")
	s3Region := flag.String("s3-region", env("KOREPILOT_S3_REGION", "us-east-1"), "S3 region (most S3-compatible servers take any)")
	s3Bucket := flag.String("s3-bucket", env("KOREPILOT_S3_BUCKET", ""), "bucket for the stores (images/ and artifacts/ in it); set it to use S3")
	s3Prefix := flag.String("s3-prefix", env("KOREPILOT_S3_PREFIX", ""), "folder in the bucket above images/ and artifacts/")
	s3AccessKeyKey := flag.String("s3-secret-access-key-key", env("KOREPILOT_S3_ACCESS_KEY_KEY", ""), "key of -s3-secret holding the access key (empty: accessKeyId, AWS_ACCESS_KEY_ID, …)")
	s3SecretKeyKey := flag.String("s3-secret-secret-key-key", env("KOREPILOT_S3_SECRET_KEY_KEY", ""), "key of -s3-secret holding the secret key (empty: secretKey, AWS_SECRET_ACCESS_KEY, …)")
	s3Secret := flag.String("s3-secret", env("KOREPILOT_S3_SECRET", ""), "namespace/name of a Secret with the S3 keys, read as KorePilot itself (empty: the standard AWS credentials)")
	imagesMax := flag.String("images-max-size", env("KOREPILOT_IMAGES_MAX_SIZE", ""), "largest upload accepted, e.g. 50Gi (empty: no limit)")
	acctNS := flag.String("accounts-namespace", env("KOREPILOT_ACCOUNTS_NAMESPACE", ""), "token mode: namespace of the accounts users sign in to with a password")
	pwSecret := flag.String("password-secret", env("KOREPILOT_PASSWORD_SECRET", ""),
		"token mode: Secret in -accounts-namespace holding <account>: <bcrypt hash> (empty: no password sign-in)")
	logins := flag.String("logins", env("KOREPILOT_LOGINS", ""), `token mode, password sign-in: JSON {"<email>": "<account>"}, to sign in with an email`)
	defDelay := time.Duration(0)
	if inCluster {
		defDelay = 3 * time.Second
	}
	shutdownDelay := flag.Duration("shutdown-delay", envDuration("KOREPILOT_SHUTDOWN_DELAY", defDelay),
		"on SIGTERM, keep serving this long before closing (the pod leaving the Service; default in a cluster: 3s)")
	shutdownTimeout := flag.Duration("shutdown-timeout", envDuration("KOREPILOT_SHUTDOWN_TIMEOUT", 25*time.Second),
		"then wait this long for requests in progress (uploads, downloads); delay + timeout < terminationGracePeriodSeconds")
	svcToken := flag.String("service-token-file", env("KOREPILOT_SERVICE_TOKEN_FILE", inClusterToken),
		"token mode, password sign-in: KorePilot's own token, to read -password-secret and issue tokens")
	if len(os.Args) > 1 && os.Args[1] == "hash-password" {
		hashPassword() // korepilot hash-password: bcrypt hash for -password-secret
		return
	}
	flag.Parse()
	setMemoryLimit()

	s := &server{mode: *mode, vmNS: *vmNS}
	switch *mode {
	case "kubeconfig":
		rules := clientcmd.NewDefaultClientConfigLoadingRules()
		if *kubeconfig != "" {
			rules.ExplicitPath = *kubeconfig
		}
		raw, err := clientcmd.NewNonInteractiveDeferredLoadingClientConfig(rules, &clientcmd.ConfigOverrides{}).RawConfig()
		if err != nil {
			log.Fatalf("load kubeconfig: %v", err)
		}
		s.rules, s.raw = rules, raw
	case "token":
		s.cluster, s.tokenTTL, s.secureCk = *cluster, *ttl, *secureCookie
		if err := s.initToken(*apiServer, *caFile, *insecure, inCluster); err != nil {
			log.Fatalf("token mode: %v", err)
		}
		if *pwSecret != "" {
			if err := s.initPasswords(*acctNS, *pwSecret, *svcToken, *logins); err != nil {
				log.Fatalf("password sign-in: %v", err)
			}
		}
	default:
		log.Fatalf("unknown -mode %q (kubeconfig | token)", *mode)
	}

	// Where the stores keep their files: a directory each, or one S3 bucket (images/ and artifacts/ in it).
	s3c := s3Config{endpoint: *s3Endpoint, region: *s3Region, bucket: *s3Bucket, prefix: *s3Prefix, accessKeyKey: *s3AccessKeyKey, secretKeyKey: *s3SecretKeyKey}
	var bucket *s3Client
	if s3c.bucket != "" {
		if ns, name, ok := strings.Cut(*s3Secret, "/"); ok {
			s3c.secretNS, s3c.secretName = ns, name
		} else if *s3Secret != "" {
			log.Fatalf("-s3-secret: namespace/name (got %q)", *s3Secret)
		}
		var err error
		if bucket, err = s.openS3(s3c, *svcToken); err != nil {
			log.Fatalf("s3: %v", err)
		}
	}
	// on: a directory is given, or the bucket is set and the store isn't "off"
	on := func(dir string) bool { return dir != "off" && (dir != "" || bucket != nil) }
	store := func(sub, dir string) (blobs, error) {
		if bucket != nil {
			return newS3Blobs(bucket.c, s3c.bucket, joinPrefix(s3c.prefix, sub)), nil
		}
		return newFSBlobs(dir)
	}

	if on(*imagesDir) {
		b, err := store("images", *imagesDir)
		if err == nil {
			s.images, err = setupImages(b, *imagesURL, *imagesListen, *listen, *imagesMax)
		}
		if err != nil {
			if bucket != nil || *imagesDir != defaultImagesDir(inCluster) {
				log.Fatalf("image store: %v", err)
			}
			log.Printf("image store off: %v", err) // only the default location failed (e.g. read-only home)
		} else {
			log.Printf("image store in %s", b.where())
		}
	}

	if on(*artifactsDir) {
		b, err := store("artifacts", *artifactsDir)
		if err == nil {
			s.artifacts, err = setupArtifacts(b, *artifactsURL, *artifactsListen, *listen, *artifactsMax)
		}
		if err != nil {
			if bucket != nil || *artifactsDir != defaultArtifactsDir(inCluster) {
				log.Fatalf("artifact store: %v", err)
			}
			log.Printf("artifact store off: %v", err)
		} else {
			log.Printf("artifact store in %s", b.where())
		}
	}

	dist, _ := fs.Sub(webFS, "web/dist")
	var srvs []*http.Server // the UI's, then the images' and artifacts' own ports if any
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "ok") })
	mux.HandleFunc("/api/contexts", s.contexts)
	mux.HandleFunc("/api/about", s.about)
	mux.HandleFunc("/api/login", s.login)
	mux.HandleFunc("/api/logout", s.logout)
	mux.HandleFunc("/k8s/", s.k8s)
	mux.HandleFunc("/api/images", s.imagesAPI)
	mux.HandleFunc("/api/images/", s.imagesAPI)
	if s.images != nil {
		if *imagesListen == "" {
			mux.HandleFunc("/images/", s.images.serve)
		} else {
			files := http.NewServeMux()
			files.HandleFunc("/images/", s.images.serve)
			files.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "ok") })
			log.Printf("images: serving %s on http://%s/images/ (importers use %s)", s.images.b.where(), *imagesListen, s.images.baseURL)
			srvs = append(srvs, &http.Server{Addr: *imagesListen, Handler: files, ReadHeaderTimeout: 10 * time.Second})
		}
	}
	mux.HandleFunc("/api/artifacts", s.artifactsAPI)
	mux.HandleFunc("/api/artifacts/", s.artifactsAPI)
	if s.artifacts != nil {
		if *artifactsListen == "" {
			mux.HandleFunc(artifactsPrefix, s.artifacts.serve)
		} else {
			files := http.NewServeMux()
			files.HandleFunc(artifactsPrefix, s.artifacts.serve)
			files.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "ok") })
			files.Handle("/{$}", http.RedirectHandler(artifactsPrefix, http.StatusFound))
			log.Printf("artifacts: serving %s on http://%s%s (clients use %s)", s.artifacts.b.where(), *artifactsListen, artifactsPrefix, s.artifacts.baseURL)
			srvs = append(srvs, &http.Server{Addr: *artifactsListen, Handler: files, ReadHeaderTimeout: 10 * time.Second})
		}
	}
	mux.Handle("/", spa(http.FS(dist)))

	var h http.Handler = mux
	if s.mode == "kubeconfig" {
		h = localOnly(mux)
		log.Printf("korepilot (kubeconfig) on http://%s (%d contexts, current=%q)", *listen, len(s.raw.Contexts), s.raw.CurrentContext)
	} else {
		h = sameOrigin(mux)
		log.Printf("korepilot (token) on http://%s -> %s", *listen, s.apiServer)
	}
	sd := newShutdown(*shutdownDelay, *shutdownTimeout)
	srvs = append([]*http.Server{{Addr: *listen, Handler: sd.wrap(h), ReadHeaderTimeout: 10 * time.Second}}, srvs...)
	sd.serve(srvs...)
}

/* ---------------- token mode ---------------- */

func (s *server) initToken(apiServer, caFile string, insecure, inCluster bool) error {
	if apiServer == "" {
		if !inCluster {
			return errors.New("not running in a cluster: set -api-server")
		}
		host, port := os.Getenv("KUBERNETES_SERVICE_HOST"), os.Getenv("KUBERNETES_SERVICE_PORT")
		apiServer = "https://" + net.JoinHostPort(host, port)
		if caFile == "" {
			caFile = inClusterCA
		}
	}
	u, err := url.Parse(apiServer)
	if err != nil || u.Host == "" {
		return fmt.Errorf("bad -api-server %q", apiServer)
	}
	// TLS only: no BearerToken / BearerTokenFile, so the pod's own identity (if any) is never used.
	s.tls = rest.TLSClientConfig{CAFile: caFile, Insecure: insecure}
	cfg := &rest.Config{Host: apiServer, TLSClientConfig: s.tls}
	tr, err := rest.TransportFor(cfg)
	if err != nil {
		return err
	}
	s.apiServer, s.transport = u, tr
	s.tokenProx = &httputil.ReverseProxy{
		Transport:     tr,
		FlushInterval: -1,
		Rewrite: func(pr *httputil.ProxyRequest) {
			rewriteTo(pr, u)
			if c, err := pr.In.Cookie(tokenCookie); err == nil {
				pr.Out.Header.Set("Authorization", bearer+c.Value)
			}
		},
		ModifyResponse: inert,
		ErrorHandler:   proxyError(s.cluster),
	}
	return nil
}

type identity struct {
	Username string   `json:"username"`
	Groups   []string `json:"groups,omitempty"`
}

// apiPost sends a JSON object to the API server as the token's owner and decodes the answer into out.
func (s *server) apiPost(r *http.Request, token, apiPath string, in, out any) (int, error) {
	return s.call(r.Context(), s.transport, http.MethodPost, token, apiPath, in, out)
}

// call sends one request to the API server over rt, as token's owner (token "": rt's own credentials),
// with in as the JSON body when not nil, and decodes the answer into out.
func (s *server) call(ctx context.Context, rt http.RoundTripper, method, token, apiPath string, in, out any) (int, error) {
	var body io.Reader
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			return http.StatusInternalServerError, err
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(s.apiServer.String(), "/")+apiPath, body)
	if err != nil {
		return http.StatusInternalServerError, err
	}
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", bearer+token)
	}
	resp, err := rt.RoundTrip(req)
	if err != nil {
		return http.StatusBadGateway, err
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 != 2 {
		var st struct{ Message string }
		_ = json.Unmarshal(b, &st)
		if st.Message == "" {
			st.Message = resp.Status
		}
		return resp.StatusCode, errors.New(st.Message)
	}
	if err := json.Unmarshal(b, out); err != nil {
		return http.StatusBadGateway, err
	}
	return http.StatusOK, nil
}

// whoami asks the API server who the token belongs to (SelfSubjectReview: any authenticated user may).
func (s *server) whoami(r *http.Request, token string) (*identity, int, error) {
	var out struct {
		Status struct {
			UserInfo identity `json:"userInfo"`
		} `json:"status"`
	}
	review := map[string]string{"apiVersion": "authentication.k8s.io/v1", "kind": "SelfSubjectReview"}
	if code, err := s.apiPost(r, token, "/apis/authentication.k8s.io/v1/selfsubjectreviews", review, &out); err != nil {
		return nil, code, err
	}
	return &out.Status.UserInfo, http.StatusOK, nil
}

func (s *server) secure(r *http.Request) bool {
	return s.secureCk || r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
}

func (s *server) setToken(w http.ResponseWriter, r *http.Request, token string, maxAge int) {
	http.SetCookie(w, &http.Cookie{
		Name: tokenCookie, Value: token, Path: "/", MaxAge: maxAge,
		HttpOnly: true, SameSite: http.SameSiteStrictMode, Secure: s.secure(r),
	})
}

func (s *server) login(w http.ResponseWriter, r *http.Request) {
	if s.mode != "token" {
		http.Error(w, "login is only used in token mode", http.StatusNotFound)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	var in struct{ Token, Username, Password string }
	if err := json.NewDecoder(io.LimitReader(r.Body, maxTokenBytes)).Decode(&in); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	if in.Username != "" || in.Password != "" {
		s.passwordLogin(w, r, strings.TrimSpace(in.Username), in.Password)
		return
	}
	token := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(in.Token), bearer))
	if token == "" || strings.ContainsAny(token, " \t\r\n;,\"") {
		writeJSON(w, http.StatusBadRequest, map[string]string{"message": "that doesn't look like a token"})
		return
	}
	id, code, err := s.whoami(r, token)
	if err != nil {
		if code == http.StatusUnauthorized || code == http.StatusForbidden {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"message": "the API server rejected this token: " + err.Error()})
		} else {
			writeJSON(w, http.StatusBadGateway, map[string]string{"message": err.Error()})
		}
		return
	}
	s.setToken(w, r, token, int(s.tokenTTL.Seconds()))
	log.Printf("login: %s", id.Username)
	writeJSON(w, http.StatusOK, id)
}

func (s *server) logout(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	s.setToken(w, r, "", -1)
	w.WriteHeader(http.StatusNoContent)
}

/* ---------------- shared ---------------- */

type ctxInfo struct {
	Name      string `json:"name"`
	Cluster   string `json:"cluster"`
	Namespace string `json:"namespace"`
}
type authInfo struct {
	Mode          string    `json:"mode"`
	Authenticated bool      `json:"authenticated"`
	User          *identity `json:"user,omitempty"`
	Hint          string    `json:"hint,omitempty"`          // how to get a token, shown on the login screen (KOREPILOT_LOGIN_HINT)
	Password      bool      `json:"passwordLogin,omitempty"` // the login screen offers username + password
	// The VM namespace comes from the signed-in account (a tenant user): the UI hides what is cluster-wide.
	Scoped bool   `json:"scoped,omitempty"`
	Login  string `json:"login,omitempty"` // the account's email, shown instead of system:serviceaccount:…
}

func (s *server) contexts(w http.ResponseWriter, r *http.Request) {
	out := struct {
		Current     string    `json:"current"`
		Contexts    []ctxInfo `json:"contexts"`
		VMNamespace string    `json:"vmNamespace"`
		Auth        authInfo  `json:"auth"`
	}{VMNamespace: s.vmNS}
	if s.mode == "token" {
		out.Current = s.cluster
		out.Contexts = []ctxInfo{{s.cluster, s.cluster, ""}}
		out.Auth.Mode = "token"
		out.Auth.Hint = os.Getenv("KOREPILOT_LOGIN_HINT")
		out.Auth.Password = s.pw != nil
		if c, err := r.Cookie(tokenCookie); err == nil && c.Value != "" {
			if id, code, err := s.whoami(r, c.Value); err == nil {
				out.Auth.Authenticated, out.Auth.User = true, id
				ns, email := s.accountInfo(r, c.Value, id)
				if ns != "" {
					out.VMNamespace, out.Auth.Scoped = ns, true
				}
				out.Auth.Login = email
			} else if code == http.StatusUnauthorized {
				s.setToken(w, r, "", -1) // expired / revoked: forget it
			}
		}
		writeJSON(w, http.StatusOK, out)
		return
	}
	names := make([]string, 0, len(s.raw.Contexts))
	for n := range s.raw.Contexts {
		names = append(names, n)
	}
	sort.Strings(names)
	out.Current = s.raw.CurrentContext
	out.Auth = authInfo{Mode: "kubeconfig", Authenticated: true}
	for _, n := range names {
		c := s.raw.Contexts[n]
		out.Contexts = append(out.Contexts, ctxInfo{n, c.Cluster, c.Namespace})
	}
	writeJSON(w, http.StatusOK, out)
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
	var p *httputil.ReverseProxy
	if s.mode == "token" {
		if ctxName != s.cluster {
			http.Error(w, "unknown context "+ctxName, http.StatusNotFound)
			return
		}
		if c, err := r.Cookie(tokenCookie); err != nil || c.Value == "" {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"kind": "Status", "message": "not logged in"})
			return
		}
		p = s.tokenProx
	} else if p, err = s.proxyFor(ctxName); err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	r2 := r.Clone(r.Context())
	r2.URL.RawPath = "/" + k8sPath
	r2.URL.Path, _ = url.PathUnescape(r2.URL.RawPath)
	addWebSocketKey(r2)
	p.ServeHTTP(w, r2)
}

// addWebSocketKey: a browser WebSocket over HTTP/2 (RFC 8441 extended CONNECT) has no Sec-WebSocket-Key, and
// Envoy, turning it into an HTTP/1.1 upgrade for us, does not add one. KubeVirt's virt-api (VNC, serial
// console) refuses a handshake without it, so supply a fresh key. The proxy in front answers the browser
// over HTTP/2, where Sec-WebSocket-Accept is not checked, so the key never has to match anything.
func addWebSocketKey(r *http.Request) {
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") || r.Header.Get("Sec-WebSocket-Key") != "" {
		return
	}
	var k [16]byte
	_, _ = rand.Read(k[:])
	r.Header.Set("Sec-WebSocket-Key", base64.StdEncoding.EncodeToString(k[:]))
}

// rewriteTo points the outgoing request at the API server and strips browser credentials.
func rewriteTo(pr *httputil.ProxyRequest, target *url.URL) {
	pr.Out.URL.Scheme = target.Scheme
	pr.Out.URL.Host = target.Host
	pr.Out.URL.Path = path.Join("/", target.Path, pr.In.URL.Path)
	pr.Out.URL.RawPath = ""
	pr.Out.Host = target.Host
	pr.Out.Header.Del("Authorization")
	pr.Out.Header.Del("Cookie")
	pr.Out.Header.Del("Origin")
}

// inert keeps what the API server passes on from inside the cluster (pods/proxy, services/proxy: any pod, or the guest
// of a VM) from acting on KorePilot's own origin, with the user's session: a page of theirs, opened by its address,
// runs no script, and they can't set a cookie. fetch(), WebSockets and downloads are not concerned.
func inert(r *http.Response) error {
	r.Header.Set("Content-Security-Policy", "sandbox")
	r.Header.Set("X-Content-Type-Options", "nosniff")
	r.Header.Del("Set-Cookie")
	return nil
}

func proxyError(name string) func(http.ResponseWriter, *http.Request, error) {
	return func(w http.ResponseWriter, r *http.Request, err error) {
		log.Printf("proxy %s %s: %v", name, r.URL.Path, err)
		http.Error(w, err.Error(), http.StatusBadGateway)
	}
}

func (s *server) proxyFor(ctxName string) (*httputil.ReverseProxy, error) {
	if p, ok := s.proxies.Load(ctxName); ok {
		return p.(*httputil.ReverseProxy), nil
	}
	if _, ok := s.raw.Contexts[ctxName]; !ok {
		return nil, fmt.Errorf("unknown context %s", ctxName)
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
			rewriteTo(pr, target) // client-go sets its own Authorization
		},
		ModifyResponse: inert,
		ErrorHandler:   proxyError(ctxName),
	}
	actual, _ := s.proxies.LoadOrStore(ctxName, p)
	return actual.(*httputil.ReverseProxy), nil
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	var b bytes.Buffer
	_ = json.NewEncoder(&b).Encode(v)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_, _ = w.Write(b.Bytes())
}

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

// kubeconfig mode: reject requests whose Host isn't loopback (DNS-rebinding / LAN exposure guard).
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

// token mode: the cookie is SameSite=Strict already; on top of that, state-changing requests and
// WebSocket upgrades (which SameSite doesn't fully cover) must come from a page of this same host.
func sameOrigin(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if needsOriginCheck(r) && !fromSameHost(r) {
			http.Error(w, "cross-origin request refused", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func needsOriginCheck(r *http.Request) bool {
	safe := r.Method == http.MethodGet || r.Method == http.MethodHead || r.Method == http.MethodOptions
	return !safe || strings.EqualFold(r.Header.Get("Upgrade"), "websocket")
}

// fromSameHost: no Origin (not a browser cross-site request) or an Origin naming the host the page was served from.
func fromSameHost(r *http.Request) bool {
	o := r.Header.Get("Origin")
	if o == "" {
		return true
	}
	u, err := url.Parse(o)
	if err != nil {
		return false
	}
	host := r.Header.Get("X-Forwarded-Host") // set by an ingress in front of us
	if host == "" {
		host = r.Host
	}
	return strings.EqualFold(u.Host, host)
}
