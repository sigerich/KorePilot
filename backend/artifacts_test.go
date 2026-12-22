package main

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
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

// backends: the directory store always; an S3 bucket too when KOREPILOT_TEST_S3_ENDPOINT is set (with
// AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY), e.g. a RustFS in a container. Each test gets its own prefix.
func backends(t *testing.T) map[string]func(t *testing.T) blobs {
	m := map[string]func(t *testing.T) blobs{
		"dir": func(t *testing.T) blobs {
			b, err := newFSBlobs(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			return b
		},
	}
	if ep := os.Getenv("KOREPILOT_TEST_S3_ENDPOINT"); ep != "" {
		bucket := env("KOREPILOT_TEST_S3_BUCKET", "korepilot-test")
		m["s3"] = func(t *testing.T) blobs {
			ctx := context.Background()
			c, err := newS3Client(ctx, s3Config{endpoint: ep, region: "us-east-1", bucket: bucket}, nil)
			if err != nil {
				t.Fatal(err)
			}
			b := newS3Blobs(c, bucket, joinPrefix(fmt.Sprintf("test-%d", time.Now().UnixNano()), "artifacts"))
			t.Cleanup(func() { _, _ = b.removePrefix(ctx, "") })
			return b
		}
	}
	return m
}

func get(st *artifactStore, url string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	st.serve(w, httptest.NewRequest(http.MethodGet, url, nil))
	return w
}

func TestArtifactSaveServeRemove(t *testing.T) {
	for name, mk := range backends(t) {
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			st := newArtifactStore(mk(t), "http://files.test/artifacts/", 0)
			save := func(p, body string, overwrite bool) error {
				_, err := st.save(ctx, p, strings.NewReader(body), int64(len(body)), overwrite)
				return err
			}
			if err := save("clamav/daily.cvd", "db", false); err != nil {
				t.Fatal(err)
			}
			if err := save("clamav/daily.cvd", "db2", false); err == nil {
				t.Fatal("second save without overwrite must fail")
			}
			if err := save("clamav", "x", true); err != errIsFolder {
				t.Fatalf("saving over a folder: %v", err)
			}
			if err := save("clamav/daily.cvd/x", "x", false); err != errParentIsFile {
				t.Fatalf("saving under a file: %v", err)
			}
			if err := save("page.html", "<script>alert(1)</script>", false); err != nil {
				t.Fatal(err)
			}

			w := get(st, "/artifacts/clamav/daily.cvd")
			if w.Code != 200 || w.Body.String() != "db" {
				t.Fatalf("file: %d %q", w.Code, w.Body.String())
			}
			// a resumed download: one range
			w = httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/artifacts/clamav/daily.cvd", nil)
			req.Header.Set("Range", "bytes=1-")
			st.serve(w, req)
			if w.Code != http.StatusPartialContent || w.Body.String() != "b" {
				t.Fatalf("range: %d %q", w.Code, w.Body.String())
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
			for _, u := range []string{"/artifacts/../secret", "/artifacts/%2e%2e/secret", "/artifacts/.upload-123", "/artifacts/clamav/daily.cvd/", "/artifacts/nothing/"} {
				if w = get(st, u); w.Code != http.StatusNotFound {
					t.Errorf("%s: %d", u, w.Code)
				}
			}

			list, _ := st.list(ctx)
			if len(list) != 2 || list[0].Path != "clamav/daily.cvd" {
				t.Fatalf("list: %+v", list)
			}
			if err := st.remove(ctx, "clamav", false); err != errNotEmpty {
				t.Fatalf("remove non-empty folder: %v", err)
			}
			if err := st.remove(ctx, "clamav/daily.cvd", false); err != nil {
				t.Fatal(err)
			}
			if w = get(st, "/artifacts/clamav/"); w.Code != http.StatusNotFound {
				t.Fatalf("empty folder still listed: %d", w.Code)
			}
			save("cve/2026/a.json", "{}", false)
			save("cve/2026/b.json", "{}", false)
			if err := st.remove(ctx, "cve", true); err != nil {
				t.Fatal(err)
			}
			if list, _ = st.list(ctx); len(list) != 1 {
				t.Fatalf("after recursive remove: %+v", list)
			}
		})
	}
}

// The directory store never serves what lies outside it, nor an upload's temp file.
func TestFSBlobsStayInside(t *testing.T) {
	b, _ := newFSBlobs(t.TempDir())
	st := newArtifactStore(b, "http://files.test/artifacts/", 0)
	os.WriteFile(filepath.Join(filepath.Dir(b.dir), "secret"), []byte("s"), 0o600)
	os.WriteFile(filepath.Join(b.dir, ".upload-123"), []byte("half"), 0o600)
	for _, u := range []string{"/artifacts/../secret", "/artifacts/.upload-123"} {
		if w := get(st, u); w.Code != http.StatusNotFound {
			t.Errorf("%s: %d", u, w.Code)
		}
	}
	if l, _ := b.list(context.Background(), ""); len(l) != 0 {
		t.Errorf("temp file listed: %+v", l)
	}
	// and an empty folder disappears with its last file
	st.save(context.Background(), "a/b/c.txt", strings.NewReader("x"), 1, false)
	st.remove(context.Background(), "a/b/c.txt", false)
	if _, err := os.Stat(filepath.Join(b.dir, "a")); !os.IsNotExist(err) {
		t.Fatal("empty folder left behind")
	}
}

func TestArtifactsAPIKubeconfigMode(t *testing.T) {
	b, _ := newFSBlobs(t.TempDir())
	s := &server{mode: "kubeconfig", artifacts: newArtifactStore(b, "http://files.test/artifacts/", 0)}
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
	b, _ := newFSBlobs(t.TempDir())
	s := &server{mode: "token", artifacts: newArtifactStore(b, "http://files.test/artifacts/", 0)}
	w := httptest.NewRecorder()
	s.artifactsAPI(w, httptest.NewRequest(http.MethodPut, "/api/artifacts/x", strings.NewReader("x")))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("no token: %d", w.Code)
	}
}

func TestPickKey(t *testing.T) {
	d := map[string][]byte{"accessKeyId": []byte("AK"), "secretKey": []byte(" SK\n"), "other": nil}
	if v, _ := pickKey(d, "", accessKeyNames); v != "AK" {
		t.Errorf("access key: %q", v)
	}
	if v, _ := pickKey(d, "", secretKeyNames); v != "SK" {
		t.Errorf("secret key trimmed: %q", v)
	}
	if _, err := pickKey(d, "AWS_ACCESS_KEY_ID", accessKeyNames); err == nil || !strings.Contains(err.Error(), "it has: accessKeyId, other, secretKey") {
		t.Errorf("named key missing: %v", err)
	}
}
