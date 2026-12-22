package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCleanArtifactPath(t *testing.T) {
	ok := map[string]string{"daily.cvd": "daily.cvd", "clamav/daily.cvd": "clamav/daily.cvd", "cve/2026/": "cve/2026"}
	for in, want := range ok {
		if got, good := cleanArtifactPath(in); !good || got != want {
			t.Errorf("%q: got %q %v, want %q", in, got, good, want)
		}
	}
	for _, in := range []string{"", "/", "/etc/passwd", "..", "a/../b", "a//b", ".hidden", "a/.upload-1", "a b", "a/b/c/d/e/f/g/h/i"} {
		if got, good := cleanArtifactPath(in); good {
			t.Errorf("%q accepted as %q", in, got)
		}
	}
}

func newTestArtifacts(t *testing.T) *artifactStore {
	st, err := newArtifactStore(t.TempDir(), "http://files.test/artifacts/", 0)
	if err != nil {
		t.Fatal(err)
	}
	return st
}

func get(st *artifactStore, url string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	st.serve(w, httptest.NewRequest(http.MethodGet, url, nil))
	return w
}

func TestArtifactSaveServeRemove(t *testing.T) {
	st := newTestArtifacts(t)
	if _, err := st.save("clamav/daily.cvd", strings.NewReader("db"), false); err != nil {
		t.Fatal(err)
	}
	if _, err := st.save("clamav/daily.cvd", strings.NewReader("db2"), false); err == nil {
		t.Fatal("second save without overwrite must fail")
	}
	if _, err := st.save("clamav", strings.NewReader("x"), true); err != errIsFolder {
		t.Fatalf("saving over a folder: %v", err)
	}
	if _, err := st.save("page.html", strings.NewReader("<script>alert(1)</script>"), false); err != nil {
		t.Fatal(err)
	}

	w := get(st, "/artifacts/clamav/daily.cvd")
	if w.Code != 200 || w.Body.String() != "db" {
		t.Fatalf("file: %d %q", w.Code, w.Body.String())
	}
	// never rendered by a browser
	w = get(st, "/artifacts/page.html")
	if ct := w.Header().Get("Content-Type"); ct != "application/octet-stream" || w.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("html served as %q", ct)
	}
	if !strings.Contains(w.Header().Get("Content-Security-Policy"), "sandbox") {
		t.Fatal("no sandbox CSP")
	}
	// folders: redirect to the slash, then a listing
	if w = get(st, "/artifacts/clamav"); w.Code != http.StatusMovedPermanently {
		t.Fatalf("folder without slash: %d", w.Code)
	}
	if w = get(st, "/artifacts/clamav/"); w.Code != 200 || !strings.Contains(w.Body.String(), `href="daily.cvd"`) {
		t.Fatalf("listing: %d %s", w.Code, w.Body.String())
	}
	if w = get(st, "/artifacts/"); !strings.Contains(w.Body.String(), `href="clamav/"`) {
		t.Fatalf("root listing: %s", w.Body.String())
	}
	// nothing outside the store, no temp files
	os.WriteFile(filepath.Join(filepath.Dir(st.dir), "secret"), []byte("s"), 0o600)
	os.WriteFile(filepath.Join(st.dir, ".upload-123"), []byte("half"), 0o600)
	for _, u := range []string{"/artifacts/../secret", "/artifacts/%2e%2e/secret", "/artifacts/.upload-123", "/artifacts/clamav/daily.cvd/"} {
		if w = get(st, u); w.Code != http.StatusNotFound {
			t.Errorf("%s: %d", u, w.Code)
		}
	}

	list, _ := st.list()
	if len(list) != 2 || list[0].Path != "clamav/daily.cvd" {
		t.Fatalf("list: %+v", list)
	}
	if err := st.remove("clamav", false); err != errNotEmpty {
		t.Fatalf("remove non-empty folder: %v", err)
	}
	if err := st.remove("clamav/daily.cvd", false); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(st.dir, "clamav")); !os.IsNotExist(err) {
		t.Fatal("empty folder left behind")
	}
	st.save("cve/2026/a.json", strings.NewReader("{}"), false)
	st.save("cve/2026/b.json", strings.NewReader("{}"), false)
	if err := st.remove("cve", true); err != nil {
		t.Fatal(err)
	}
	if list, _ = st.list(); len(list) != 1 {
		t.Fatalf("after recursive remove: %+v", list)
	}
}

func TestArtifactsAPIKubeconfigMode(t *testing.T) {
	s := &server{mode: "kubeconfig", artifacts: newTestArtifacts(t)}
	do := func(method, url, body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		s.artifactsAPI(w, httptest.NewRequest(method, url, strings.NewReader(body)))
		return w
	}
	if w := do(http.MethodPut, "/api/artifacts/a/b.txt", "hello"); w.Code != http.StatusCreated {
		t.Fatalf("put: %d %s", w.Code, w.Body.String())
	}
	if w := do(http.MethodPut, "/api/artifacts/a/b.txt", "again"); w.Code != http.StatusConflict {
		t.Fatalf("put again: %d", w.Code)
	}
	if w := do(http.MethodPut, "/api/artifacts/a/b.txt?overwrite=1", "again"); w.Code != http.StatusCreated {
		t.Fatalf("overwrite: %d", w.Code)
	}
	if w := do(http.MethodPut, "/api/artifacts/../x", "x"); w.Code != http.StatusBadRequest {
		t.Fatalf("bad path: %d", w.Code)
	}
	w := do(http.MethodGet, "/api/artifacts", "")
	if !strings.Contains(w.Body.String(), `"path":"a/b.txt"`) || !strings.Contains(w.Body.String(), `"enabled":true`) {
		t.Fatalf("list: %s", w.Body.String())
	}
	if w := do(http.MethodDelete, "/api/artifacts/a", ""); w.Code != http.StatusConflict {
		t.Fatalf("delete non-empty folder: %d", w.Code)
	}
	if w := do(http.MethodDelete, "/api/artifacts/a?recursive=1", ""); w.Code != http.StatusNoContent {
		t.Fatalf("delete folder: %d", w.Code)
	}
	r := get(s.artifacts, "/artifacts/a/b.txt")
	if b, _ := io.ReadAll(r.Body); r.Code != http.StatusNotFound {
		t.Fatalf("deleted file still served: %d %s", r.Code, b)
	}
}

func TestArtifactsAPITokenModeNeedsLogin(t *testing.T) {
	s := &server{mode: "token", artifacts: newTestArtifacts(t)}
	w := httptest.NewRecorder()
	s.artifactsAPI(w, httptest.NewRequest(http.MethodPut, "/api/artifacts/x", strings.NewReader("x")))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("no token: %d", w.Code)
	}
}
