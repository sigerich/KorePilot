package main

// Connection to the Kubernetes API server: kubeconfig (outside the cluster) or the
// pod's ServiceAccount (in-cluster). Supported kubeconfig auth: token, tokenFile,
// client certificate/key (files or inline data, e.g. the RKE2 rke2.yaml), basic auth
// and exec credential plugins (OIDC/kubelogin, cloud CLIs). Not supported: the
// deprecated auth-provider field (use an exec plugin instead).

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/goccy/go-yaml"
)

type kubeConfigFile struct {
	CurrentContext string `yaml:"current-context"`
	Clusters       []struct {
		Name    string `yaml:"name"`
		Cluster struct {
			Server        string `yaml:"server"`
			CA            string `yaml:"certificate-authority"`
			CAData        string `yaml:"certificate-authority-data"`
			Insecure      bool   `yaml:"insecure-skip-tls-verify"`
			TLSServerName string `yaml:"tls-server-name"`
			ProxyURL      string `yaml:"proxy-url"`
		} `yaml:"cluster"`
	} `yaml:"clusters"`
	Contexts []struct {
		Name    string `yaml:"name"`
		Context struct {
			Cluster   string `yaml:"cluster"`
			User      string `yaml:"user"`
			Namespace string `yaml:"namespace"`
		} `yaml:"context"`
	} `yaml:"contexts"`
	Users []struct {
		Name string   `yaml:"name"`
		User userAuth `yaml:"user"`
	} `yaml:"users"`
}

type userAuth struct {
	Token          string      `yaml:"token"`
	TokenFile      string      `yaml:"tokenFile"`
	ClientCert     string      `yaml:"client-certificate"`
	ClientCertData string      `yaml:"client-certificate-data"`
	ClientKey      string      `yaml:"client-key"`
	ClientKeyData  string      `yaml:"client-key-data"`
	Username       string      `yaml:"username"`
	Password       string      `yaml:"password"`
	Exec           *execConfig `yaml:"exec"`
	AuthProvider   any         `yaml:"auth-provider"`
}

type execConfig struct {
	APIVersion string   `yaml:"apiVersion"`
	Command    string   `yaml:"command"`
	Args       []string `yaml:"args"`
	Env        []struct {
		Name  string `yaml:"name"`
		Value string `yaml:"value"`
	} `yaml:"env"`
}

// kubeConn is everything needed to reach and authenticate to one API server
type kubeConn struct {
	Server    *url.URL
	Context   string // kubeconfig context, or "in-cluster"
	User      string // kubeconfig user entry (display only)
	Namespace string // context's default namespace
	TLS       *tls.Config
	Proxy     func(*http.Request) (*url.URL, error)
	authorize func(*http.Request) error // sets Authorization (token / basic); nil for client certs
	onUnauth  func()                    // 401 seen: drop cached exec credentials
}

// loadKubeConn: --kubeconfig / $KUBECONFIG / ~/.kube/config, else in-cluster.
func loadKubeConn(kubeconfig, context string) (*kubeConn, error) {
	paths := []string{}
	if kubeconfig != "" {
		paths = filepath.SplitList(kubeconfig)
	} else if env := os.Getenv("KUBECONFIG"); env != "" {
		paths = filepath.SplitList(env)
	} else if home, err := os.UserHomeDir(); err == nil {
		if p := filepath.Join(home, ".kube", "config"); fileExists(p) {
			paths = []string{p}
		}
	}
	if len(paths) == 0 {
		if os.Getenv("KUBERNETES_SERVICE_HOST") != "" {
			return inClusterConn()
		}
		return nil, errors.New("no kubeconfig (--kubeconfig, $KUBECONFIG or ~/.kube/config) and not running in a cluster")
	}
	return kubeconfigConn(paths, context)
}

func fileExists(p string) bool { _, err := os.Stat(p); return err == nil }

// --- in-cluster -------------------------------------------------------------------

const saDir = "/var/run/secrets/kubernetes.io/serviceaccount"

func inClusterConn() (*kubeConn, error) {
	host, port := os.Getenv("KUBERNETES_SERVICE_HOST"), os.Getenv("KUBERNETES_SERVICE_PORT")
	if strings.Contains(host, ":") {
		host = "[" + host + "]" // IPv6
	}
	u, _ := url.Parse("https://" + host + ":" + port)
	ca, err := os.ReadFile(saDir + "/ca.crt")
	if err != nil {
		return nil, fmt.Errorf("in-cluster CA: %w", err)
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(ca) {
		return nil, errors.New("in-cluster CA: no certificate")
	}
	ns, _ := os.ReadFile(saDir + "/namespace")
	tok := &fileToken{path: saDir + "/token"} // projected token: rotated by the kubelet, re-read
	return &kubeConn{
		Server: u, Context: "in-cluster", User: "serviceaccount", Namespace: strings.TrimSpace(string(ns)),
		TLS:       &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12},
		authorize: tok.authorize,
	}, nil
}

// fileToken re-reads a token file at most once a minute (rotated tokens)
type fileToken struct {
	path string
	mu   sync.Mutex
	tok  string
	at   time.Time
}

func (f *fileToken) authorize(r *http.Request) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.tok == "" || time.Since(f.at) > time.Minute {
		b, err := os.ReadFile(f.path)
		if err != nil {
			return fmt.Errorf("token file: %w", err)
		}
		f.tok, f.at = strings.TrimSpace(string(b)), time.Now()
	}
	r.Header.Set("Authorization", "Bearer "+f.tok)
	return nil
}

// --- kubeconfig ---------------------------------------------------------------------

// kubeconfigConn merges the files like kubectl (first definition of a name wins),
// resolving relative paths against the file that defines them.
func kubeconfigConn(paths []string, ctxName string) (*kubeConn, error) {
	type withDir[T any] struct {
		v   T
		dir string
	}
	var (
		current  string
		clusters = map[string]withDir[*kubeConfigFile]{}
		contexts = map[string]withDir[*kubeConfigFile]{}
		users    = map[string]withDir[*kubeConfigFile]{}
	)
	loaded := 0
	for _, p := range paths {
		b, err := os.ReadFile(p)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) && len(paths) > 1 {
				continue
			}
			return nil, fmt.Errorf("kubeconfig %s: %w", p, err)
		}
		var kc kubeConfigFile
		if err := yaml.Unmarshal(b, &kc); err != nil {
			return nil, fmt.Errorf("kubeconfig %s: %w", p, err)
		}
		loaded++
		dir := filepath.Dir(p)
		if current == "" {
			current = kc.CurrentContext
		}
		f := &kc
		for _, c := range kc.Clusters {
			if _, ok := clusters[c.Name]; !ok {
				clusters[c.Name] = withDir[*kubeConfigFile]{f, dir}
			}
		}
		for _, c := range kc.Contexts {
			if _, ok := contexts[c.Name]; !ok {
				contexts[c.Name] = withDir[*kubeConfigFile]{f, dir}
			}
		}
		for _, u := range kc.Users {
			if _, ok := users[u.Name]; !ok {
				users[u.Name] = withDir[*kubeConfigFile]{f, dir}
			}
		}
	}
	if loaded == 0 {
		return nil, fmt.Errorf("no readable kubeconfig in %v", paths)
	}
	if ctxName == "" {
		ctxName = current
	}
	if ctxName == "" {
		return nil, errors.New("kubeconfig has no current-context (pass --context)")
	}
	cf, ok := contexts[ctxName]
	if !ok {
		return nil, fmt.Errorf("context %q not found in kubeconfig", ctxName)
	}
	var cx struct{ Cluster, User, Namespace string }
	for _, c := range cf.v.Contexts {
		if c.Name == ctxName {
			cx.Cluster, cx.User, cx.Namespace = c.Context.Cluster, c.Context.User, c.Context.Namespace
			break
		}
	}

	conn := &kubeConn{Context: ctxName, User: cx.User, Namespace: cx.Namespace,
		TLS: &tls.Config{MinVersion: tls.VersionTLS12}, Proxy: http.ProxyFromEnvironment}

	// cluster: server, CA, proxy
	clf, ok := clusters[cx.Cluster]
	if !ok {
		return nil, fmt.Errorf("cluster %q (context %q) not found", cx.Cluster, ctxName)
	}
	for _, c := range clf.v.Clusters {
		if c.Name != cx.Cluster {
			continue
		}
		u, err := url.Parse(c.Cluster.Server)
		if err != nil || u.Host == "" {
			return nil, fmt.Errorf("cluster %q: bad server %q", c.Name, c.Cluster.Server)
		}
		conn.Server = u
		conn.TLS.ServerName = c.Cluster.TLSServerName
		conn.TLS.InsecureSkipVerify = c.Cluster.Insecure
		ca, err := dataOrFile(c.Cluster.CAData, c.Cluster.CA, clf.dir)
		if err != nil {
			return nil, fmt.Errorf("cluster %q CA: %w", c.Name, err)
		}
		if len(ca) > 0 {
			pool := x509.NewCertPool()
			if !pool.AppendCertsFromPEM(ca) {
				return nil, fmt.Errorf("cluster %q: no certificate in its CA", c.Name)
			}
			conn.TLS.RootCAs = pool
		}
		if c.Cluster.ProxyURL != "" {
			pu, err := url.Parse(c.Cluster.ProxyURL)
			if err != nil {
				return nil, fmt.Errorf("cluster %q: bad proxy-url: %w", c.Name, err)
			}
			conn.Proxy = http.ProxyURL(pu)
		}
	}

	// user: credentials
	uf, ok := users[cx.User]
	if !ok {
		return nil, fmt.Errorf("user %q (context %q) not found", cx.User, ctxName)
	}
	var ua userAuth
	for _, u := range uf.v.Users {
		if u.Name == cx.User {
			ua = u.User
			break
		}
	}
	if err := conn.setAuth(ua, uf.dir); err != nil {
		return nil, fmt.Errorf("user %q: %w", cx.User, err)
	}
	return conn, nil
}

func dataOrFile(data, file, dir string) ([]byte, error) {
	if data != "" {
		return base64.StdEncoding.DecodeString(strings.TrimSpace(data))
	}
	if file == "" {
		return nil, nil
	}
	if !filepath.IsAbs(file) {
		file = filepath.Join(dir, file)
	}
	return os.ReadFile(file)
}

func (c *kubeConn) setAuth(ua userAuth, dir string) error {
	switch {
	case ua.Exec != nil:
		ex := &execAuth{cfg: *ua.Exec, dir: dir}
		c.authorize = ex.authorize
		c.onUnauth = ex.reset
		// an exec plugin may return a client certificate instead of a token
		c.TLS.GetClientCertificate = ex.clientCert
		return nil
	case ua.ClientCertData != "" || ua.ClientCert != "":
		cert, err := dataOrFile(ua.ClientCertData, ua.ClientCert, dir)
		if err != nil {
			return fmt.Errorf("client certificate: %w", err)
		}
		key, err := dataOrFile(ua.ClientKeyData, ua.ClientKey, dir)
		if err != nil {
			return fmt.Errorf("client key: %w", err)
		}
		pair, err := tls.X509KeyPair(cert, key)
		if err != nil {
			return fmt.Errorf("client certificate/key: %w", err)
		}
		c.TLS.Certificates = []tls.Certificate{pair}
		if ua.Token != "" { // both allowed by kubectl
			tok := ua.Token
			c.authorize = func(r *http.Request) error { r.Header.Set("Authorization", "Bearer "+tok); return nil }
		}
		return nil
	case ua.TokenFile != "":
		p := ua.TokenFile
		if !filepath.IsAbs(p) {
			p = filepath.Join(dir, p)
		}
		c.authorize = (&fileToken{path: p}).authorize
		return nil
	case ua.Token != "":
		tok := ua.Token
		c.authorize = func(r *http.Request) error { r.Header.Set("Authorization", "Bearer "+tok); return nil }
		return nil
	case ua.Username != "":
		u, p := ua.Username, ua.Password
		c.authorize = func(r *http.Request) error { r.SetBasicAuth(u, p); return nil }
		return nil
	case ua.AuthProvider != nil:
		return errors.New("auth-provider is not supported: use an exec credential plugin (e.g. kubelogin)")
	}
	return errors.New("no credentials (token, client certificate or exec plugin)")
}

// --- exec credential plugins (client.authentication.k8s.io) -------------------------

type execAuth struct {
	cfg execConfig
	dir string

	mu      sync.Mutex
	token   string
	cert    *tls.Certificate
	expires time.Time
	fetched bool
}

func (e *execAuth) reset() { e.mu.Lock(); e.fetched = false; e.mu.Unlock() }

func (e *execAuth) get() error { // caller holds e.mu
	if e.fetched && (e.expires.IsZero() || time.Until(e.expires) > 30*time.Second) {
		return nil
	}
	apiVer := e.cfg.APIVersion
	if apiVer == "" {
		apiVer = "client.authentication.k8s.io/v1"
	}
	info, _ := json.Marshal(map[string]any{"apiVersion": apiVer, "kind": "ExecCredential",
		"spec": map[string]any{"interactive": false}})
	cmdPath := e.cfg.Command
	if strings.Contains(cmdPath, string(filepath.Separator)) && !filepath.IsAbs(cmdPath) {
		cmdPath = filepath.Join(e.dir, cmdPath) // relative path: relative to the kubeconfig
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, cmdPath, e.cfg.Args...)
	cmd.Env = append(os.Environ(), "KUBERNETES_EXEC_INFO="+string(info))
	for _, kv := range e.cfg.Env {
		cmd.Env = append(cmd.Env, kv.Name+"="+kv.Value)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("exec plugin %s: %w: %s", e.cfg.Command, err, strings.TrimSpace(stderr.String()))
	}
	var cred struct {
		Status struct {
			Token                 string    `json:"token"`
			ClientCertificateData string    `json:"clientCertificateData"`
			ClientKeyData         string    `json:"clientKeyData"`
			ExpirationTimestamp   time.Time `json:"expirationTimestamp"`
		} `json:"status"`
	}
	if err := json.Unmarshal(out, &cred); err != nil {
		return fmt.Errorf("exec plugin %s: bad ExecCredential: %w", e.cfg.Command, err)
	}
	e.token, e.cert = cred.Status.Token, nil
	if cred.Status.ClientCertificateData != "" {
		pair, err := tls.X509KeyPair([]byte(cred.Status.ClientCertificateData), []byte(cred.Status.ClientKeyData))
		if err != nil {
			return fmt.Errorf("exec plugin %s: client cert: %w", e.cfg.Command, err)
		}
		e.cert = &pair
	}
	if e.token == "" && e.cert == nil {
		return fmt.Errorf("exec plugin %s returned no token nor certificate", e.cfg.Command)
	}
	e.expires, e.fetched = cred.Status.ExpirationTimestamp, true
	return nil
}

func (e *execAuth) authorize(r *http.Request) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if err := e.get(); err != nil {
		return err
	}
	if e.token != "" {
		r.Header.Set("Authorization", "Bearer "+e.token)
	}
	return nil
}

func (e *execAuth) clientCert(*tls.CertificateRequestInfo) (*tls.Certificate, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if err := e.get(); err != nil {
		return nil, err
	}
	if e.cert == nil {
		return &tls.Certificate{}, nil // token-based plugin: no client cert
	}
	return e.cert, nil
}

// --- transport ----------------------------------------------------------------------

// transport: HTTP/1.1 only (websocket upgrades for VNC / serial console need it),
// credentials added per request.
func (c *kubeConn) transport() http.RoundTripper {
	base := &http.Transport{
		Proxy:                 c.Proxy,
		TLSClientConfig:       c.TLS,
		MaxIdleConnsPerHost:   32,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 60 * time.Second,
	}
	return &authRT{base: base, conn: c}
}

type authRT struct {
	base http.RoundTripper
	conn *kubeConn
}

func (a *authRT) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.Header.Del("Authorization")
	r.Header.Del("Cookie")
	if a.conn.authorize != nil {
		if err := a.conn.authorize(r); err != nil {
			return nil, err
		}
	}
	resp, err := a.base.RoundTrip(r)
	if err == nil && resp.StatusCode == http.StatusUnauthorized && a.conn.onUnauth != nil {
		a.conn.onUnauth()
	}
	return resp, err
}
