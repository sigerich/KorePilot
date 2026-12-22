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
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"k8s.io/apimachinery/pkg/api/resource"
)

const uploadPrefix = ".upload-"

var imageNameRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$`)

type imageStore struct {
	b       blobs  // a directory or an S3 bucket (blobs.go); images are its top-level files
	baseURL string // how importer pods reach the file server, ending in "/"
	maxSize int64  // 0 = no limit
}

type imageInfo struct {
	Name     string    `json:"name"`
	Size     int64     `json:"size"`
	Modified time.Time `json:"modified"`
}

func newImageStore(b blobs, baseURL string, maxSize int64) *imageStore {
	if !strings.HasSuffix(baseURL, "/") {
		baseURL += "/"
	}
	return &imageStore{b: b, baseURL: baseURL, maxSize: maxSize}
}

func (st *imageStore) list(ctx context.Context) ([]imageInfo, error) {
	l, err := st.b.list(ctx, "")
	out := []imageInfo{}
	for _, f := range l {
		if imageNameRE.MatchString(f.Key) { // top level only
			out = append(out, imageInfo{f.Key, f.Size, f.Modified})
		}
	}
	return out, err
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
		list, err := s.images.list(r.Context())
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
		s.deleteImage(w, r, name)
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
	n, err := s.images.b.put(r.Context(), name, r.Body, r.ContentLength, r.URL.Query().Get("overwrite") == "1")
	switch {
	case errors.Is(err, fs.ErrExist):
		writeJSON(w, http.StatusConflict, map[string]string{"message": name + " already exists"})
	case err != nil:
		log.Printf("upload %s: %v", name, err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"message": "upload failed: " + err.Error()})
	case r.ContentLength >= 0 && n != r.ContentLength:
		_ = s.images.b.remove(r.Context(), name)
		writeJSON(w, http.StatusBadRequest, map[string]string{"message": "upload incomplete"})
	default:
		log.Printf("upload %s: %d bytes in %s", name, n, time.Since(start).Round(time.Second))
		writeJSON(w, http.StatusCreated, imageInfo{Name: name, Size: n, Modified: time.Now().UTC()})
	}
}

func (s *server) deleteImage(w http.ResponseWriter, r *http.Request, name string) {
	if err := s.images.b.remove(r.Context(), name); err != nil {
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
	f, info, err := st.b.open(r.Context(), name)
	if errors.Is(err, fs.ErrNotExist) {
		http.NotFound(w, r)
		return
	} else if err != nil {
		log.Printf("image %s: %v", name, err)
		http.Error(w, "storage unavailable", http.StatusBadGateway)
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	http.ServeContent(w, r, name, info.Modified, f) // Range + HEAD: CDI's importer uses both
}

// setupImages opens the store; the importer URL defaults to the address /images/ is served on.
func setupImages(b blobs, baseURL, imagesListen, uiListen, maxSize string) (*imageStore, error) {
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
	return newImageStore(b, baseURL, limit), nil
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
