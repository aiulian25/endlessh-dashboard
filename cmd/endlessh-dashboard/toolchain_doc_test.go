package main

import (
	"os"
	"path/filepath"
	"regexp"
	"testing"
)

// The compiler is pinned in three build files and named in the README's build
// instructions. A bump that misses one of them leaves instructions nobody can
// follow, which has happened, so the four are read back and compared here.
func TestToolchainVersionIsTheSameEverywhereItIsNamed(t *testing.T) {
	root := filepath.Join("..", "..")
	sources := []struct {
		file    string
		pattern string
	}{
		{"go.mod", `(?m)^go (\d+\.\d+\.\d+)$`},
		{"Dockerfile", `(?m)^FROM .*golang:(\d+\.\d+\.\d+)-`},
		{filepath.Join(".github", "workflows", "ci.yml"), `GO_VERSION: "(\d+\.\d+\.\d+)"`},
		{"README.md", `Source builds require \*\*Go (\d+\.\d+\.\d+)\*\*`},
		{"README.md", `Docker builder use\s+\*\*Go (\d+\.\d+\.\d+)\*\*`},
	}
	want := ""
	for _, source := range sources {
		content, err := os.ReadFile(filepath.Join(root, source.file))
		if err != nil {
			t.Fatalf("read %s: %v", source.file, err)
		}
		match := regexp.MustCompile(source.pattern).FindSubmatch(content)
		if match == nil {
			t.Fatalf("%s no longer states the Go version in the expected form (%s)", source.file, source.pattern)
		}
		version := string(match[1])
		if want == "" {
			want = version
		}
		if version != want {
			t.Errorf("%s names Go %s, but go.mod requires %s", source.file, version, want)
		}
	}
}
