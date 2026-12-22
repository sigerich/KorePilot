// Artifact store: files to hand out over plain HTTP to anyone who can reach its port — antivirus
// databases, CVE / vulnerability feeds, installers, configuration bundles. Kept in folders on the local
// filesystem (a PVC in the cluster), unlike the image store, which is flat and only for CDI importers.
//
//	GET    /api/artifacts                  -> {enabled, baseUrl, maxSize, files: [{path, size, modified}]}
//	PUT    /api/artifacts/{path}           raw body = the file (streamed to disk, ?overwrite=1 to replace);
//	                                       missing folders are created
//	DELETE /api/artifacts/{path}           a file, or a folder and all it holds with ?recursive=1
//	GET    /artifacts/{path}               -> the file (Range / HEAD supported), or a folder's listing
//
// Who may do what (token mode): listing needs a valid token; uploading and deleting need the verb
// (create / delete) on the resource "artifacts" of the API group "korepilot.io". No such API exists:
// RBAC still grants it, and a SelfSubjectAccessReview with the user's own token answers for it, so who
// manages artifacts is set with ordinary (Cluster)Roles. Scripts send their token as
// "Authorization: Bearer <token>" instead of the cookie.
//
// The file server has no authentication at all: it is public by design. By default it is on the UI port,
// so the files share the UI's address: KorePilot's Service in the cluster, the UI host through Envoy.
// -artifacts-listen puts it on a port of its own instead (never the image port). Files are never rendered
// by a browser, which matters on the UI's origin: no HTML or script content types, nosniff, a sandbox CSP
// (the session cookie is HttpOnly and SameSite=Strict besides).
package main

import (
	"errors"
	"fmt"
	"html"
	"io"
	"io/fs"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"k8s.io/apimachinery/pkg/api/resource"
)

const artifactsPrefix = "/artifacts/"
const maxArtifactDepth = 8 // folders deep, the file included

type artifactStore struct {
	dir     string
	baseURL string // where clients download from, ending in "/"
	maxSize int64  // 0 = no limit
}

type artifactInfo struct {
	Path     string    `json:"path"`
	Size     int64     `json:"size"`
	Modified time.Time `json:"modified"`
}

// cleanArtifactPath: "clamav/daily.cvd" -> itself; "", "..", "a//b", ".hidden", "/abs" -> not ok. Each part
// follows the image name rule (letters, digits, '.', '_', '-', starting with a letter or digit), so a path
// never leaves the store and never names an upload's temp file.
func cleanArtifactPath(p string) (string, bool) {
	parts := strings.Split(strings.TrimSuffix(p, "/"), "/")
	if p == "" || len(parts) > maxArtifactDepth {
		return "", false
	}
	for _, s := range parts {
		if !imageNameRE.MatchString(s) {
			return "", false
		}
	}
	return strings.Join(parts, "/"), true
}

func newArtifactStore(dir, baseURL string, maxSize int64) (*artifactStore, error) {
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return nil, err
	}
	// Uploads cut short by a restart leave their temp file behind, in any folder.
	_ = filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() && strings.HasPrefix(d.Name(), uploadPrefix) {
			_ = os.Remove(p)
		}
		return nil
	})
	if !strings.HasSuffix(baseURL, "/") {
		baseURL += "/"
	}
	return &artifactStore{dir: dir, baseURL: baseURL, maxSize: maxSize}, nil
}

func (st *artifactStore) abs(p string) string { return filepath.Join(st.dir, filepath.FromSlash(p)) }

// list: every file, as paths relative to the store; folders are what the paths imply.
func (st *artifactStore) list() ([]artifactInfo, error) {
	out := []artifactInfo{}
	err := filepath.WalkDir(st.dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(st.dir, p)
		if rel == "." {
			return nil
		}
		if _, ok := cleanArtifactPath(filepath.ToSlash(rel)); !ok {
			if d.IsDir() {
				return fs.SkipDir // nothing we'd serve lies below
			}
			return nil
		}
		if d.Type().IsRegular() {
			if fi, err := d.Info(); err == nil {
				out = append(out, artifactInfo{filepath.ToSlash(rel), fi.Size(), fi.ModTime().UTC()})
			}
		}
		return nil
	})
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out, err
}

// save streams body to a temp file next to the target and renames it into place: a client never
// downloads a half-uploaded file.
func (st *artifactStore) save(p string, body io.Reader, overwrite bool) (int64, error) {
	dst := st.abs(p)
	if fi, err := os.Stat(dst); err == nil {
		if fi.IsDir() {
			return 0, errIsFolder
		}
		if !overwrite {
			return 0, fs.ErrExist
		}
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o750); err != nil {
		return 0, err // e.g. a file already has the name of a folder in the path
	}
	tmp, err := os.CreateTemp(filepath.Dir(dst), uploadPrefix+"*")
	if err != nil {
		return 0, err
	}
	n, err := io.Copy(tmp, body)
	if err == nil {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Chmod(tmp.Name(), 0o640)
	}
	if err == nil {
		err = os.Rename(tmp.Name(), dst)
	}
	if err != nil {
		_ = os.Remove(tmp.Name())
		return 0, err
	}
	return n, nil
}

var errIsFolder = errors.New("a folder has that name")
var errNotEmpty = errors.New("the folder is not empty")

// remove deletes a file, or a folder (with all it holds only when recursive), then the folders it leaves
// empty: folders exist only as long as they hold something.
func (st *artifactStore) remove(p string, recursive bool) error {
	dst := st.abs(p)
	fi, err := os.Stat(dst)
	if err != nil {
		return err
	}
	switch {
	case !fi.IsDir():
		err = os.Remove(dst)
	case recursive:
		err = os.RemoveAll(dst)
	default:
		if err = os.Remove(dst); err != nil {
			err = errNotEmpty
		}
	}
	if err != nil {
		return err
	}
	for d := filepath.Dir(dst); d != st.dir && strings.HasPrefix(d, st.dir); d = filepath.Dir(d) {
		if os.Remove(d) != nil {
			break // not empty
		}
	}
	return nil
}

/* ---------------- HTTP: management API (UI port) ---------------- */

func (s *server) artifactsAPI(w http.ResponseWriter, r *http.Request) {
	raw := strings.TrimPrefix(strings.TrimPrefix(r.URL.Path, "/api/artifacts"), "/")
	if s.artifacts == nil {
		if r.Method == http.MethodGet && raw == "" {
			writeJSON(w, http.StatusOK, map[string]any{"enabled": false, "files": []artifactInfo{}})
			return
		}
		writeJSON(w, http.StatusNotFound, map[string]string{"message": "the artifact store is off (start korepilot with -artifacts-dir)"})
		return
	}
	token, ok := s.requireLogin(w, r)
	if !ok {
		return
	}
	if raw == "" {
		if r.Method != http.MethodGet {
			http.Error(w, "GET only", http.StatusMethodNotAllowed)
			return
		}
		list, err := s.artifacts.list()
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"message": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"enabled": true, "baseUrl": s.artifacts.baseURL, "maxSize": s.artifacts.maxSize, "files": list})
		return
	}
	p, ok := cleanArtifactPath(raw)
	if !ok {
		writeJSON(w, http.StatusBadRequest, map[string]string{"message": fmt.Sprintf(
			"artifact paths: up to %d parts separated by '/', each of letters, digits, '.', '_' and '-', starting with a letter or digit", maxArtifactDepth)})
		return
	}
	verb := map[string]string{http.MethodPut: "create", http.MethodDelete: "delete"}[r.Method]
	if verb == "" {
		http.Error(w, "PUT or DELETE", http.StatusMethodNotAllowed)
		return
	}
	if !s.mayManageArtifacts(w, r, token, verb) {
		return
	}
	if r.Method == http.MethodDelete {
		s.deleteArtifact(w, p, r.URL.Query().Get("recursive") == "1")
		return
	}
	s.uploadArtifact(w, r, p)
}

func (s *server) uploadArtifact(w http.ResponseWriter, r *http.Request, p string) {
	if s.artifacts.maxSize > 0 {
		if r.ContentLength > s.artifacts.maxSize {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"message": fmt.Sprintf("larger than the %d byte limit", s.artifacts.maxSize)})
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, s.artifacts.maxSize)
	}
	start := time.Now()
	n, err := s.artifacts.save(p, r.Body, r.URL.Query().Get("overwrite") == "1")
	switch {
	case errors.Is(err, fs.ErrExist):
		writeJSON(w, http.StatusConflict, map[string]string{"message": p + " already exists (add ?overwrite=1 to replace it)"})
	case errors.Is(err, errIsFolder):
		writeJSON(w, http.StatusConflict, map[string]string{"message": p + " is a folder"})
	case err != nil:
		log.Printf("artifact upload %s: %v", p, err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"message": "upload failed: " + err.Error()})
	case r.ContentLength >= 0 && n != r.ContentLength:
		_ = s.artifacts.remove(p, false)
		writeJSON(w, http.StatusBadRequest, map[string]string{"message": "upload incomplete"})
	default:
		log.Printf("artifact upload %s: %d bytes in %s", p, n, time.Since(start).Round(time.Second))
		writeJSON(w, http.StatusCreated, artifactInfo{Path: p, Size: n, Modified: time.Now().UTC()})
	}
}

func (s *server) deleteArtifact(w http.ResponseWriter, p string, recursive bool) {
	if err := s.artifacts.remove(p, recursive); err != nil {
		code := http.StatusInternalServerError
		switch {
		case errors.Is(err, fs.ErrNotExist):
			code = http.StatusNotFound
		case errors.Is(err, errNotEmpty):
			code = http.StatusConflict
		}
		writeJSON(w, code, map[string]string{"message": err.Error()})
		return
	}
	log.Printf("deleted artifact %s", p)
	w.WriteHeader(http.StatusNoContent)
}

// mayManageArtifacts: the user has verb on artifacts.korepilot.io, cluster-wide (see the top of this file).
func (s *server) mayManageArtifacts(w http.ResponseWriter, r *http.Request, token, verb string) bool {
	if s.mode != "token" {
		return true
	}
	review := map[string]any{
		"apiVersion": "authorization.k8s.io/v1",
		"kind":       "SelfSubjectAccessReview",
		"spec":       map[string]any{"resourceAttributes": map[string]string{"verb": verb, "group": "korepilot.io", "resource": "artifacts"}},
	}
	var out struct {
		Status struct {
			Allowed bool `json:"allowed"`
		} `json:"status"`
	}
	if code, err := s.apiPost(r, token, "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews", review, &out); err != nil {
		writeJSON(w, code, map[string]string{"message": err.Error()})
		return false
	}
	if !out.Status.Allowed {
		writeJSON(w, http.StatusForbidden, map[string]string{"message": "your account may not " + verb + " artifacts (it needs " + verb + " on artifacts.korepilot.io)"})
		return false
	}
	return true
}

/* ---------------- HTTP: public file server (artifacts port) ---------------- */

// safeType: the type from the extension, unless a browser would render or run it.
func safeType(name string) string {
	t := mime.TypeByExtension(path.Ext(name))
	if t == "" || strings.Contains(t, "html") || strings.Contains(t, "javascript") || strings.Contains(t, "xml") || strings.HasPrefix(t, "image/svg") {
		return "application/octet-stream"
	}
	return t
}

func (st *artifactStore) serve(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "GET or HEAD", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'")
	raw, err := url.PathUnescape(strings.TrimPrefix(r.URL.EscapedPath(), artifactsPrefix))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	p := ""
	if raw != "" {
		var ok bool
		if p, ok = cleanArtifactPath(raw); !ok {
			http.NotFound(w, r)
			return
		}
	}
	f, err := os.Open(st.abs(p))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		http.NotFound(w, r)
		return
	}
	if fi.IsDir() {
		if !strings.HasSuffix(r.URL.Path, "/") { // relative links in the listing need the slash
			http.Redirect(w, r, r.URL.Path+"/", http.StatusMovedPermanently)
			return
		}
		st.index(w, r, p, f)
		return
	}
	if !fi.Mode().IsRegular() || strings.HasSuffix(raw, "/") {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", safeType(fi.Name()))
	http.ServeContent(w, r, fi.Name(), fi.ModTime(), f) // Range, HEAD, If-Modified-Since
}

// index: a plain listing of a folder, for people and for mirroring tools (wget -r and the like).
func (st *artifactStore) index(w http.ResponseWriter, r *http.Request, p string, f *os.File) {
	ents, err := f.ReadDir(-1)
	if err != nil {
		http.Error(w, "cannot list", http.StatusInternalServerError)
		return
	}
	sort.Slice(ents, func(i, j int) bool {
		if ents[i].IsDir() != ents[j].IsDir() {
			return ents[i].IsDir()
		}
		return ents[i].Name() < ents[j].Name()
	})
	title := html.EscapeString(artifactsPrefix + p)
	var b strings.Builder
	fmt.Fprintf(&b, "<!doctype html><meta charset=utf-8><title>%s</title>"+
		"<style>body{font:14px system-ui,sans-serif;margin:2em}td{padding:2px 14px 2px 0}.n{text-align:right}</style>"+
		"<h1>%s</h1><table>", title, title)
	if p != "" {
		b.WriteString(`<tr><td><a href="../">../</a></td></tr>`)
	}
	for _, e := range ents {
		if !imageNameRE.MatchString(e.Name()) || !(e.IsDir() || e.Type().IsRegular()) {
			continue
		}
		fi, err := e.Info()
		if err != nil {
			continue
		}
		name, size := e.Name(), fmt.Sprint(fi.Size())
		if e.IsDir() {
			name, size = name+"/", ""
		}
		fmt.Fprintf(&b, `<tr><td><a href="%s">%s</a></td><td class=n>%s</td><td>%s</td></tr>`,
			html.EscapeString(url.PathEscape(e.Name())+strings.TrimPrefix(name, e.Name())), html.EscapeString(name), size, fi.ModTime().UTC().Format(time.RFC3339))
	}
	b.WriteString("</table>")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	if r.Method == http.MethodHead {
		return
	}
	_, _ = io.WriteString(w, b.String())
}

// setupArtifacts opens the store; the public URL defaults to the address /artifacts/ is served on.
func setupArtifacts(dir, baseURL, listen, uiListen, maxSize string) (*artifactStore, error) {
	var limit int64
	if maxSize != "" {
		q, err := resource.ParseQuantity(maxSize)
		if err != nil {
			return nil, fmt.Errorf("-artifacts-max-size: %w", err)
		}
		limit = q.Value()
	}
	if baseURL == "" {
		addr := listen
		if addr == "" {
			addr = uiListen
		}
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, fmt.Errorf("listen address %q: %w", addr, err)
		}
		if host == "" || host == "0.0.0.0" || host == "::" {
			host, _ = os.Hostname()
		}
		baseURL = "http://" + net.JoinHostPort(host, port) + artifactsPrefix
	}
	return newArtifactStore(dir, baseURL, limit)
}

// defaultArtifactsDir: outside a cluster, next to the image store; in a cluster the Helm chart sets
// KOREPILOT_ARTIFACTS_DIR to its PVC when artifactStore.enabled.
func defaultArtifactsDir(inCluster bool) string {
	if d := defaultImagesDir(inCluster); d != "" {
		return filepath.Join(filepath.Dir(d), "artifacts")
	}
	return ""
}
