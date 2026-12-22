package main

import "testing"

func TestParseCgroupLimit(t *testing.T) {
	for in, want := range map[string]int64{"134217728\n": 134217728, "max\n": 0, "9223372036854771712\n": 0, "": 0, "0": 0} {
		got, ok := parseCgroupLimit(in)
		if got != want || ok != (want > 0) {
			t.Errorf("parseCgroupLimit(%q) = %d, %v", in, got, ok)
		}
	}
}
