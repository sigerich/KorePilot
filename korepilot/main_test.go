package main

import (
	"bufio"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// fake API server (TLS + client-cert auth like RKE2's rke2.yaml)
type fakeAPI struct {
	srv  *httptest.Server
	mu   sync.Mutex
	puts []string
	post string
}

func newFakeAPI(t *testing.T, clientCA *x509.CertPool) *fakeAPI {
	f := &fakeAPI{}
	vm := `{"metadata":{"name":"vm1","namespace":"korepilot-vms","creationTimestamp":"2026-11-13T10:00:00Z"},
	  "spec":{"runStrategy":"Always","template":{"spec":{"domain":{"cpu":{"cores":2},"memory":{"guest":"4Gi"}}}}},
	  "status":{"printableStatus":"Running","ready":true}}`
	vmi := `{"metadata":{"name":"vm1","namespace":"korepilot-vms"},"status":{"phase":"Running","nodeName":"node1",
	  "interfaces":[{"name":"default","ipAddress":"10.152.0.12","ipAddresses":["10.152.0.12"]}],"guestOSInfo":{"prettyName":"Ubuntu 24.04"}}}`
	f.srv = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if len(r.TLS.PeerCertificates) == 0 || r.Header.Get("Authorization") != "" {
			w.WriteHeader(401)
			io.WriteString(w, `{"kind":"Status","reason":"Unauthorized","message":"Unauthorized"}`)
			return
		}
		p := r.URL.Path
		switch {
		case r.Header.Get("Upgrade") == "websocket":
			if r.Header.Get("Sec-WebSocket-Protocol") != "plain.kubevirt.io" || !strings.HasSuffix(p, "/virtualmachineinstances/vm1/vnc") {
				w.WriteHeader(400)
				return
			}
			c, rw, _ := w.(http.Hijacker).Hijack()
			defer c.Close()
			rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Protocol: plain.kubevirt.io\r\n\r\n")
			rw.Flush()
			line, _ := rw.ReadString('\n')
			rw.WriteString("echo:" + line)
			rw.Flush()
		case p == "/version":
			io.WriteString(w, `{"gitVersion":"v1.36.6+rke2r1"}`)
		case p == "/apis/kubevirt.io/v1/namespaces/korepilot-vms/virtualmachines":
			if r.Method == "POST" {
				b, _ := io.ReadAll(r.Body)
				f.mu.Lock()
				f.post = string(b)
				f.mu.Unlock()
				w.WriteHeader(201)
				io.WriteString(w, `{"metadata":{"name":"new"}}`)
				return
			}
			io.WriteString(w, `{"items":[`+vm+`]}`)
		case p == "/apis/kubevirt.io/v1/namespaces/korepilot-vms/virtualmachineinstances":
			io.WriteString(w, `{"items":[`+vmi+`]}`)
		case p == "/apis/kubevirt.io/v1/namespaces/korepilot-vms/virtualmachines/vm1":
			io.WriteString(w, vm)
		case p == "/apis/kubevirt.io/v1/namespaces/korepilot-vms/virtualmachineinstances/vm1":
			io.WriteString(w, vmi)
		case strings.HasPrefix(p, "/apis/subresources.kubevirt.io/v1/") && r.Method == "PUT":
			b, _ := io.ReadAll(r.Body)
			f.mu.Lock()
			f.puts = append(f.puts, p+" "+string(b))
			f.mu.Unlock()
			w.WriteHeader(202)
		default:
			w.WriteHeader(404)
			io.WriteString(w, `{"kind":"Status","reason":"NotFound","message":"not found: `+p+`"}`)
		}
	}))
	f.srv.TLS = &tls.Config{ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: clientCA}
	f.srv.StartTLS()
	return f
}

func selfSigned(t *testing.T, cn string) (certPEM, keyPEM []byte, cert *x509.Certificate) {
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: cn},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}, IsCA: true, BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	kb, _ := x509.MarshalECPrivateKey(key)
	c, _ := x509.ParseCertificate(der)
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}),
		pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: kb}), c
}

func TestEndToEnd(t *testing.T) {
	cliCert, cliKey, cliX := selfSigned(t, "system:admin")
	pool := x509.NewCertPool()
	pool.AddCert(cliX)
	fk := newFakeAPI(t, pool)
	defer fk.srv.Close()

	// RKE2-style kubeconfig: inline CA + client cert data
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: fk.srv.Certificate().Raw})
	b64 := func(b []byte) string { return base64.StdEncoding.EncodeToString(b) }
	kc := `apiVersion: v1
kind: Config
current-context: default
clusters:
- name: default
  cluster:
    server: ` + fk.srv.URL + `
    certificate-authority-data: ` + b64(ca) + `
contexts:
- name: default
  context: {cluster: default, user: default, namespace: korepilot-vms}
users:
- name: default
  user:
    client-certificate-data: ` + b64(cliCert) + `
    client-key-data: ` + b64(cliKey) + `
`
	kcPath := filepath.Join(t.TempDir(), "kubeconfig")
	os.WriteFile(kcPath, []byte(kc), 0o600)
	conn, err := loadKubeConn(kcPath, "")
	if err != nil {
		t.Fatal(err)
	}
	k := newKube(conn)
	mux := http.NewServeMux()
	a := &api{k: k}
	a.routes(mux)
	a.resourceRoutes(mux)
	mux.Handle("GET /api/vms/{ns}/{name}/vnc", consoleProxy(k, "vnc"))
	ui := httptest.NewServer(requireBasicAuth("admin:pw", logRequests(guard(mux))))
	defer ui.Close()

	call := func(method, p, body string, hdr map[string]string) (int, string) {
		req, _ := http.NewRequest(method, ui.URL+p, strings.NewReader(body))
		req.SetBasicAuth("admin", "pw")
		for k, v := range hdr {
			req.Header.Set(k, v)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b)
	}
	ui1 := map[string]string{"X-KorePilot": "1"}

	// basic auth
	if r, _ := http.Get(ui.URL + "/api/vms"); r.StatusCode != 401 {
		t.Errorf("no basic auth: %d", r.StatusCode)
	}
	// list: VM + VMI merged
	code, body := call("GET", "/api/vms?namespace=korepilot-vms", "", nil)
	var list []vmSummary
	json.Unmarshal([]byte(body), &list)
	if code != 200 || len(list) != 1 || list[0].Node != "node1" || list[0].CPU != "2" || list[0].Memory != "4Gi" ||
		len(list[0].IPs) != 1 || list[0].OS != "Ubuntu 24.04" {
		t.Fatalf("list: %d %s", code, body)
	}
	// detail with YAML
	code, body = call("GET", "/api/vms/korepilot-vms/vm1", "", nil)
	if code != 200 || !strings.Contains(body, `runStrategy: Always`) {
		t.Errorf("detail: %d %s", code, body)
	}
	// actions: CSRF header required, then subresource PUT
	if code, _ = call("POST", "/api/vms/korepilot-vms/vm1/start", "", nil); code != 403 {
		t.Errorf("action without X-KorePilot: %d", code)
	}
	if code, body = call("POST", "/api/vms/korepilot-vms/vm1/forcestop", "", ui1); code != 200 {
		t.Errorf("forcestop: %d %s", code, body)
	}
	call("POST", "/api/vms/korepilot-vms/vm1/pause", "", ui1)
	fk.mu.Lock()
	if len(fk.puts) != 2 || fk.puts[0] != `/apis/subresources.kubevirt.io/v1/namespaces/korepilot-vms/virtualmachines/vm1/stop {"gracePeriod":0}` ||
		!strings.HasPrefix(fk.puts[1], "/apis/subresources.kubevirt.io/v1/namespaces/korepilot-vms/virtualmachineinstances/vm1/pause") {
		t.Errorf("puts: %q", fk.puts)
	}
	fk.mu.Unlock()
	if code, _ = call("POST", "/api/vms/korepilot-vms/vm1/rm-rf", "", ui1); code != 404 {
		t.Errorf("unknown action: %d", code)
	}
	// cross-origin
	if code, _ = call("POST", "/api/vms/korepilot-vms/vm1/start", "", map[string]string{"X-KorePilot": "1", "Origin": "https://evil.example"}); code != 403 {
		t.Errorf("cross-origin: %d", code)
	}
	// API errors are passed through
	if code, body = call("GET", "/api/vms/korepilot-vms/nope", "", nil); code != 404 || !strings.Contains(body, "not found") {
		t.Errorf("404: %d %s", code, body)
	}
	// create: validation, dry run, real POST with cloud-init quoting
	form := `{"namespace":"korepilot-vms","name":"web1","cpu":2,"memoryGi":4,"diskGi":20,"sourceType":"http",
	  "sourceURL":"https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img","storageClass":"topolvm",
	  "network":"lan","user":"ubuntu","password":"p\"w\n: x","sshKey":"ssh-ed25519 AAAA test","start":true}`
	if code, body = call("POST", "/api/vms", strings.Replace(form, `"cpu":2`, `"cpu":0`, 1), ui1); code != 400 {
		t.Errorf("validation: %d %s", code, body)
	}
	if code, body = call("POST", "/api/vms?dryRun=1", form, ui1); code != 200 || !strings.Contains(body, "dataVolumeTemplates") {
		t.Errorf("dry run: %d %s", code, body)
	}
	if code, body = call("POST", "/api/vms", form, ui1); code != 201 {
		t.Fatalf("create: %d %s", code, body)
	}
	fk.mu.Lock()
	var posted map[string]any
	json.Unmarshal([]byte(fk.post), &posted)
	fk.mu.Unlock()
	tmpl := posted["spec"].(map[string]any)["template"].(map[string]any)["spec"].(map[string]any)
	ud := tmpl["volumes"].([]any)[1].(map[string]any)["cloudInitNoCloud"].(map[string]any)["userData"].(string)
	if !strings.Contains(ud, `password: "p\"w\n: x"`) || tmpl["networks"].([]any)[0].(map[string]any)["multus"] == nil {
		t.Errorf("manifest: %s", fk.post)
	}
	// manifests: only VM / DataVolume
	if code, _ = call("POST", "/api/manifests", "apiVersion: v1\nkind: Secret\nmetadata: {name: x}\n", ui1); code != 400 {
		t.Errorf("secret manifest accepted: %d", code)
	}
	if code, body = call("POST", "/api/manifests", "apiVersion: kubevirt.io/v1\nkind: VirtualMachine\nmetadata: {name: new}\nspec: {}\n", ui1); code != 201 {
		t.Errorf("vm manifest: %d %s", code, body)
	}

	// VNC websocket tunnel (subprotocol plain.kubevirt.io), basic auth stripped upstream
	host := strings.TrimPrefix(ui.URL, "http://")
	c, err := net.Dial("tcp", host)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	io.WriteString(c, "GET /api/vms/korepilot-vms/vm1/vnc HTTP/1.1\r\nHost: "+host+"\r\nOrigin: http://"+host+"\r\n"+
		"Authorization: Basic "+b64([]byte("admin:pw"))+"\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n"+
		"Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Protocol: plain.kubevirt.io\r\n\r\n")
	br := bufio.NewReader(c)
	resp, err := http.ReadResponse(br, nil)
	if err != nil || resp.StatusCode != 101 || resp.Header.Get("Sec-WebSocket-Protocol") != "plain.kubevirt.io" {
		t.Fatalf("vnc upgrade: %v %+v", err, resp)
	}
	io.WriteString(c, "RFB\n")
	if line, _ := br.ReadString('\n'); line != "echo:RFB\n" {
		t.Errorf("tunnel: %q", line)
	}
}

func TestKubeconfigTokenAndExec(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "tok"), []byte("filetoken\n"), 0o600)
	script := filepath.Join(dir, "cred.sh")
	os.WriteFile(script, []byte("#!/bin/sh\necho '{\"apiVersion\":\"client.authentication.k8s.io/v1\",\"kind\":\"ExecCredential\",\"status\":{\"token\":\"exectoken\"}}'\n"), 0o755)
	kc := `current-context: a
clusters:
- {name: c, cluster: {server: "https://api.example:6443", insecure-skip-tls-verify: true}}
contexts:
- {name: a, context: {cluster: c, user: tf}}
- {name: b, context: {cluster: c, user: ex}}
users:
- {name: tf, user: {tokenFile: tok}}
- name: ex
  user:
    exec: {apiVersion: client.authentication.k8s.io/v1, command: ./cred.sh}
`
	p := filepath.Join(dir, "config")
	os.WriteFile(p, []byte(kc), 0o600)
	for ctx, want := range map[string]string{"a": "Bearer filetoken", "b": "Bearer exectoken"} {
		conn, err := loadKubeConn(p, ctx)
		if err != nil {
			t.Fatalf("%s: %v", ctx, err)
		}
		r, _ := http.NewRequest("GET", "https://api.example:6443/version", nil)
		if err := conn.authorize(r); err != nil || r.Header.Get("Authorization") != want {
			t.Errorf("%s: %v %q", ctx, err, r.Header.Get("Authorization"))
		}
	}
	if _, err := loadKubeConn(p, "missing"); err == nil {
		t.Error("missing context accepted")
	}
}
