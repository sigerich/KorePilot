// What an artifact is, read from its content, for the Artifacts page: security feeds that air-gapped
// clusters mirror here, so people can see which version they hand out and whether it is fresh.
//
//		GET /api/artifacts/{path}?info=1 -> artInfo (202 {"pending":true} while it is being read)
//
//	  - ClamAV databases (.cvd, .cld, .cud): a 512-byte text header, "ClamAV-VDB:<build time>:<version>:
//	    <signatures>:<functionality level>:<MD5>:<digital signature>:<builder>:<build time in Unix seconds>".
//	    A .cvd's MD5 is that of everything after the header, which is checked.
//	  - Trivy databases: db.tar.gz (trivy.db) and javadb.tar.gz (trivy-java.db) as `oras pull` gets them from
//	    ghcr.io/aquasecurity/trivy-db:2 and trivy-java-db:1, and a loose metadata.json. The archive holds the
//	    database first and metadata.json last, so the whole archive is decompressed (a few seconds).
//	  - Suricata rules: a .rules file, or a .tar.gz / .tgz holding them (ET Open's emerging.rules.tar.gz):
//	    rules enabled and commented out, and the newest "updated_at" in their metadata.
//	  - version.txt holding just a number (ET Open publishes its ruleset revision that way).
//	  - Any of these with a "<name>.md5" next to it (ET Open's) gets its MD5 checked against it.
//
// Results are kept in memory per file (path, size, modification time, and the .md5's), read one at a time in
// the background: a request waits a few seconds, then answers "pending" and the page asks again. An archive
// that is none of the above is given up after its first few entries.
package main

import (
	"archive/tar"
	"bufio"
	"compress/gzip"
	"context"
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"errors"
	"hash"
	"io"
	"io/fs"
	"log"
	"net/http"
	"path"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

type artInfo struct {
	Kind       string `json:"kind,omitempty"`       // clamav, trivy, suricata, version; "" = not recognized
	Name       string `json:"name,omitempty"`       // clamav: daily…; trivy: trivy.db…; suricata: ET Open…
	Version    string `json:"version,omitempty"`    // clamav version, trivy schema, version.txt
	Built      string `json:"built,omitempty"`      // RFC 3339: build time, trivy UpdatedAt, newest rule update
	NextUpdate string `json:"nextUpdate,omitempty"` // trivy
	Signatures int64  `json:"signatures,omitempty"` // clamav signatures; suricata rules enabled
	Disabled   int64  `json:"disabled,omitempty"`   // suricata rules commented out
	RuleFiles  int    `json:"ruleFiles,omitempty"`  // suricata: .rules files in an archive
	FLevel     int    `json:"flevel,omitempty"`     // clamav: lowest engine functionality level
	Builder    string `json:"builder,omitempty"`
	DBSize     int64  `json:"dbSize,omitempty"` // trivy: the database unpacked
	MD5        string `json:"md5,omitempty"`    // what was checked: "header" (a .cvd) or the .md5 file's name
	MD5OK      *bool  `json:"md5ok,omitempty"`
	Error      string `json:"error,omitempty"`
}

var infoExtRE = regexp.MustCompile(`(?i)(\.(cvd|cld|cud|rules|tgz|tar\.gz)|(^|/)(metadata\.json|version\.txt))$`)

type infoEntry struct {
	size     int64
	mod, sum time.Time // the file's and its .md5's modification times
	done     chan struct{}
	info     artInfo
}

type infoCache struct {
	mu   sync.Mutex
	m    map[string]*infoEntry
	sem  chan struct{} // one file read at a time
	wait time.Duration // how long a request waits before answering "pending"
}

func newInfoCache() *infoCache {
	return &infoCache{m: map[string]*infoEntry{}, sem: make(chan struct{}, 1), wait: 3 * time.Second}
}

// info: what p is; pending while it is still being read.
func (st *artifactStore) info(ctx context.Context, p string) (artInfo, bool, error) {
	bi, err := st.b.stat(ctx, p)
	if err != nil {
		return artInfo{}, false, err
	}
	if !infoExtRE.MatchString(p) && !hasMD5(ctx, st.b, p) {
		return artInfo{}, false, nil
	}
	var sum time.Time
	if si, err := st.b.stat(ctx, p+".md5"); err == nil && si.Size <= 4096 {
		sum = si.Modified
	}
	c := st.infos
	c.mu.Lock()
	e := c.m[p]
	if e == nil || e.size != bi.Size || !e.mod.Equal(bi.Modified) || !e.sum.Equal(sum) {
		e = &infoEntry{size: bi.Size, mod: bi.Modified, sum: sum, done: make(chan struct{})}
		c.m[p] = e
		go func() {
			c.sem <- struct{}{}
			defer func() { <-c.sem }()
			start := time.Now()
			rctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
			defer cancel()
			e.info = st.analyze(rctx, p, !sum.IsZero())
			if d := time.Since(start); d > 2*time.Second {
				log.Printf("artifact info %s: %s in %s", p, e.info.Kind, d.Round(time.Second))
			}
			close(e.done)
		}()
	}
	c.mu.Unlock()
	select {
	case <-e.done:
		return e.info, false, nil
	case <-time.After(c.wait):
		return artInfo{}, true, nil
	case <-ctx.Done():
		return artInfo{}, true, nil
	}
}

func hasMD5(ctx context.Context, b blobs, p string) bool {
	_, err := b.stat(ctx, p+".md5")
	return err == nil
}

// forget drops what was read about p (it was replaced or deleted).
func (c *infoCache) forget(p string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for k := range c.m {
		if k == p || strings.HasPrefix(k, p+"/") {
			delete(c.m, k)
		}
	}
}

var md5HexRE = regexp.MustCompile(`(?i)\b[0-9a-f]{32}\b`)
var versionRE = regexp.MustCompile(`^[0-9][0-9.]*$`)

func (st *artifactStore) analyze(ctx context.Context, p string, withSum bool) artInfo {
	var want string
	if withSum {
		if f, _, err := st.b.open(ctx, p+".md5"); err == nil {
			b, _ := io.ReadAll(io.LimitReader(f, 4096))
			f.Close()
			want = strings.ToLower(md5HexRE.FindString(string(b)))
		}
	}
	f, _, err := st.b.open(ctx, p)
	if err != nil {
		return artInfo{Error: err.Error()}
	}
	defer f.Close()
	var h hash.Hash
	var r io.Reader = bufio.NewReaderSize(f, 1<<20)
	if want != "" {
		h = md5.New()
		r = io.TeeReader(r, h)
	}
	info, err := readInfo(r, path.Base(p))
	if err != nil && info.Error == "" {
		info.Error = err.Error()
	}
	if h != nil && err == nil {
		if _, err := io.Copy(io.Discard, r); err == nil { // the rest, for the hash
			ok := hex.EncodeToString(h.Sum(nil)) == want
			info.MD5, info.MD5OK = path.Base(p)+".md5", &ok
		}
	}
	return info
}

func readInfo(r io.Reader, name string) (artInfo, error) {
	lower := strings.ToLower(name)
	switch {
	case strings.HasSuffix(lower, ".cvd"), strings.HasSuffix(lower, ".cld"), strings.HasSuffix(lower, ".cud"):
		return readCVD(r, name)
	case strings.HasSuffix(lower, ".rules"):
		var s ruleStats
		err := s.scan(r)
		return s.info(0), err
	case strings.HasSuffix(lower, ".tgz"), strings.HasSuffix(lower, ".tar.gz"):
		return readArchive(r)
	case lower == "metadata.json":
		b, err := io.ReadAll(io.LimitReader(r, 1<<20))
		if err != nil {
			return artInfo{}, err
		}
		return trivyMeta(b, ""), nil
	case lower == "version.txt":
		b, err := io.ReadAll(io.LimitReader(r, 65))
		v := strings.TrimSpace(string(b))
		if err == nil && len(b) <= 64 && versionRE.MatchString(v) {
			return artInfo{Kind: "version", Version: v}, nil
		}
		return artInfo{}, err
	}
	return artInfo{}, nil
}

func readCVD(r io.Reader, name string) (artInfo, error) {
	head := make([]byte, 512)
	if _, err := io.ReadFull(r, head); err != nil {
		return artInfo{}, nil // too short: not a database
	}
	h := strings.TrimRight(string(head), "\x00 \n\r\t")
	if !strings.HasPrefix(h, "ClamAV-VDB:") {
		return artInfo{}, nil
	}
	f := strings.Split(h, ":")
	for len(f) < 9 {
		f = append(f, "")
	}
	info := artInfo{Kind: "clamav", Name: strings.TrimSuffix(name, path.Ext(name)), Version: f[2], Builder: f[7]}
	info.Signatures, _ = strconv.ParseInt(f[3], 10, 64)
	info.FLevel, _ = strconv.Atoi(f[4])
	if secs, err := strconv.ParseInt(strings.TrimSpace(f[8]), 10, 64); err == nil && secs > 0 {
		info.Built = time.Unix(secs, 0).UTC().Format(time.RFC3339)
	}
	// A .cvd's header carries the MD5 of what follows (a .cld's no longer matches: freshclam rewrote it).
	if strings.HasSuffix(strings.ToLower(name), ".cvd") && len(f[5]) == 32 {
		m := md5.New()
		if _, err := io.Copy(m, r); err != nil {
			return info, err
		}
		ok := strings.EqualFold(hex.EncodeToString(m.Sum(nil)), f[5])
		info.MD5, info.MD5OK = "header", &ok
	}
	return info, nil
}

// trivyMeta: Trivy's metadata.json ({"Version":2,"NextUpdate":…,"UpdatedAt":…,"DownloadedAt":…}).
func trivyMeta(b []byte, db string) artInfo {
	var m struct {
		Version    *int
		NextUpdate time.Time
		UpdatedAt  time.Time
	}
	if json.Unmarshal(b, &m) != nil || m.Version == nil || m.UpdatedAt.IsZero() {
		return artInfo{}
	}
	info := artInfo{Kind: "trivy", Name: db, Version: strconv.Itoa(*m.Version), Built: m.UpdatedAt.UTC().Format(time.RFC3339)}
	if !m.NextUpdate.IsZero() {
		info.NextUpdate = m.NextUpdate.UTC().Format(time.RFC3339)
	}
	return info
}

// readArchive: a Trivy database or a Suricata ruleset in a .tar.gz; anything else is given up early.
func readArchive(r io.Reader) (artInfo, error) {
	gz, err := gzip.NewReader(r)
	if err != nil {
		return artInfo{}, nil // not gzip
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	var rules ruleStats
	var db string
	var dbSize int64
	var meta []byte
	others := 0
	for {
		hd, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return artInfo{}, err
		}
		if hd.Typeflag != tar.TypeReg {
			continue
		}
		base := path.Base(hd.Name)
		switch {
		case base == "trivy.db" || base == "trivy-java.db":
			db, dbSize = base, hd.Size
		case base == "metadata.json":
			meta, _ = io.ReadAll(io.LimitReader(tr, 1<<20))
		case strings.HasSuffix(base, ".rules"):
			if err := rules.scan(tr); err != nil {
				return artInfo{}, err
			}
			rules.files++
		default:
			if others++; others > 32 && db == "" && rules.files == 0 {
				return artInfo{}, nil // not a feed this page knows
			}
		}
	}
	switch {
	case db != "":
		info := trivyMeta(meta, db)
		info.Kind, info.Name, info.DBSize = "trivy", db, dbSize
		return info, nil
	case rules.files > 0:
		return rules.info(rules.files), nil
	}
	return artInfo{}, nil
}

var (
	ruleRE      = regexp.MustCompile(`^(#\s*)?(alert|drop|pass|reject|rejectsrc|rejectdst|rejectboth)\s+\S+.*\(.*\bsid\s*:`)
	ruleMsgRE   = regexp.MustCompile(`msg\s*:\s*"([A-Z]+)\s`)
	ruleUpdated = regexp.MustCompile(`updated_at (\d{4})_(\d{2})_(\d{2})`)
)

type ruleStats struct {
	enabled, disabled int64
	files             int
	newest            string // YYYY-MM-DD
	prefixes          map[string]int64
}

func (s *ruleStats) scan(r io.Reader) error {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64<<10), 4<<20) // rules can be long lines
	for sc.Scan() {
		line := sc.Text()
		m := ruleRE.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		if m[1] != "" {
			s.disabled++
		} else {
			s.enabled++
		}
		if u := ruleUpdated.FindStringSubmatch(line); u != nil {
			if d := u[1] + "-" + u[2] + "-" + u[3]; d > s.newest {
				s.newest = d
			}
		}
		if p := ruleMsgRE.FindStringSubmatch(line); p != nil {
			if s.prefixes == nil {
				s.prefixes = map[string]int64{}
			}
			s.prefixes[p[1]]++
		}
	}
	return sc.Err()
}

func (s *ruleStats) info(files int) artInfo {
	if s.enabled+s.disabled == 0 {
		return artInfo{}
	}
	info := artInfo{Kind: "suricata", Signatures: s.enabled, Disabled: s.disabled, RuleFiles: files}
	if s.newest != "" {
		info.Built = s.newest + "T00:00:00Z"
	}
	// Who wrote most of the rules, from their msg prefix.
	total := s.enabled + s.disabled
	switch {
	case s.prefixes["ETPRO"]*2 > total:
		info.Name = "ET Pro"
	case s.prefixes["ET"]*2 > total:
		info.Name = "ET Open"
	}
	return info
}

// artifactInfoAPI: GET /api/artifacts/{path}?info=1 (after the login check).
func (s *server) artifactInfoAPI(w http.ResponseWriter, r *http.Request, p string) {
	info, pending, err := s.artifacts.info(r.Context(), p)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		writeJSON(w, http.StatusNotFound, map[string]string{"message": p + " not found"})
	case err != nil:
		writeJSON(w, http.StatusBadGateway, map[string]string{"message": err.Error()})
	case pending:
		writeJSON(w, http.StatusAccepted, map[string]bool{"pending": true})
	default:
		writeJSON(w, http.StatusOK, info)
	}
}
