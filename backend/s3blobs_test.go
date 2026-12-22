package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/aws/aws-sdk-go-v2/aws"
)

func TestPartSize(t *testing.T) {
	for _, c := range []struct{ size, want int64 }{
		{-1, s3PartSize}, {0, s3PartSize}, {40 << 20, s3PartSize}, {70 << 30, s3PartSize}, {200 << 30, 23 << 20},
	} {
		if got := partSize(c.size); got != c.want {
			t.Errorf("partSize(%d) = %d, want %d", c.size, got, c.want)
		} else if c.size > 0 && (c.size+got-1)/got > 10000 {
			t.Errorf("partSize(%d): %d parts", c.size, (c.size+got-1)/got)
		}
	}
}

// secretCreds reads the keys the way the pod does: GET the Secret from the API server with KorePilot's own token.
func TestSecretCreds(t *testing.T) {
	ak, sk := os.Getenv("AWS_ACCESS_KEY_ID"), os.Getenv("AWS_SECRET_ACCESS_KEY")
	if ak == "" {
		ak, sk = "AKFAKE", "fake-secret"
	}
	var gotAuth string
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		if r.URL.Path != "/api/v1/namespaces/kosmos-vms/secrets/s3-credentials" {
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"kind":"Status","message":"secrets \"x\" not found"}`)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string][]byte{"accessKeyId": []byte(ak), "secretKey": []byte(sk)}})
	}))
	defer api.Close()
	rt := roundTripperFunc(func(r *http.Request) (*http.Response, error) {
		r = r.Clone(r.Context())
		r.Header.Set("Authorization", "Bearer pod-token")
		return http.DefaultTransport.RoundTrip(r)
	})
	c := &secretCreds{rt: rt, host: api.URL, ns: "kosmos-vms", name: "s3-credentials"}
	got, err := c.Retrieve(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if got.AccessKeyID != ak || got.SecretAccessKey != sk || !got.CanExpire || gotAuth != "Bearer pod-token" {
		t.Fatalf("got %q / expires %v / auth %q", got.AccessKeyID, got.CanExpire, gotAuth)
	}
	if _, err := (&secretCreds{rt: rt, host: api.URL, ns: "kosmos-vms", name: "other"}).Retrieve(context.Background()); err == nil ||
		!strings.Contains(err.Error(), "404") {
		t.Fatalf("missing secret: %v", err)
	}
	if _, err := (&secretCreds{rt: rt, host: api.URL, ns: "kosmos-vms", name: "s3-credentials", accessKeyKey: "nope"}).Retrieve(context.Background()); err == nil ||
		strings.Contains(err.Error(), sk) {
		t.Fatalf("wrong key name: %v", err)
	}

	// and the S3 client signs with them, when there is a server to try
	ep := os.Getenv("KOREPILOT_TEST_S3_ENDPOINT")
	if ep == "" {
		return
	}
	t.Setenv("AWS_ACCESS_KEY_ID", "")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "")
	bucket := os.Getenv("KOREPILOT_TEST_S3_BUCKET")
	if bucket == "" {
		bucket = "korepilot-test"
	}
	cl, err := newS3Client(context.Background(), s3Config{endpoint: ep, region: "us-east-1", bucket: bucket}, aws.NewCredentialsCache(c))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := newS3Blobs(cl, bucket, "creds-test/").list(context.Background(), ""); err != nil {
		t.Fatal(err)
	}
}

type roundTripperFunc func(*http.Request) (*http.Response, error)

func (f roundTripperFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
