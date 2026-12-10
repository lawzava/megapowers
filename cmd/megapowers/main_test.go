package main

import (
	"bytes"
	"strings"
	"testing"

	"github.com/lawzava/megapowers/internal/brand"
)

func TestCLIDispatch(t *testing.T) {
	b := brand.Current()

	var out, errBuf bytes.Buffer
	if code := run([]string{"--help"}, strings.NewReader(""), &out, &errBuf); code != 0 {
		t.Fatalf("--help code=%d stderr=%q", code, errBuf.String())
	}
	for _, cmd := range []string{"init", "doctor", "enforce", "scopecheck", "blueprint", "ready", b.CLI} {
		if !strings.Contains(out.String(), cmd) {
			t.Errorf("help missing %q:\n%s", cmd, out.String())
		}
	}

	out.Reset()
	errBuf.Reset()
	if code := run([]string{"version"}, strings.NewReader(""), &out, &errBuf); code != 0 || !strings.Contains(out.String(), b.CLI+" ") {
		t.Fatalf("version failed: code=%d out=%q err=%q", code, out.String(), errBuf.String())
	}

	out.Reset()
	errBuf.Reset()
	if code := run([]string{"enforce", "--mode", "post-compact"}, strings.NewReader(`{}`), &out, &errBuf); code != 0 || !strings.Contains(out.String(), "factual anchor") {
		t.Fatalf("enforce dispatch failed: code=%d out=%q err=%q", code, out.String(), errBuf.String())
	}

	out.Reset()
	errBuf.Reset()
	if code := run([]string{"blueprint", "-validate"}, strings.NewReader(""), &out, &errBuf); code != 0 || strings.TrimSpace(out.String()) != "ok" {
		t.Fatalf("blueprint dispatch failed: code=%d out=%q err=%q", code, out.String(), errBuf.String())
	}

	out.Reset()
	errBuf.Reset()
	if code := run([]string{"unknown-cmd"}, strings.NewReader(""), &out, &errBuf); code != 2 {
		t.Fatalf("unknown command expected exit 2, got %d", code)
	}
}
