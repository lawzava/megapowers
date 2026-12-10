package brand

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCurrentAndSyncWithExtras(t *testing.T) {
	m := Current()
	for name, val := range map[string]string{
		"slug":             m.Slug,
		"display_name":     m.DisplayName,
		"cli":              m.CLI,
		"enforce_binary":   m.EnforceBinary,
		"npm_package":      m.NPMPackage,
		"opencode_package": m.OpenCodePackage,
		"companion_plugin": m.CompanionPlugin,
		"repo":             m.Repo,
		"homepage":         m.Homepage,
	} {
		if strings.TrimSpace(val) == "" {
			t.Errorf("brand.%s is empty", name)
		}
	}

	extrasPath := filepath.Join("..", "..", "extras", "brand.json")
	extrasRaw, err := os.ReadFile(extrasPath)
	if err != nil {
		t.Fatalf("read %s: %v", extrasPath, err)
	}
	if !bytes.Equal(bytes.TrimSpace(rawBrandJSON), bytes.TrimSpace(extrasRaw)) {
		t.Fatalf("internal/brand/brand.json diverged from extras/brand.json")
	}

	home := filepath.Join(t.TempDir(), "home")
	wantDir := filepath.Join(home, ".config", m.Slug, "bin")
	if got := BinDir(home); got != wantDir {
		t.Fatalf("BinDir(%q) = %q, want %q", home, got, wantDir)
	}
	if !strings.HasPrefix(CLIBinaryPath(home), wantDir) {
		t.Fatalf("CLIBinaryPath(%q) = %q, want prefix %q", home, CLIBinaryPath(home), wantDir)
	}
}
