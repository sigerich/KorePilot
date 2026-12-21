// Tenant accounts (token mode, see deploy/helm/korepilot/templates/tenants.yaml).
//
// Each user is a ServiceAccount in one accounts namespace, annotated korepilot.io/vm-namespace with the
// tenant's namespace. After sign-in, KorePilot reads that annotation with the user's own token (the chart
// lets users get their tenant's accounts) and shows that namespace.
//
// Password sign-in, when -password-secret is set: the Secret holds <account>: <bcrypt hash>. Users type their
// account name or their email, looked up exactly (trimmed, lower case) in -logins, email -> account. On a match,
// KorePilot asks the API server for a short-lived token of that ServiceAccount (TokenRequest) and the session
// goes on exactly as with a pasted token: every request carries the user's token, so the user's RBAC applies.
// For this, and only this, the pod uses its own ServiceAccount: it may get that one Secret and create tokens
// for the accounts the chart lists, nothing else.
package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/bcrypt"
	"golang.org/x/term"
	"k8s.io/client-go/rest"
)

const (
	vmNamespaceAnno = "korepilot.io/vm-namespace"
	emailAnno       = "korepilot.io/email"
	saUserPrefix    = "system:serviceaccount:"
	bcryptCost      = 12
	minPassword     = 8
	maxPassword     = 72 // bcrypt ignores what comes after
	maxFails        = 5  // failed passwords per account…
	failWindow      = 15 * time.Minute
	bcryptSlots     = 4 // concurrent password checks: bcrypt is slow on purpose
)

var (
	dnsLabel    = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$`)
	accountName = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]{0,251}[a-z0-9])?$`)
)

// accountInfo: for a ServiceAccount identity, the namespace its korepilot.io/vm-namespace annotation names
// and its email, read with the user's own token; "" for anyone else, or when the token may not read its account.
func (s *server) accountInfo(r *http.Request, token string, id *identity) (vmNS, email string) {
	rest, ok := strings.CutPrefix(id.Username, saUserPrefix)
	if !ok {
		return "", ""
	}
	ns, name, ok := strings.Cut(rest, ":")
	if !ok || !dnsLabel.MatchString(ns) || !accountName.MatchString(name) {
		return "", ""
	}
	var sa struct {
		Metadata struct {
			Annotations map[string]string `json:"annotations"`
		} `json:"metadata"`
	}
	p := "/api/v1/namespaces/" + url.PathEscape(ns) + "/serviceaccounts/" + url.PathEscape(name)
	if _, err := s.call(r.Context(), s.transport, http.MethodGet, token, p, nil, &sa); err != nil {
		return "", "" // usually 403: an administrator's account, which the chart doesn't let read itself
	}
	if v := sa.Metadata.Annotations[vmNamespaceAnno]; dnsLabel.MatchString(v) {
		vmNS = v
	}
	if v := sa.Metadata.Annotations[emailAnno]; len(v) <= 254 && strings.Contains(v, "@") {
		email = v
	}
	return vmNS, email
}

/* ---------------- password sign-in ---------------- */

type passwords struct {
	rt     http.RoundTripper // as KorePilot's own ServiceAccount
	ns     string            // accounts namespace: the Secret and the ServiceAccounts
	secret string
	logins map[string]string // email (lower case) -> account
	dummy  []byte            // compared against for unknown accounts, so they take as long as known ones
	slots  chan struct{}

	mu    sync.Mutex
	fails map[string]*failures // only accounts that exist: their number is bounded by the Secret
}

type failures struct {
	n     int
	since time.Time
}

func (s *server) initPasswords(ns, secret, tokenFile, logins string) error {
	if !dnsLabel.MatchString(ns) {
		return fmt.Errorf("set -accounts-namespace (got %q)", ns)
	}
	byEmail := map[string]string{}
	if logins != "" {
		var m map[string]string
		if err := json.Unmarshal([]byte(logins), &m); err != nil {
			return fmt.Errorf("-logins: %v", err)
		}
		for email, acct := range m {
			if !accountName.MatchString(acct) {
				return fmt.Errorf("-logins: %q maps to %q, not an account name", email, acct)
			}
			byEmail[normLogin(email)] = acct
		}
	}
	if _, err := os.Stat(tokenFile); err != nil {
		return fmt.Errorf("KorePilot's own token is needed (%v); the Helm chart mounts it with passwordLogin.enabled", err)
	}
	// BearerTokenFile: client-go rereads it, so the kubelet's rotation of the projected token is followed.
	rt, err := rest.TransportFor(&rest.Config{Host: s.apiServer.String(), BearerTokenFile: tokenFile, TLSClientConfig: s.tls})
	if err != nil {
		return err
	}
	random := make([]byte, 32)
	_, _ = rand.Read(random)
	dummy, err := bcrypt.GenerateFromPassword(random[:maxPassword/3], bcryptCost)
	if err != nil {
		return err
	}
	s.pw = &passwords{rt: rt, ns: ns, secret: secret, logins: byEmail, dummy: dummy,
		slots: make(chan struct{}, bcryptSlots), fails: map[string]*failures{}}
	log.Printf("password sign-in: accounts in %s, hashes in secret %s, %d email logins", ns, secret, len(byEmail))
	return nil
}

// normLogin: what the user typed, as compared: trimmed, lower case. Emails match exactly, never partly.
func normLogin(s string) string { return strings.ToLower(strings.TrimSpace(s)) }

// locked: how long the account stays locked after too many failed passwords (0: not locked).
func (p *passwords) locked(acct string) time.Duration {
	p.mu.Lock()
	defer p.mu.Unlock()
	f := p.fails[acct]
	if f == nil {
		return 0
	}
	left := failWindow - time.Since(f.since)
	if left <= 0 {
		delete(p.fails, acct)
		return 0
	}
	if f.n < maxFails {
		return 0
	}
	return left
}

func (p *passwords) failed(acct string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	f := p.fails[acct]
	if f == nil || time.Since(f.since) > failWindow {
		f = &failures{since: time.Now()}
		p.fails[acct] = f
	}
	f.n++
}

func (p *passwords) succeeded(acct string) {
	p.mu.Lock()
	delete(p.fails, acct)
	p.mu.Unlock()
}

// hashes reads the Secret: account name -> bcrypt hash. A missing Secret means no account has a password yet.
func (s *server) hashes(ctx context.Context) (map[string][]byte, error) {
	var sec struct {
		Data map[string][]byte `json:"data"` // base64 in JSON, decoded into []byte
	}
	p := "/api/v1/namespaces/" + url.PathEscape(s.pw.ns) + "/secrets/" + url.PathEscape(s.pw.secret)
	code, err := s.call(ctx, s.pw.rt, http.MethodGet, "", p, nil, &sec)
	if code == http.StatusNotFound {
		return nil, nil
	}
	return sec.Data, err
}

// issueToken asks the API server for a token of the account, valid for the session's length (TokenRequest).
func (s *server) issueToken(ctx context.Context, acct string) (string, time.Time, int, error) {
	req := map[string]any{
		"apiVersion": "authentication.k8s.io/v1",
		"kind":       "TokenRequest",
		"spec":       map[string]any{"expirationSeconds": int64(s.tokenTTL.Seconds())},
	}
	var out struct {
		Status struct {
			Token               string    `json:"token"`
			ExpirationTimestamp time.Time `json:"expirationTimestamp"`
		} `json:"status"`
	}
	p := "/api/v1/namespaces/" + url.PathEscape(s.pw.ns) + "/serviceaccounts/" + url.PathEscape(acct) + "/token"
	code, err := s.call(ctx, s.pw.rt, http.MethodPost, "", p, req, &out)
	if err != nil {
		return "", time.Time{}, code, err
	}
	if out.Status.Token == "" {
		return "", time.Time{}, http.StatusBadGateway, errors.New("the API server returned no token")
	}
	return out.Status.Token, out.Status.ExpirationTimestamp, http.StatusOK, nil
}

func (s *server) passwordLogin(w http.ResponseWriter, r *http.Request, login, password string) {
	if s.pw == nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"message": "password sign-in is off: sign in with a token"})
		return
	}
	wrong := map[string]string{"message": "wrong username or password"}
	acct := normLogin(login)
	if strings.Contains(acct, "@") {
		var ok bool
		if acct, ok = s.pw.logins[acct]; !ok {
			// as slow as a wrong password, so timing doesn't tell which emails exist
			_ = bcrypt.CompareHashAndPassword(s.pw.dummy, []byte(password))
			log.Printf("login: unknown email")
			writeJSON(w, http.StatusUnauthorized, wrong)
			return
		}
	}
	if !accountName.MatchString(acct) || password == "" || len(password) > 1024 {
		writeJSON(w, http.StatusUnauthorized, wrong)
		return
	}
	if left := s.pw.locked(acct); left > 0 {
		log.Printf("login: %s locked (too many failed passwords)", acct)
		writeJSON(w, http.StatusTooManyRequests, map[string]string{
			"message": fmt.Sprintf("too many failed attempts: try again in %d minutes", int(left.Minutes())+1)})
		return
	}
	select {
	case s.pw.slots <- struct{}{}:
		defer func() { <-s.pw.slots }()
	case <-r.Context().Done():
		return
	}
	hashes, err := s.hashes(r.Context())
	if err != nil {
		log.Printf("login: read secret %s/%s: %v", s.pw.ns, s.pw.secret, err)
		writeJSON(w, http.StatusBadGateway, map[string]string{"message": "can't read the accounts: " + err.Error()})
		return
	}
	hash, known := hashes[acct]
	if !known {
		_ = bcrypt.CompareHashAndPassword(s.pw.dummy, []byte(password))
		log.Printf("login: unknown account %q", acct)
		writeJSON(w, http.StatusUnauthorized, wrong)
		return
	}
	if bcrypt.CompareHashAndPassword(hash, []byte(password)) != nil {
		s.pw.failed(acct)
		log.Printf("login: wrong password for %s", acct)
		writeJSON(w, http.StatusUnauthorized, wrong)
		return
	}
	s.pw.succeeded(acct)
	token, exp, code, err := s.issueToken(r.Context(), acct)
	if err != nil {
		log.Printf("login: token for %s/%s: %d %v", s.pw.ns, acct, code, err)
		msg := "can't get a token for this account: " + err.Error()
		if code == http.StatusForbidden || code == http.StatusNotFound {
			// the password matched, but the chart doesn't list the account (or it was removed)
			code, msg = http.StatusForbidden, "this account can't sign in with a password: ask your administrator"
		}
		writeJSON(w, code, map[string]string{"message": msg})
		return
	}
	id, code, err := s.whoami(r, token)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"message": err.Error()})
		return
	}
	maxAge := s.tokenTTL
	if !exp.IsZero() && time.Until(exp) < maxAge {
		maxAge = time.Until(exp)
	}
	s.setToken(w, r, token, int(maxAge.Seconds()))
	log.Printf("login: %s (password)", id.Username)
	writeJSON(w, http.StatusOK, id)
}

// hashPassword is `korepilot hash-password`: reads a password (asked twice on a terminal, else one line of
// stdin) and prints its bcrypt hash, the value to store under the account's name in the password Secret.
func hashPassword() {
	var pw []byte
	fd := int(os.Stdin.Fd())
	if term.IsTerminal(fd) {
		fmt.Fprint(os.Stderr, "Password: ")
		a, err := term.ReadPassword(fd)
		fmt.Fprintln(os.Stderr)
		if err != nil {
			log.Fatal(err)
		}
		fmt.Fprint(os.Stderr, "Again: ")
		b, err := term.ReadPassword(fd)
		fmt.Fprintln(os.Stderr)
		if err != nil {
			log.Fatal(err)
		}
		if string(a) != string(b) {
			log.Fatal("the two passwords differ")
		}
		pw = a
	} else {
		line, err := bufio.NewReader(os.Stdin).ReadString('\n')
		if err != nil && line == "" {
			log.Fatal("no password on stdin")
		}
		pw = []byte(strings.TrimRight(line, "\r\n"))
	}
	if len(pw) < minPassword || len(pw) > maxPassword {
		log.Fatalf("a password has %d to %d characters", minPassword, maxPassword)
	}
	h, err := bcrypt.GenerateFromPassword(pw, bcryptCost)
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(string(h))
}
