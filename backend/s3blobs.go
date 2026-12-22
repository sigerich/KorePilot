// S3 storage for the image and artifact stores, with the standard AWS SDK: any S3 API (RustFS, MinIO, Ceph
// RGW, AWS). Path-style addressing, and checksums only where the API requires them, which S3-compatible
// servers handle best.
//
// Credentials: from a Kubernetes Secret, read with KorePilot's own token (the chart lets its pod get that
// one Secret, in whichever namespace it is, e.g. the one RustFS's clients already use), cached a few
// minutes so a rotation is followed. Without -s3-secret: the standard AWS chain (AWS_ACCESS_KEY_ID /
// AWS_SECRET_ACCESS_KEY, ~/.aws/credentials, …).
//
// Uploads go through the SDK's multipart uploader: an object appears only once complete, like the temp file
// + rename of the directory store, and memory stays at a few parts whatever the size.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/feature/s3/manager"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	"github.com/aws/smithy-go"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
)

const (
	s3PartSize    = 8 << 20 // 8 MiB parts, 2 in flight: an upload holds ~24 MiB (larger parts past 80 GB)
	s3Concurrency = 2
	s3MaxParts    = 9000 // S3 allows 10000; keep a margin for a Content-Length that undercounts
	credsTTL      = 5 * time.Minute
)

type s3Config struct {
	endpoint, region, bucket, prefix string
	secretNS, secretName             string // empty: the standard AWS chain
	accessKeyKey, secretKeyKey       string // keys of the Secret; empty: detected
}

type s3Blobs struct {
	c      *s3.Client
	up     *manager.Uploader
	bucket string
	prefix string // ends in "/" unless empty: images/, artifacts/, under the configured prefix
}

func (b *s3Blobs) where() string { return "s3://" + b.bucket + "/" + b.prefix }

func newS3Client(ctx context.Context, cfg s3Config, creds aws.CredentialsProvider) (*s3.Client, error) {
	if cfg.bucket == "" {
		return nil, errors.New("-s3-bucket is required")
	}
	opts := []func(*config.LoadOptions) error{config.WithRegion(cfg.region)}
	if creds != nil {
		opts = append(opts, config.WithCredentialsProvider(aws.NewCredentialsCache(creds)))
	}
	ac, err := config.LoadDefaultConfig(ctx, opts...)
	if err != nil {
		return nil, err
	}
	ac.RequestChecksumCalculation = aws.RequestChecksumCalculationWhenRequired
	ac.ResponseChecksumValidation = aws.ResponseChecksumValidationWhenRequired
	c := s3.NewFromConfig(ac, func(o *s3.Options) {
		o.UsePathStyle = true
		if cfg.endpoint != "" {
			o.BaseEndpoint = aws.String(cfg.endpoint)
		}
	})
	// The bucket must be there; create it when we may (a fresh RustFS), else say what's wrong.
	if _, err := c.HeadBucket(ctx, &s3.HeadBucketInput{Bucket: &cfg.bucket}); err != nil {
		var nf *types.NotFound
		if !errors.As(err, &nf) {
			return nil, fmt.Errorf("bucket %s at %s: %w", cfg.bucket, cfg.endpoint, err)
		}
		if _, err := c.CreateBucket(ctx, &s3.CreateBucketInput{Bucket: &cfg.bucket}); err != nil {
			return nil, fmt.Errorf("bucket %s does not exist and could not be created: %w", cfg.bucket, err)
		}
		log.Printf("s3: created bucket %s", cfg.bucket)
	}
	return c, nil
}

func newS3Blobs(c *s3.Client, bucket, prefix string) *s3Blobs {
	up := manager.NewUploader(c, func(u *manager.Uploader) { u.PartSize, u.Concurrency = s3PartSize, s3Concurrency })
	return &s3Blobs{c: c, up: up, bucket: bucket, prefix: prefix}
}

// joinPrefix: "" + "images" -> "images/"; "korepilot" + "images" -> "korepilot/images/".
func joinPrefix(base, sub string) string {
	base = strings.Trim(base, "/")
	if base == "" {
		return sub + "/"
	}
	return base + "/" + sub + "/"
}

func notFound(err error) bool {
	var nk *types.NoSuchKey
	var nf *types.NotFound
	var ae smithy.APIError
	return errors.As(err, &nk) || errors.As(err, &nf) || (errors.As(err, &ae) && (ae.ErrorCode() == "NoSuchKey" || ae.ErrorCode() == "NotFound"))
}

func (b *s3Blobs) list(ctx context.Context, prefix string) ([]blobInfo, error) {
	out := []blobInfo{}
	p := s3.NewListObjectsV2Paginator(b.c, &s3.ListObjectsV2Input{Bucket: &b.bucket, Prefix: aws.String(b.prefix + prefix)})
	for p.HasMorePages() {
		page, err := p.NextPage(ctx)
		if err != nil {
			return nil, err
		}
		for _, o := range page.Contents {
			key := strings.TrimPrefix(aws.ToString(o.Key), b.prefix)
			if !validKey(key) { // "folder" markers made by other tools, anything we'd never serve
				continue
			}
			out = append(out, blobInfo{key, aws.ToInt64(o.Size), aws.ToTime(o.LastModified).UTC()})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out, nil
}

func validKey(key string) bool {
	for _, s := range strings.Split(key, "/") {
		if !validKeyPart(s) {
			return false
		}
	}
	return true
}

func (b *s3Blobs) stat(ctx context.Context, key string) (blobInfo, error) {
	h, err := b.c.HeadObject(ctx, &s3.HeadObjectInput{Bucket: &b.bucket, Key: aws.String(b.prefix + key)})
	if err != nil {
		if notFound(err) {
			return blobInfo{}, fs.ErrNotExist
		}
		return blobInfo{}, err
	}
	return blobInfo{key, aws.ToInt64(h.ContentLength), aws.ToTime(h.LastModified).UTC()}, nil
}

func (b *s3Blobs) put(ctx context.Context, key string, r io.Reader, size int64, overwrite bool) (int64, error) {
	if folder, err := isFolder(ctx, b, key); err != nil {
		return 0, err
	} else if folder {
		return 0, errIsFolder
	}
	if !overwrite {
		if _, err := b.stat(ctx, key); err == nil {
			return 0, fs.ErrExist
		} else if !errors.Is(err, fs.ErrNotExist) {
			return 0, err
		}
	}
	cr := &countingReader{r: r}
	_, err := b.up.Upload(ctx, &s3.PutObjectInput{
		Bucket: &b.bucket, Key: aws.String(b.prefix + key), Body: cr, ContentType: aws.String("application/octet-stream"),
	}, func(u *manager.Uploader) { u.PartSize = partSize(size) })
	return cr.n, err // a failed multipart upload is aborted by the uploader: nothing half-written is left
}

// partSize: s3PartSize, or larger when a file of that size would need more than s3MaxParts parts.
// Unknown size (no Content-Length): s3PartSize, so up to ~75 GB.
func partSize(size int64) int64 {
	if p := (size + s3MaxParts - 1) / s3MaxParts; p > s3PartSize {
		return (p + 1<<20 - 1) &^ (1<<20 - 1) // whole MiB
	}
	return s3PartSize
}

type countingReader struct {
	r io.Reader
	n int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

func (b *s3Blobs) open(ctx context.Context, key string) (io.ReadSeekCloser, blobInfo, error) {
	info, err := b.stat(ctx, key)
	if err != nil {
		return nil, blobInfo{}, err
	}
	return &s3Reader{ctx: ctx, b: b, key: b.prefix + key, size: info.Size}, info, nil
}

func (b *s3Blobs) remove(ctx context.Context, key string) error {
	if _, err := b.stat(ctx, key); err != nil {
		return err
	}
	_, err := b.c.DeleteObject(ctx, &s3.DeleteObjectInput{Bucket: &b.bucket, Key: aws.String(b.prefix + key)})
	return err
}

func (b *s3Blobs) removePrefix(ctx context.Context, prefix string) (int, error) {
	n := 0
	p := s3.NewListObjectsV2Paginator(b.c, &s3.ListObjectsV2Input{Bucket: &b.bucket, Prefix: aws.String(b.prefix + prefix)})
	for p.HasMorePages() {
		page, err := p.NextPage(ctx)
		if err != nil {
			return n, err
		}
		for _, o := range page.Contents { // one by one: DeleteObjects needs Content-MD5, which not every server takes
			if _, err := b.c.DeleteObject(ctx, &s3.DeleteObjectInput{Bucket: &b.bucket, Key: o.Key}); err != nil {
				return n, err
			}
			n++
		}
	}
	return n, nil
}

// s3Reader: an object as an io.ReadSeeker for http.ServeContent. Each read after a seek is one ranged GET,
// so a client resuming a download (Range) costs one request, not the whole object.
type s3Reader struct {
	ctx  context.Context
	b    *s3Blobs
	key  string
	size int64
	off  int64
	body io.ReadCloser
}

func (r *s3Reader) Read(p []byte) (int, error) {
	if r.off >= r.size {
		return 0, io.EOF
	}
	if r.body == nil {
		o, err := r.b.c.GetObject(r.ctx, &s3.GetObjectInput{Bucket: &r.b.bucket, Key: &r.key, Range: aws.String(fmt.Sprintf("bytes=%d-", r.off))})
		if err != nil {
			return 0, err
		}
		r.body = o.Body
	}
	n, err := r.body.Read(p)
	r.off += int64(n)
	return n, err
}

func (r *s3Reader) Seek(offset int64, whence int) (int64, error) {
	var to int64
	switch whence {
	case io.SeekStart:
		to = offset
	case io.SeekCurrent:
		to = r.off + offset
	case io.SeekEnd:
		to = r.size + offset
	}
	if to < 0 {
		return 0, errors.New("negative position")
	}
	if to != r.off && r.body != nil {
		r.body.Close()
		r.body = nil
	}
	r.off = to
	return to, nil
}

func (r *s3Reader) Close() error {
	if r.body != nil {
		return r.body.Close()
	}
	return nil
}

/* ---------------- credentials from a Kubernetes Secret ---------------- */

// Key names tried, in order, when the chart doesn't name them: CDI's (also what KorePilot's DataVolume forms
// use), the AWS environment's, then common lower-case spellings.
var accessKeyNames = []string{"accessKeyId", "AWS_ACCESS_KEY_ID", "accessKey", "access-key", "access_key", "accesskey", "RUSTFS_ACCESS_KEY", "MINIO_ROOT_USER"}
var secretKeyNames = []string{"secretKey", "AWS_SECRET_ACCESS_KEY", "secretAccessKey", "secret-key", "secret_key", "secretkey", "RUSTFS_SECRET_KEY", "MINIO_ROOT_PASSWORD"}

// secretCreds reads the Secret on each Retrieve; aws.CredentialsCache calls it again once Expires is past.
type secretCreds struct {
	rt                         http.RoundTripper // KorePilot's own credentials
	host                       string            // API server URL
	ns, name                   string
	accessKeyKey, secretKeyKey string
}

func (c *secretCreds) Retrieve(ctx context.Context) (aws.Credentials, error) {
	u := strings.TrimSuffix(c.host, "/") + "/api/v1/namespaces/" + url.PathEscape(c.ns) + "/secrets/" + url.PathEscape(c.name)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return aws.Credentials{}, err
	}
	resp, err := (&http.Client{Transport: c.rt, Timeout: 15 * time.Second}).Do(req)
	if err != nil {
		return aws.Credentials{}, fmt.Errorf("read secret %s/%s: %w", c.ns, c.name, err)
	}
	defer resp.Body.Close()
	var sec struct {
		Data    map[string][]byte `json:"data"` // base64 in JSON: decoded by encoding/json
		Message string            `json:"message"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&sec); err != nil {
		return aws.Credentials{}, fmt.Errorf("read secret %s/%s: %w", c.ns, c.name, err)
	}
	if resp.StatusCode != http.StatusOK {
		return aws.Credentials{}, fmt.Errorf("read secret %s/%s: %d %s", c.ns, c.name, resp.StatusCode, sec.Message)
	}
	ak, err := pickKey(sec.Data, c.accessKeyKey, accessKeyNames)
	if err != nil {
		return aws.Credentials{}, fmt.Errorf("secret %s/%s, access key: %w", c.ns, c.name, err)
	}
	sk, err := pickKey(sec.Data, c.secretKeyKey, secretKeyNames)
	if err != nil {
		return aws.Credentials{}, fmt.Errorf("secret %s/%s, secret key: %w", c.ns, c.name, err)
	}
	return aws.Credentials{
		AccessKeyID: ak, SecretAccessKey: sk, Source: "secret " + c.ns + "/" + c.name,
		CanExpire: true, Expires: time.Now().Add(credsTTL),
	}, nil
}

// pickKey: the named key, or the first of the usual names; the error lists what the Secret has (names only).
func pickKey(data map[string][]byte, want string, names []string) (string, error) {
	if want != "" {
		names = []string{want}
	}
	for _, k := range names {
		if v := strings.TrimSpace(string(data[k])); v != "" {
			return v, nil
		}
	}
	have := make([]string, 0, len(data))
	for k := range data {
		have = append(have, k)
	}
	sort.Strings(have)
	return "", fmt.Errorf("none of %s (it has: %s)", strings.Join(names, ", "), strings.Join(have, ", "))
}

/* ---------------- wiring ---------------- */

type s3Client struct{ c *s3.Client }

// openS3 connects to the bucket. With a Secret, its keys are read as KorePilot itself: in a cluster with
// the pod's own (projected, rotated) token, on a workstation with the kubeconfig's current context.
func (s *server) openS3(cfg s3Config, tokenFile string) (*s3Client, error) {
	var creds aws.CredentialsProvider
	if cfg.secretName != "" {
		var rc *rest.Config
		if s.mode == "token" {
			if _, err := os.Stat(tokenFile); err != nil {
				return nil, fmt.Errorf("reading secret %s/%s needs KorePilot's own token (%v); the Helm chart mounts it with storage.s3.enabled", cfg.secretNS, cfg.secretName, err)
			}
			rc = &rest.Config{Host: s.apiServer.String(), BearerTokenFile: tokenFile, TLSClientConfig: s.tls}
		} else {
			var err error
			if rc, err = clientcmd.NewDefaultClientConfig(s.raw, &clientcmd.ConfigOverrides{}).ClientConfig(); err != nil {
				return nil, err
			}
		}
		rt, err := rest.TransportFor(rc)
		if err != nil {
			return nil, err
		}
		creds = &secretCreds{rt: rt, host: rc.Host, ns: cfg.secretNS, name: cfg.secretName, accessKeyKey: cfg.accessKeyKey, secretKeyKey: cfg.secretKeyKey}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	c, err := newS3Client(ctx, cfg, creds)
	if err != nil {
		return nil, err
	}
	src := "the standard AWS credentials"
	if cfg.secretName != "" {
		src = "secret " + cfg.secretNS + "/" + cfg.secretName
	}
	log.Printf("s3: bucket %s at %s, keys from %s", cfg.bucket, cfg.endpoint, src)
	return &s3Client{c: c}, nil
}
