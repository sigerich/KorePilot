// About: what this binary is (version, commit, build date, Go), shown in the UI's About dialog.
//
// Release builds stamp the values with -ldflags (see the Dockerfile and Makefile):
//
//	-X main.version=0.2.3 -X main.commit=4fde2a3 -X main.buildDate=2026-12-16T15:00:00Z
//
// A plain `go build` inside the git checkout still gets commit and date from the VCS info Go records.
package main

import (
	"net/http"
	"runtime"
	"runtime/debug"
)

var (
	version   = "dev"
	commit    = ""
	buildDate = ""
)

type aboutInfo struct {
	Version   string `json:"version"`
	Commit    string `json:"commit,omitempty"`
	Dirty     bool   `json:"dirty,omitempty"` // built from uncommitted changes
	BuildDate string `json:"buildDate,omitempty"`
	GoVersion string `json:"goVersion"`
	Platform  string `json:"platform"`
	Mode      string `json:"mode"` // kubeconfig | token
	License   string `json:"license"`
}

func buildInfo(mode string) aboutInfo {
	a := aboutInfo{
		Version:   version,
		Commit:    commit,
		BuildDate: buildDate,
		GoVersion: runtime.Version(),
		Platform:  runtime.GOOS + "/" + runtime.GOARCH,
		Mode:      mode,
		License:   "Apache-2.0",
	}
	if bi, ok := debug.ReadBuildInfo(); ok {
		for _, s := range bi.Settings {
			switch s.Key {
			case "vcs.revision":
				if a.Commit == "" && len(s.Value) >= 7 {
					a.Commit = s.Value[:7]
				}
			case "vcs.time":
				if a.BuildDate == "" {
					a.BuildDate = s.Value
				}
			case "vcs.modified":
				a.Dirty = a.Dirty || s.Value == "true"
			}
		}
	}
	// stamped commits mark local changes with a "-dirty" suffix (Makefile)
	if n := len(a.Commit); n > 6 && a.Commit[n-6:] == "-dirty" {
		a.Commit, a.Dirty = a.Commit[:n-6], true
	}
	return a
}

// about answers GET /api/about. No login needed: nothing here is secret, and the login screen shows the version.
func (s *server) about(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "GET only", http.StatusMethodNotAllowed)
		return
	}
	writeJSON(w, http.StatusOK, buildInfo(s.mode))
}
