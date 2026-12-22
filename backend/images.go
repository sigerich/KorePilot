// Image store: disk images (cloud .img / .qcow2 / .iso, optionally .gz / .xz) uploaded through the UI,
// kept on the local filesystem (a PVC in the cluster) and served over plain HTTP for CDI's http importer,
// for clusters without S3.
//
//	GET    /api/images                  -> {enabled, baseUrl, images: [{name, size, modified}]}
//	PUT    /api/images/{name}?namespace=  raw body = the file (streamed to disk, ?overwrite=1 to replace)
//	DELETE /api/images/{name}?namespace=
//	GET    /images/{name}               -> the file (Range / HEAD supported), on -images-listen
//
// Who may do what (token mode): listing needs a valid token; uploading and deleting need the right to
// create DataVolumes in the namespace given (a SelfSubjectAccessReview with the user's own token).
// The file server has no authentication: it listens on its own port (-images-listen, :8081 in the Helm
// chart) that only the Service exposes inside the cluster, not the UI port Envoy routes to.
package main

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"k8s.io/apimachinery/pkg/api/resource"
)

const uploadPrefix = ".upload-"

var imageNameRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$`)

type imageStore struct {
	dir     string
	baseURL string // how importer pods reach the file server, ending in "/"
	maxSize int64  // 0 = no limit
}

type imageInfo struct {
	Name     string    `json:"name"`
	Size     int64     `json:"size"`
	Modified time.Time `json:"modified"`
}

func newImageStore(dir, baseURL string, maxSize int64) (*imageStore, error) {
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return nil, err
	}
	// Uploads cut short by a restart leave their temp file behind.
	stale, _ := filepath.Glob(filepath.Join(dir, uploadPrefix+"*"))
	for _, f := range stale {
		_ = os.Remove(f)
	}
	if !strings.HasSuffix(baseURL, "/") {
		baseURL += "/"
	}
	return &imageStore{dir: dir, baseURL: baseURL, maxSize: maxSize}, nil
}

func (st *imageStore) list() ([]imageInfo, error) {
	ents, err := os.ReadDir(st.dir)
	if err != nil {
		return nil, err
	}
	out := []imageInfo{}
	for _, e := range ents {
		if !e.Type().IsRegular() || !imageNameRE.MatchString(e.Name()) {
			continue
		}
		if fi, err := e.Info(); err == nil {
			out = append(out, imageInfo{e.Name(), fi.Size(), fi.ModTime().UTC()})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

// save streams body to a temp file and renames it into place, so a half-uploaded image is never served.
func (st *imageStore) save(name string, body io.Reader, overwrite bool) (int64, error) {
	dst := filepath.Join(st.dir, name)
	if _, err := os.Stat(dst); err == nil && !overwrite {
		return 0, fs.ErrExist
	}
	tmp, err := os.CreateTemp(st.dir, uploadPrefix+"*")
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

/* ---------------- HTTP: management API (UI port) ---------------- */

func (s *server) imagesAPI(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimPrefix(strings.TrimPrefix(r.URL.Path, "/api/images"), "/")
	if s.images == nil {
		if r.Method == http.MethodGet && name == "" {
			writeJSON(w, http.StatusOK, map[string]any{"enabled": false, "images": []imageInfo{}})
			return
		}
		writeJSON(w, http.StatusNotFound, map[string]string{"message": "the image store is off (start korepilot with -images-dir)"})
		return
	}
	token, ok := s.requireLogin(w, r)
	if !ok {
		return
	}
	if name == "" {
		if r.Method != http.MethodGet {
			http.Error(w, "GET only", http.StatusMethodNotAllowed)
			return
		}
		list, err := s.images.list()
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"message": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"enabled": true, "baseUrl": s.images.baseURL, "maxSize": s.images.maxSize, "images": list})
		return
	}
	if !imageNameRE.MatchString(name) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"message": "image names: letters, digits, '.', '_' and '-', starting with a letter or digit"})
		return
	}
	if r.Method != http.MethodPut && r.Method != http.MethodDelete {
		http.Error(w, "PUT or DELETE", http.StatusMethodNotAllowed)
		return
	}
	if !s.mayManageImages(w, r, token) {
		return
	}
	if r.Method == http.MethodDelete {
		s.deleteImage(w, name)
		return
	}
	s.uploadImage(w, r, name)
}

func (s *server) uploadImage(w http.ResponseWriter, r *http.Request, name string) {
	if s.images.maxSize > 0 {
		if r.ContentLength > s.images.maxSize {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"message": fmt.Sprintf("larger than the %d byte limit", s.images.maxSize)})
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, s.images.maxSize)
	}
	start := time.Now()
	n, err := s.images.save(name, r.Body, r.URL.Query().Get("overwrite") == "1")
	switch {
	case errors.Is(err, fs.ErrExist):
		writeJSON(w, http.StatusConflict, map[string]string{"message": name + " already exists"})
	case err != nil:
		log.Printf("upload %s: %v", name, err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"message": "upload failed: " + err.Error()})
	case r.ContentLength >= 0 && n != r.ContentLength:
		_ = os.Remove(filepath.Join(s.images.dir, name))
		writeJSON(w, http.StatusBadRequest, map[string]string{"message": "upload incomplete"})
	default:
		log.Printf("upload %s: %d bytes in %s", name, n, time.Since(start).Round(time.Second))
		writeJSON(w, http.StatusCreated, imageInfo{Name: name, Size: n, Modified: time.Now().UTC()})
	}
}

func (s *server) deleteImage(w http.ResponseWriter, name string) {
	if err := os.Remove(filepath.Join(s.images.dir, name)); err != nil {
		code := http.StatusInternalServerError
		if errors.Is(err, fs.ErrNotExist) {
			code = http.StatusNotFound
		}
		writeJSON(w, code, map[string]string{"message": err.Error()})
		return
	}
	log.Printf("deleted image %s", name)
	w.WriteHeader(http.StatusNoContent)
}

// requireLogin: in token mode, a token the API server accepts (the cookie alone proves nothing). Scripts
// (curl uploading a fresh antivirus database…) send "Authorization: Bearer <token>" instead of the cookie;
// a browser can't add that header to a cross-site request without CORS, which we don't allow.
func (s *server) requireLogin(w http.ResponseWriter, r *http.Request) (string, bool) {
	if s.mode != "token" {
		return "", true // kubeconfig mode: localOnly already limits this to the workstation owner
	}
	token := ""
	if h := r.Header.Get("Authorization"); strings.HasPrefix(h, "Bearer ") {
		token = strings.TrimSpace(strings.TrimPrefix(h, "Bearer "))
	} else if c, err := r.Cookie(tokenCookie); err == nil {
		token = c.Value
	}
	if token == "" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"message": "not logged in"})
		return "", false
	}
	if _, code, err := s.whoami(r, token); err != nil {
		if code == http.StatusUnauthorized {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"message": err.Error()})
		} else {
			writeJSON(w, http.StatusBadGateway, map[string]string{"message": err.Error()})
		}
		return "", false
	}
	return token, true
}

// mayManageImages: the user can create DataVolumes in ?namespace= (what an uploaded image is for).
func (s *server) mayManageImages(w http.ResponseWriter, r *http.Request, token string) bool {
	if s.mode != "token" {
		return true
	}
	ns := r.URL.Query().Get("namespace")
	if ns == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"message": "namespace is required"})
		return false
	}
	review := map[string]any{
		"apiVersion": "authorization.k8s.io/v1",
		"kind":       "SelfSubjectAccessReview",
		"spec": map[string]any{"resourceAttributes": map[string]string{
			"namespace": ns, "verb": "create", "group": "cdi.kubevirt.io", "resource": "datavolumes",
		}},
	}
	var out struct {
		Status struct {
			Allowed bool   `json:"allowed"`
			Reason  string `json:"reason"`
		} `json:"status"`
	}
	if code, err := s.apiPost(r, token, "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews", review, &out); err != nil {
		writeJSON(w, code, map[string]string{"message": err.Error()})
		return false
	}
	if !out.Status.Allowed {
		writeJSON(w, http.StatusForbidden, map[string]string{"message": "you can't create DataVolumes in " + ns + ", so you can't manage images either"})
		return false
	}
	return true
}

/* ---------------- HTTP: file server (importer port) ---------------- */

func (st *imageStore) serve(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "GET or HEAD", http.StatusMethodNotAllowed)
		return
	}
	name, err := url.PathUnescape(strings.TrimPrefix(r.URL.EscapedPath(), "/images/"))
	if err != nil || !imageNameRE.MatchString(name) {
		http.NotFound(w, r)
		return
	}
	f, err := os.Open(filepath.Join(st.dir, name))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	http.ServeContent(w, r, name, fi.ModTime(), f) // Range + HEAD: CDI's importer uses both
}

// setupImages opens the store; the importer URL defaults to the address /images/ is served on.
func setupImages(dir, baseURL, imagesListen, uiListen, maxSize string) (*imageStore, error) {
	var limit int64
	if maxSize != "" {
		q, err := resource.ParseQuantity(maxSize)
		if err != nil {
			return nil, fmt.Errorf("-images-max-size: %w", err)
		}
		limit = q.Value()
	}
	if baseURL == "" {
		addr := imagesListen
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
		baseURL = "http://" + net.JoinHostPort(host, port) + "/images/"
	}
	return newImageStore(dir, baseURL, limit)
}

// defaultImagesDir: outside a cluster the store is on, under the user's data directory
// ($XDG_DATA_HOME or ~/.local/share); in a cluster the Helm chart sets KOREPILOT_IMAGES_DIR to its PVC.
func defaultImagesDir(inCluster bool) string {
	if inCluster {
		return ""
	}
	if d := os.Getenv("XDG_DATA_HOME"); d != "" {
		return filepath.Join(d, "korepilot", "images")
	}
	if h, err := os.UserHomeDir(); err == nil {
		return filepath.Join(h, ".local", "share", "korepilot", "images")
	}
	return ""
}
