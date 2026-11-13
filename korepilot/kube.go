package main

// Minimal Kubernetes REST client: JSON in/out, API errors decoded from metav1.Status.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type kube struct {
	conn   *kubeConn
	rt     http.RoundTripper
	client *http.Client
}

func newKube(c *kubeConn) *kube {
	rt := c.transport()
	return &kube{conn: c, rt: rt, client: &http.Client{Transport: rt, Timeout: 60 * time.Second}}
}

// apiError carries the API server's status code and message to the UI
type apiError struct {
	Code    int    `json:"code"`
	Reason  string `json:"reason,omitempty"`
	Message string `json:"message"`
}

func (e *apiError) Error() string { return fmt.Sprintf("%d %s: %s", e.Code, e.Reason, e.Message) }

func isNotFound(err error) bool {
	var ae *apiError
	return errors.As(err, &ae) && ae.Code == http.StatusNotFound
}

func (k *kube) url(path string, q url.Values) string {
	u := *k.conn.Server
	u.Path = strings.TrimSuffix(u.Path, "/") + path
	u.RawQuery = q.Encode()
	return u.String()
}

// do: body is marshalled to JSON unless it is []byte (sent as is); out may be nil,
// *json.RawMessage or any JSON target.
func (k *kube) do(ctx context.Context, method, path string, q url.Values, body, out any) error {
	var rd io.Reader
	switch b := body.(type) {
	case nil:
	case []byte:
		rd = bytes.NewReader(b)
	default:
		j, err := json.Marshal(b)
		if err != nil {
			return err
		}
		rd = bytes.NewReader(j)
	}
	req, err := http.NewRequestWithContext(ctx, method, k.url(path, q), rd)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	if rd != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := k.client.Do(req)
	if err != nil {
		return &apiError{Code: http.StatusBadGateway, Reason: "Unreachable", Message: err.Error()}
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode >= 300 {
		ae := &apiError{Code: resp.StatusCode, Message: strings.TrimSpace(string(data))}
		var st struct {
			Reason  string `json:"reason"`
			Message string `json:"message"`
		}
		if json.Unmarshal(data, &st) == nil && st.Message != "" {
			ae.Reason, ae.Message = st.Reason, st.Message
		}
		if ae.Message == "" {
			ae.Message = http.StatusText(resp.StatusCode)
		}
		return ae
	}
	if out == nil || len(data) == 0 {
		return nil
	}
	if raw, ok := out.(*json.RawMessage); ok {
		*raw = append((*raw)[:0], data...)
		return nil
	}
	return json.Unmarshal(data, out)
}

func (k *kube) get(ctx context.Context, path string, q url.Values, out any) error {
	return k.do(ctx, http.MethodGet, path, q, nil, out)
}

// --- API paths ------------------------------------------------------------------------

const (
	kvAPI  = "/apis/kubevirt.io/v1"
	subAPI = "/apis/subresources.kubevirt.io/v1"
	cdiAPI = "/apis/cdi.kubevirt.io/v1beta1"
	nadAPI = "/apis/k8s.cni.cncf.io/v1"
)

// nsPath: "<group>/namespaces/<ns>/<resource>" or "<group>/<resource>" for all namespaces
func nsPath(group, ns, resource string) string {
	if ns == "" {
		return group + "/" + resource
	}
	return group + "/namespaces/" + url.PathEscape(ns) + "/" + resource
}

func objPath(group, ns, resource, name string) string {
	return nsPath(group, ns, resource) + "/" + url.PathEscape(name)
}
