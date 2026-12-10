package main

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestBuildCLIReleaseSingleTarget(t *testing.T) {
	origWD, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Clean(filepath.Join(origWD, "..", "..", ".."))
	if err := os.Chdir(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(origWD) })

	outDir := t.TempDir()
	var stdout, stderr bytes.Buffer
	if err := runBuildCLIRelease(context.Background(), []string{"--out", outDir, "--version", "0.60.0", "--target", "linux/amd64"}, &stdout, &stderr); err != nil {
		t.Fatalf("runBuildCLIRelease failed: %v\nstderr=%s", err, stderr.String())
	}
	for _, rel := range []string{
		"archives/megapowers_0.60.0_linux_amd64.tar.gz",
		"archives/SHA256SUMS.txt",
		"npm/cli-linux-x64/package.json",
		"npm/cli-linux-x64/bin/megapowers",
		"megapowers.rb",
	} {
		if _, err := os.Stat(filepath.Join(outDir, filepath.FromSlash(rel))); err != nil {
			t.Errorf("missing release artifact %s: %v", rel, err)
		}
	}
	formula, err := os.ReadFile(filepath.Join(outDir, "megapowers.rb"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(formula), "REPLACE_WITH_LINUX_AMD64_SHA256") {
		t.Fatalf("rendered formula still contains linux/amd64 placeholder")
	}
}
