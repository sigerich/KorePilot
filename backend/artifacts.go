// Artifact store: files to hand out over plain HTTP to anyone who can reach its port — antivirus
// databases, CVE / vulnerability feeds, installers, configuration bundles. Kept in folders on the local
// filesystem (a PVC in the cluster), unlike the image store, which is flat and only for CDI importers.
//
//	GET    /api/artifacts                  -> {enabled, baseUrl, maxSize, files: [{path, size, modified}]}
//	PUT    /api/artifacts/{path}           raw body = the file (streamed to disk, ?overwrite=1 to replace);
//	                                       missing folders are created
//	DELETE /api/artifacts/{path}           a file, or a folder and all it holds with ?recursive=1
//	GET    /api/artifacts/{path}?info=1    -> what the file is: ClamAV, Trivy, Suricata… (artinfo.go)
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
	"context"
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
	b       blobs      // a directory or an S3 bucket (blobs.go)
	baseURL string     // where clients in the cluster download from, ending in "/"
	maxSize int64      // 0 = no limit
	infos   *infoCache // what some files are (artinfo.go)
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

func newArtifactStore(b blobs, baseURL string, maxSize int64) *artifactStore {
	if !strings.HasSuffix(baseURL, "/") {
		baseURL += "/"
	}
	return &artifactStore{b: b, baseURL: baseURL, maxSize: maxSize, infos: newInfoCache()}
}

// list: every file, as paths relative to the store; folders are what the paths imply.
func (st *artifactStore) list(ctx context.Context) ([]artifactInfo, error) {
	l, err := st.b.list(ctx, "")
	out := make([]artifactInfo, 0, len(l))
	for _, f := range l {
		if _, ok := cleanArtifactPath(f.Key); ok {
			out = append(out, artifactInfo{f.Key, f.Size, f.Modified})
		}
	}
	return out, err
}

// save: a client never downloads a half-uploaded file (temp file + rename, or a multipart upload).
func (st *artifactStore) save(ctx context.Context, p string, body io.Reader, size int64, overwrite bool) (int64, error) {
	// a file can't also be a folder: "a/b" when "a" is a file (S3 would take both)
	parts := strings.Split(p, "/")
	for i := 1; i < len(parts); i++ {
		if _, err := st.b.stat(ctx, strings.Join(parts[:i], "/")); err == nil {
			return 0, errParentIsFile
		}
	}
	n, err := st.b.put(ctx, p, body, size, overwrite)
	if err == nil {
		st.infos.forget(p)
	}
	return n, err
}

var errIsFolder = errors.New("a folder has that name")
var errNotEmpty = errors.New("the folder is not empty")
var errParentIsFile = errors.New("a file has the name of a folder in that path")

// remove deletes a file, or a folder (with all it holds only when recursive). Folders exist only as long
// as they hold something.
func (st *artifactStore) remove(ctx context.Context, p string, recursive bool) error {
	defer st.infos.forget(p)
	if _, err := st.b.stat(ctx, p); err == nil {
		return st.b.remove(ctx, p)
	} else if !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	folder, err := isFolder(ctx, st.b, p)
	switch {
	case err != nil:
		return err
	case !folder:
		return fs.ErrNotExist
	case !recursive:
		return errNotEmpty
	}
	_, err = st.b.removePrefix(ctx, p+"/")
	return err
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
		list, err := s.artifacts.list(r.Context())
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
	if r.Method == http.MethodGet && r.URL.Query().Get("info") == "1" {
		s.artifactInfoAPI(w, r, p)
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
		s.deleteArtifact(w, r, p, r.URL.Query().Get("recursive") == "1")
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
	n, err := s.artifacts.save(r.Context(), p, r.Body, r.ContentLength, r.URL.Query().Get("overwrite") == "1")
	switch {
	case errors.Is(err, fs.ErrExist):
		writeJSON(w, http.StatusConflict, map[string]string{"message": p + " already exists (add ?overwrite=1 to replace it)"})
	case errors.Is(err, errIsFolder):
		writeJSON(w, http.StatusConflict, map[string]string{"message": p + " is a folder"})
	case errors.Is(err, errParentIsFile):
		writeJSON(w, http.StatusConflict, map[string]string{"message": p + ": " + err.Error()})
	case err != nil:
		log.Printf("artifact upload %s: %v", p, err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"message": "upload failed: " + err.Error()})
	case r.ContentLength >= 0 && n != r.ContentLength:
		_ = s.artifacts.remove(r.Context(), p, false)
		writeJSON(w, http.StatusBadRequest, map[string]string{"message": "upload incomplete"})
	default:
		log.Printf("artifact upload %s: %d bytes in %s", p, n, time.Since(start).Round(time.Second))
		writeJSON(w, http.StatusCreated, artifactInfo{Path: p, Size: n, Modified: time.Now().UTC()})
	}
}

func (s *server) deleteArtifact(w http.ResponseWriter, r *http.Request, p string, recursive bool) {
	if err := s.artifacts.remove(r.Context(), p, recursive); err != nil {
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

/* ---------------- HTTP: public file server (/artifacts/) ---------------- */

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
	ctx := r.Context()
	if p != "" {
		if f, info, err := st.b.open(ctx, p); err == nil {
			defer f.Close()
			if strings.HasSuffix(raw, "/") {
				http.NotFound(w, r)
				return
			}
			name := path.Base(p)
			w.Header().Set("Content-Type", safeType(name))
			http.ServeContent(w, r, name, info.Modified, f) // Range, HEAD, If-Modified-Since
			return
		} else if !errors.Is(err, fs.ErrNotExist) {
			log.Printf("artifact %s: %v", p, err)
			http.Error(w, "storage unavailable", http.StatusBadGateway)
			return
		}
	}
	// a folder: the root, or what some file's path implies
	pre := ""
	if p != "" {
		pre = p + "/"
	}
	files, err := st.b.list(ctx, pre)
	if err != nil {
		log.Printf("artifacts %s: %v", pre, err)
		http.Error(w, "storage unavailable", http.StatusBadGateway)
		return
	}
	if p != "" && len(files) == 0 {
		http.NotFound(w, r)
		return
	}
	if !strings.HasSuffix(r.URL.Path, "/") { // relative links in the listing need the slash
		http.Redirect(w, r, r.URL.Path+"/", http.StatusMovedPermanently)
		return
	}
	st.index(w, r, p, pre, files)
}

// index: a plain listing of a folder, for people and for mirroring tools (wget -r and the like).
func (st *artifactStore) index(w http.ResponseWriter, r *http.Request, p, pre string, files []blobInfo) {
	type entry struct {
		name     string
		dir      bool
		size     int64
		modified time.Time
	}
	by := map[string]*entry{}
	for _, f := range files {
		if _, ok := cleanArtifactPath(f.Key); !ok {
			continue
		}
		rest := strings.SplitN(strings.TrimPrefix(f.Key, pre), "/", 2)
		e := by[rest[0]]
		if e == nil {
			e = &entry{name: rest[0], dir: len(rest) > 1}
			by[rest[0]] = e
		}
		e.size += f.Size
		if f.Modified.After(e.modified) {
			e.modified = f.Modified
		}
	}
	ents := make([]*entry, 0, len(by))
	for _, e := range by {
		ents = append(ents, e)
	}
	sort.Slice(ents, func(i, j int) bool {
		if ents[i].dir != ents[j].dir {
			return ents[i].dir
		}
		return ents[i].name < ents[j].name
	})
	title := html.EscapeString(artifactsPrefix + pre)
	var b strings.Builder
	fmt.Fprintf(&b, "<!doctype html><meta charset=utf-8><title>%s</title>"+
		"<style>body{font:14px system-ui,sans-serif;margin:2em}td{padding:2px 14px 2px 0}.n{text-align:right}</style>"+
		"<h1>%s</h1><table>", title, title)
	if p != "" {
		b.WriteString(`<tr><td><a href="../">../</a></td></tr>`)
	}
	for _, e := range ents {
		href, name, size := url.PathEscape(e.name), e.name, fmt.Sprint(e.size)
		if e.dir {
			href, name, size = href+"/", name+"/", ""
		}
		fmt.Fprintf(&b, `<tr><td><a href="%s">%s</a></td><td class=n>%s</td><td>%s</td></tr>`,
			html.EscapeString(href), html.EscapeString(name), size, e.modified.UTC().Format(time.RFC3339))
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
func setupArtifacts(b blobs, baseURL, listen, uiListen, maxSize string) (*artifactStore, error) {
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
	return newArtifactStore(b, baseURL, limit), nil
}

// defaultArtifactsDir: outside a cluster, next to the image store; in a cluster the Helm chart sets
// KOREPILOT_ARTIFACTS_DIR to its PVC when artifactStore.enabled.
func defaultArtifactsDir(inCluster bool) string {
	if d := defaultImagesDir(inCluster); d != "" {
		return filepath.Join(filepath.Dir(d), "artifacts")
	}
	return ""
}
