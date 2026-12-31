package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

// What a pod answers through the API server must not act on KorePilot's origin, nor see the session.
func TestProxiedPagesAreInert(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cookie") != "" {
			t.Error("the cookie reached the API server")
		}
		if got := r.Header.Get("Authorization"); got != "Bearer tok" {
			t.Errorf("Authorization = %q", got)
		}
		w.Header().Set("Content-Type", "text/html")
		w.Header().Set("Content-Security-Policy", "default-src *")
		w.Header().Set("Content-Disposition", `attachment; filename="a.img.gz"`)
		w.Header().Set("Set-Cookie", tokenCookie+"=other; Path=/")
		_, _ = io.WriteString(w, "<script>1</script>")
	}))
	defer api.Close()
	s := &server{mode: "token", cluster: "c"}
	if err := s.initToken(api.URL, "", false, false); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest(http.MethodGet, "/k8s/c/api/v1/namespaces/n/pods/p:80/proxy/", nil)
	r.AddCookie(&http.Cookie{Name: tokenCookie, Value: "tok"})
	w := httptest.NewRecorder()
	s.k8s(w, r)
	h := w.Result().Header
	if w.Code != 200 || h.Get("Content-Security-Policy") != "sandbox" || h.Get("X-Content-Type-Options") != "nosniff" || h.Get("Set-Cookie") != "" {
		t.Errorf("code %d, headers %v", w.Code, h)
	}
	if h.Get("Content-Disposition") == "" || w.Body.String() != "<script>1</script>" {
		t.Errorf("the answer was changed: %v %q", h, w.Body.String())
	}
}
