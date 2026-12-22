package main

import (
	"log"
	"os"
	"runtime/debug"
	"strconv"
	"strings"
)

// Go's GC only looks at its own heap growth (GOGC), not at the container's memory limit: under load (several
// large uploads, each holding S3 part buffers) the heap can grow past the cgroup limit and the pod gets
// OOM-killed. With a soft limit just under it, the GC works harder instead. GOMEMLIMIT, when set, wins
// (the runtime has already applied it).
const memLimitShare = 85 // percent of the container limit

var cgroupMemFiles = []string{
	"/sys/fs/cgroup/memory.max",                   // cgroup v2
	"/sys/fs/cgroup/memory/memory.limit_in_bytes", // cgroup v1
}

func setMemoryLimit() {
	if v := os.Getenv("GOMEMLIMIT"); v != "" {
		log.Printf("memory: GOMEMLIMIT=%s", v)
		return
	}
	for _, f := range cgroupMemFiles {
		b, err := os.ReadFile(f)
		if err != nil {
			continue
		}
		if lim, ok := parseCgroupLimit(string(b)); ok {
			soft := lim / 100 * memLimitShare
			debug.SetMemoryLimit(soft)
			log.Printf("memory: container limit %d MiB, Go soft limit %d MiB (GOMEMLIMIT to change)", lim>>20, soft>>20)
		}
		return
	}
}

// parseCgroupLimit: "134217728\n" -> 134217728. "max" (v2) or a huge value (v1, no limit) -> false.
func parseCgroupLimit(s string) (int64, bool) {
	n, err := strconv.ParseInt(strings.TrimSpace(s), 10, 64)
	if err != nil || n <= 0 || n >= 1<<50 {
		return 0, false
	}
	return n, true
}
