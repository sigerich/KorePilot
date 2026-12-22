// Where the image and artifact stores keep their files: a directory (a PVC in the cluster) or an S3 bucket
// (RustFS, MinIO, AWS…, see s3blobs.go). Keys are '/'-separated paths, each part checked by the stores
// (imageNameRE), so a key never leaves its store. Folders are what keys imply: one exists as long as it
// holds a file, as on S3.
package main

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

type blobInfo struct {
	Key      string
	Size     int64
	Modified time.Time
}

type blobs interface {
	// list: every file whose key starts with prefix ("" or "dir/"), sorted by key.
	list(ctx context.Context, prefix string) ([]blobInfo, error)
	// stat: one file; fs.ErrNotExist when there is none (a folder is not a file).
	stat(ctx context.Context, key string) (blobInfo, error)
	// put stores r as key, visible only once complete; fs.ErrExist if it exists and !overwrite.
	put(ctx context.Context, key string, r io.Reader, size int64, overwrite bool) (int64, error)
	// open: the file, seekable, for http.ServeContent (Range requests).
	open(ctx context.Context, key string) (io.ReadSeekCloser, blobInfo, error)
	// remove: one file; fs.ErrNotExist when there is none.
	remove(ctx context.Context, key string) error
	// removePrefix: every file under prefix ("dir/"); how many.
	removePrefix(ctx context.Context, prefix string) (int, error)
	// where: for logs and errors.
	where() string
}

// isFolder: some file has key as a folder in its path.
func isFolder(ctx context.Context, b blobs, key string) (bool, error) {
	l, err := b.list(ctx, key+"/")
	return len(l) > 0, err
}

/* ---------------- a directory ---------------- */

type fsBlobs struct{ dir string }

func newFSBlobs(dir string) (*fsBlobs, error) {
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
	return &fsBlobs{dir: dir}, nil
}

func (b *fsBlobs) where() string         { return b.dir }
func (b *fsBlobs) abs(key string) string { return filepath.Join(b.dir, filepath.FromSlash(key)) }
func validKeyPart(name string) bool      { return imageNameRE.MatchString(name) }

func (b *fsBlobs) list(_ context.Context, prefix string) ([]blobInfo, error) {
	out := []blobInfo{}
	root := b.dir
	if prefix != "" {
		root = b.abs(strings.TrimSuffix(prefix, "/"))
	}
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return fs.SkipAll // an empty folder: nothing under it
			}
			return err
		}
		if p == b.dir {
			return nil
		}
		if !validKeyPart(d.Name()) { // temp files, anything not written by us
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if d.Type().IsRegular() {
			if fi, err := d.Info(); err == nil {
				rel, _ := filepath.Rel(b.dir, p)
				out = append(out, blobInfo{filepath.ToSlash(rel), fi.Size(), fi.ModTime().UTC()})
			}
		}
		return nil
	})
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out, err
}

func (b *fsBlobs) stat(_ context.Context, key string) (blobInfo, error) {
	fi, err := os.Stat(b.abs(key))
	if err != nil {
		return blobInfo{}, err
	}
	if !fi.Mode().IsRegular() {
		return blobInfo{}, fs.ErrNotExist
	}
	return blobInfo{key, fi.Size(), fi.ModTime().UTC()}, nil
}

// put streams r to a temp file next to the target and renames it into place.
func (b *fsBlobs) put(_ context.Context, key string, r io.Reader, _ int64, overwrite bool) (int64, error) {
	dst := b.abs(key)
	if fi, err := os.Stat(dst); err == nil {
		if fi.IsDir() {
			return 0, errIsFolder
		}
		if !overwrite {
			return 0, fs.ErrExist
		}
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o750); err != nil {
		return 0, err
	}
	tmp, err := os.CreateTemp(filepath.Dir(dst), uploadPrefix+"*")
	if err != nil {
		return 0, err
	}
	n, err := io.Copy(tmp, r)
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

func (b *fsBlobs) open(_ context.Context, key string) (io.ReadSeekCloser, blobInfo, error) {
	f, err := os.Open(b.abs(key))
	if err != nil {
		return nil, blobInfo{}, err
	}
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() {
		f.Close()
		return nil, blobInfo{}, fs.ErrNotExist
	}
	return f, blobInfo{key, fi.Size(), fi.ModTime().UTC()}, nil
}

func (b *fsBlobs) remove(_ context.Context, key string) error {
	if _, err := b.stat(context.Background(), key); err != nil {
		return err
	}
	if err := os.Remove(b.abs(key)); err != nil {
		return err
	}
	b.prune(filepath.Dir(b.abs(key)))
	return nil
}

func (b *fsBlobs) removePrefix(ctx context.Context, prefix string) (int, error) {
	l, err := b.list(ctx, prefix)
	if err != nil {
		return 0, err
	}
	dir := b.abs(strings.TrimSuffix(prefix, "/"))
	if err := os.RemoveAll(dir); err != nil {
		return 0, err
	}
	b.prune(filepath.Dir(dir))
	return len(l), nil
}

// prune removes the folders left empty, up to the store's own directory.
func (b *fsBlobs) prune(d string) {
	for ; d != b.dir && strings.HasPrefix(d, b.dir); d = filepath.Dir(d) {
		if os.Remove(d) != nil {
			return // not empty
		}
	}
}
