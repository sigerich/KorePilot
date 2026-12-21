package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/bcrypt"
)

// fakeAPI answers like an API server set up by the chart: KorePilot's own token ("svc") may read the password
// Secret and issue tokens for kosmos-alice only; alice may read her own ServiceAccount; admin may not.
func fakeAPI(t *testing.T, hashes map[string][]byte) *httptest.Server {
	users := map[string]string{
		"tok-alice": "system:serviceaccount:korepilot:kosmos-alice",
		"tok-admin": "system:serviceaccount:korepilot:korepilot-user",
	}
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tok := strings.TrimPrefix(r.Header.Get("Authorization"), bearer)
		deny := func(code int) {
			writeJSON(w, code, map[string]string{"kind": "Status", "message": http.StatusText(code)})
		}
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/apis/authentication.k8s.io/v1/selfsubjectreviews":
			u, ok := users[tok]
			if !ok {
				deny(http.StatusUnauthorized)
				return
			}
			writeJSON(w, 200, map[string]any{"status": map[string]any{"userInfo": map[string]any{"username": u}}})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/namespaces/korepilot/secrets/korepilot-passwords":
			if tok != "svc" {
				deny(http.StatusForbidden)
				return
			}
			if hashes == nil {
				deny(http.StatusNotFound)
				return
			}
			writeJSON(w, 200, map[string]any{"data": hashes})
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/api/v1/namespaces/korepilot/serviceaccounts/"):
			var in struct {
				Spec struct{ ExpirationSeconds int64 } `json:"spec"`
			}
			_ = json.NewDecoder(r.Body).Decode(&in)
			if tok != "svc" || r.URL.Path != "/api/v1/namespaces/korepilot/serviceaccounts/kosmos-alice/token" || in.Spec.ExpirationSeconds != 3600 {
				deny(http.StatusForbidden)
				return
			}
			writeJSON(w, 201, map[string]any{"status": map[string]any{"token": "tok-alice", "expirationTimestamp": time.Now().Add(time.Hour)}})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/namespaces/korepilot/serviceaccounts/kosmos-alice":
			if tok != "tok-alice" {
				deny(http.StatusForbidden)
				return
			}
			writeJSON(w, 200, map[string]any{"metadata": map[string]any{"annotations": map[string]string{
				vmNamespaceAnno: "kosmos-vms", emailAnno: "eric.martin@example.com"}}})
		default:
			deny(http.StatusForbidden)
		}
	}))
}

func testServer(t *testing.T, api *httptest.Server, passwordLogin bool) *server {
	t.Helper()
	s := &server{mode: "token", vmNS: "korepilot-vms", cluster: "in-cluster", tokenTTL: time.Hour}
	if err := s.initToken(api.URL, "", false, false); err != nil {
		t.Fatal(err)
	}
	if passwordLogin {
		f := filepath.Join(t.TempDir(), "token")
		if err := os.WriteFile(f, []byte("svc"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := s.initPasswords("korepilot", "korepilot-passwords", f, `{"Eric.Martin@example.com": "kosmos-alice", "eric.martin@example.org": "kosmos-bob"}`); err != nil {
			t.Fatal(err)
		}
	}
	return s
}

func hashOf(t *testing.T, pw string) []byte {
	h, err := bcrypt.GenerateFromPassword([]byte(pw), bcrypt.MinCost)
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func login(s *server, body string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	s.login(w, httptest.NewRequest(http.MethodPost, "/api/login", strings.NewReader(body)))
	return w
}

type ctxOut struct {
	VMNamespace string   `json:"vmNamespace"`
	Auth        authInfo `json:"auth"`
}

func contextsAs(t *testing.T, s *server, token string) ctxOut {
	t.Helper()
	r := httptest.NewRequest(http.MethodGet, "/api/contexts", nil)
	if token != "" {
		r.AddCookie(&http.Cookie{Name: tokenCookie, Value: token})
	}
	w := httptest.NewRecorder()
	s.contexts(w, r)
	var out ctxOut
	if err := json.NewDecoder(w.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestPasswordLogin(t *testing.T) {
	api := fakeAPI(t, map[string][]byte{
		"kosmos-alice": hashOf(t, "correct horse"),
		"kosmos-bob":   hashOf(t, "bob password"), // has a hash, but the chart doesn't let KorePilot issue his tokens
	})
	defer api.Close()
	s := testServer(t, api, true)

	if w := login(s, `{"username":"kosmos-alice","password":"correct horse"}`); w.Code != 200 {
		t.Fatalf("good password: %d %s", w.Code, w.Body)
	} else if c := w.Result().Cookies(); len(c) != 1 || c[0].Value != "tok-alice" || !c[0].HttpOnly || c[0].MaxAge <= 0 || c[0].MaxAge > 3600 {
		t.Fatalf("cookie: %+v", c)
	}
	for _, tc := range []struct {
		name, body string
		code       int
	}{
		{"wrong password", `{"username":"kosmos-alice","password":"nope"}`, 401},
		{"unknown account", `{"username":"kosmos-eve","password":"correct horse"}`, 401},
		{"bad name", `{"username":"../secrets/x","password":"correct horse"}`, 401},
		{"no password", `{"username":"kosmos-alice"}`, 401},
		{"account not issuable", `{"username":"kosmos-bob","password":"bob password"}`, 403},
	} {
		if w := login(s, tc.body); w.Code != tc.code {
			t.Errorf("%s: got %d %s, want %d", tc.name, w.Code, w.Body, tc.code)
		} else if len(w.Result().Cookies()) != 0 {
			t.Errorf("%s: set a cookie", tc.name)
		}
	}
	// emails: exact match, trimmed and case-insensitive; a similar address is another (unknown) login
	if w := login(s, `{"username":"  ERIC.Martin@Example.COM ","password":"correct horse"}`); w.Code != 200 {
		t.Fatalf("email: %d %s", w.Code, w.Body)
	}
	for _, other := range []string{"eric.martin@example.co", "eric.martin.e@example.net", "martin@example.com", "eric.martin@example.com.evil"} {
		if w := login(s, `{"username":"`+other+`","password":"correct horse"}`); w.Code != 401 {
			t.Errorf("%s: got %d %s, want 401", other, w.Code, w.Body)
		}
	}
	// another email maps to another account, with its own password
	if w := login(s, `{"username":"eric.martin@example.org","password":"correct horse"}`); w.Code != 401 {
		t.Errorf("example.org with example.com's password: got %d", w.Code)
	}
	// a token still signs in as before
	if w := login(s, `{"token":"tok-admin"}`); w.Code != 200 {
		t.Fatalf("token: %d %s", w.Code, w.Body)
	}
}

func TestPasswordLockout(t *testing.T) {
	api := fakeAPI(t, map[string][]byte{"kosmos-alice": hashOf(t, "correct horse")})
	defer api.Close()
	s := testServer(t, api, true)
	for i := 1; i < maxFails; i++ { // one failure fewer than the limit…
		login(s, `{"username":"kosmos-alice","password":"nope"}`)
	}
	if w := login(s, `{"username":"kosmos-alice","password":"correct horse"}`); w.Code != 200 {
		t.Fatalf("before the limit: %d %s", w.Code, w.Body) // …and a success resets the count
	}
	for i := 0; i < maxFails; i++ {
		login(s, `{"username":"kosmos-alice","password":"nope"}`)
	}
	if w := login(s, `{"username":"kosmos-alice","password":"correct horse"}`); w.Code != http.StatusTooManyRequests {
		t.Fatalf("locked: got %d %s", w.Code, w.Body)
	}
	s.pw.fails["kosmos-alice"].since = time.Now().Add(-failWindow - time.Second)
	if w := login(s, `{"username":"kosmos-alice","password":"correct horse"}`); w.Code != 200 {
		t.Fatalf("after the window: %d %s", w.Code, w.Body)
	}
}

func TestNoPasswordSecret(t *testing.T) {
	api := fakeAPI(t, nil) // Secret not created yet
	defer api.Close()
	s := testServer(t, api, true)
	if w := login(s, `{"username":"kosmos-alice","password":"correct horse"}`); w.Code != 401 {
		t.Fatalf("got %d %s", w.Code, w.Body)
	}
}

func TestPasswordLoginOff(t *testing.T) {
	api := fakeAPI(t, nil)
	defer api.Close()
	s := testServer(t, api, false)
	if w := login(s, `{"username":"kosmos-alice","password":"correct horse"}`); w.Code != 404 {
		t.Fatalf("got %d %s", w.Code, w.Body)
	}
	if c := contextsAs(t, s, ""); c.Auth.Password {
		t.Fatal("contexts offers password sign-in")
	}
}

func TestAccountNamespace(t *testing.T) {
	api := fakeAPI(t, nil)
	defer api.Close()
	s := testServer(t, api, true)
	if c := contextsAs(t, s, "tok-alice"); !c.Auth.Authenticated || c.VMNamespace != "kosmos-vms" || !c.Auth.Scoped || !c.Auth.Password || c.Auth.Login != "eric.martin@example.com" {
		t.Fatalf("tenant user: %+v", c)
	}
	if c := contextsAs(t, s, "tok-admin"); !c.Auth.Authenticated || c.VMNamespace != "korepilot-vms" || c.Auth.Scoped || c.Auth.Login != "" {
		t.Fatalf("administrator: %+v", c)
	}
	if c := contextsAs(t, s, "expired"); c.Auth.Authenticated || c.VMNamespace != "korepilot-vms" {
		t.Fatalf("bad token: %+v", c)
	}
}
