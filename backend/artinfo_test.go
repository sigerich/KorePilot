package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/md5"
	"encoding/hex"
	"fmt"
	"strings"
	"testing"
	"time"
)

func cvdFile(body []byte, sum string) []byte {
	if sum == "" {
		m := md5.Sum(body)
		sum = hex.EncodeToString(m[:])
	}
	h := fmt.Sprintf("ClamAV-VDB:23 Dec 2026 06-28 +0000:28220:355843:90:%s:c2lnbmF0dXJl:svc.clamav-publisher:1798007288", sum)
	head := make([]byte, 512)
	copy(head, h)
	for i := len(h); i < 512; i++ {
		head[i] = ' '
	}
	return append(head, body...)
}

type tarFile struct {
	name string
	body []byte
	size int64 // when body is nil: a file of this many zero bytes
}

func tgz(t *testing.T, files ...tarFile) []byte {
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for _, f := range files {
		size := int64(len(f.body))
		if f.body == nil {
			size = f.size
		}
		if err := tw.WriteHeader(&tar.Header{Name: f.name, Mode: 0o644, Size: size, Typeflag: tar.TypeReg}); err != nil {
			t.Fatal(err)
		}
		if f.body != nil {
			tw.Write(f.body)
		} else {
			tw.Write(make([]byte, size))
		}
	}
	tw.Close()
	gz.Close()
	return buf.Bytes()
}

const rules = `# Emerging Threats
#  VERSION 7843
alert http $HOME_NET any -> $EXTERNAL_NET any (msg:"ET MALWARE One"; sid:2000001; rev:1; metadata:created_at 2020_01_01, updated_at 2026_12_20;)
alert tcp any any -> any any (msg:"ET POLICY Two"; sid:2000002; rev:3; metadata:updated_at 2025_03_04;)
#alert tcp any any -> any any (msg:"ET GAMES Three"; sid:2000003; rev:1; metadata:updated_at 2026_12_22;)
# a comment that mentions alert http
`

func TestArtifactInfo(t *testing.T) {
	ctx := context.Background()
	b, err := newFSBlobs(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	st := newArtifactStore(b, "http://x/artifacts/", 0)
	put := func(p string, data []byte) {
		t.Helper()
		if _, err := st.save(ctx, p, bytes.NewReader(data), int64(len(data)), true); err != nil {
			t.Fatal(err)
		}
	}
	meta := []byte(`{"Version":2,"NextUpdate":"2026-12-24T01:00:00Z","UpdatedAt":"2026-12-23T13:00:00Z","DownloadedAt":"0001-01-01T00:00:00Z"}`)
	etTgz := tgz(t, tarFile{name: "rules/LICENSE", body: []byte("bsd")}, tarFile{name: "rules/emerging-malware.rules", body: []byte(rules)}, tarFile{name: "rules/emerging-games.rules", body: []byte(rules)})
	etSum := md5.Sum(etTgz)
	put("clamav/daily.cvd", cvdFile([]byte("the signatures"), ""))
	put("clamav/bad.cvd", cvdFile([]byte("the signatures"), strings.Repeat("0", 32)))
	put("clamav/notclam.cvd", []byte("hello"))
	put("trivy/db.tar.gz", tgz(t, tarFile{name: "trivy.db", size: 1 << 20}, tarFile{name: "metadata.json", body: meta}))
	put("trivy/java/javadb.tar.gz", tgz(t, tarFile{name: "trivy-java.db", size: 4096}, tarFile{name: "metadata.json", body: []byte(`{"Version":1,"UpdatedAt":"2026-12-20T00:00:00Z"}`)}))
	put("trivy/metadata.json", meta)
	put("other/metadata.json", []byte(`{"name":"x"}`))
	put("suricata/emerging.rules.tar.gz", etTgz)
	put("suricata/emerging.rules.tar.gz.md5", []byte(hex.EncodeToString(etSum[:])+"\n"))
	put("suricata/local.rules", []byte(rules))
	put("suricata/version.txt", []byte("11362\n"))
	put("other/installer.tar.gz", tgz(t, tarFile{name: "a.bin", body: []byte("x")}))
	put("other/bad.tgz", []byte("not gzip"))
	put("other/readme.txt", []byte("hi"))
	put("other/data.bin", []byte("payload"))
	put("other/data.bin.md5", []byte("0123456789abcdef0123456789abcdef  data.bin\n"))

	yes, no := true, false
	cases := map[string]artInfo{
		"clamav/daily.cvd":         {Kind: "clamav", Name: "daily", Version: "28220", Signatures: 355843, FLevel: 90, Builder: "svc.clamav-publisher", Built: "2026-12-23T06:28:08Z", MD5: "header", MD5OK: &yes},
		"clamav/bad.cvd":           {Kind: "clamav", Name: "bad", Version: "28220", Signatures: 355843, FLevel: 90, Builder: "svc.clamav-publisher", Built: "2026-12-23T06:28:08Z", MD5: "header", MD5OK: &no},
		"clamav/notclam.cvd":       {},
		"trivy/db.tar.gz":          {Kind: "trivy", Name: "trivy.db", Version: "2", Built: "2026-12-23T13:00:00Z", NextUpdate: "2026-12-24T01:00:00Z", DBSize: 1 << 20},
		"trivy/java/javadb.tar.gz": {Kind: "trivy", Name: "trivy-java.db", Version: "1", Built: "2026-12-20T00:00:00Z", DBSize: 4096},
		"trivy/metadata.json":      {Kind: "trivy", Version: "2", Built: "2026-12-23T13:00:00Z", NextUpdate: "2026-12-24T01:00:00Z"},
		"other/metadata.json":      {},
		"suricata/emerging.rules.tar.gz": {Kind: "suricata", Name: "ET Open", Signatures: 4, Disabled: 2, RuleFiles: 2, Built: "2026-12-22T00:00:00Z",
			MD5: "emerging.rules.tar.gz.md5", MD5OK: &yes},
		"suricata/local.rules":   {Kind: "suricata", Name: "ET Open", Signatures: 2, Disabled: 1, Built: "2026-12-22T00:00:00Z"},
		"suricata/version.txt":   {Kind: "version", Version: "11362"},
		"other/installer.tar.gz": {},
		"other/bad.tgz":          {},
		"other/readme.txt":       {},
		"other/data.bin":         {MD5: "data.bin.md5", MD5OK: &no},
	}
	for p, want := range cases {
		got, pending, err := st.info(ctx, p)
		if err != nil || pending {
			t.Fatalf("%s: err %v pending %v", p, err, pending)
		}
		if g, w := fmt.Sprintf("%+v %v", strip(got), ptr(got.MD5OK)), fmt.Sprintf("%+v %v", strip(want), ptr(want.MD5OK)); g != w {
			t.Errorf("%s:\n got %s\nwant %s", p, g, w)
		}
	}
	if _, _, err := st.info(ctx, "nope.cvd"); err == nil {
		t.Error("missing file: no error")
	}

	// Replaced: read again.
	put("suricata/version.txt", []byte("11363\n"))
	if got, _, _ := st.info(ctx, "suricata/version.txt"); got.Version != "11363" {
		t.Errorf("after replace: %+v", got)
	}
}

func TestArtifactInfoPending(t *testing.T) {
	ctx := context.Background()
	b, _ := newFSBlobs(t.TempDir())
	st := newArtifactStore(b, "http://x/artifacts/", 0)
	st.infos.wait = 0
	data := []byte(rules)
	st.save(ctx, "a.rules", bytes.NewReader(data), int64(len(data)), false)
	st.infos.sem <- struct{}{} // another file is being read
	if _, pending, _ := st.info(ctx, "a.rules"); !pending {
		t.Fatal("not pending while another file is read")
	}
	<-st.infos.sem
	deadline := time.Now().Add(5 * time.Second)
	for {
		got, pending, _ := st.info(ctx, "a.rules")
		if !pending {
			if got.Signatures != 2 {
				t.Errorf("got %+v", got)
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("still pending")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func strip(i artInfo) artInfo { i.MD5OK = nil; return i }

func ptr(b *bool) string {
	if b == nil {
		return "-"
	}
	return fmt.Sprint(*b)
}
