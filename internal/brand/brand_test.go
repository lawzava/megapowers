package brand

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCompanionModesMatchFactoryHooks(t *testing.T) {
	raw, err := os.ReadFile("../../plugins/megapowers-factory/hooks/hooks.json")
	if err != nil {
		t.Fatal(err)
	}
	var manifest struct {
		Hooks map[string][]struct {
			Hooks []struct{ Command string }
		}
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatal(err)
	}
	var commands []string
	for _, groups := range manifest.Hooks {
		for _, group := range groups {
			for _, handler := range group.Hooks {
				commands = append(commands, handler.Command)
			}
		}
	}
	if got := HookModes(commands); got != CompanionModes {
		t.Fatalf("factory flags: %s; reported: %s", got, CompanionModes)
	}
}

func TestLocalPackageStatus(t *testing.T) {
	pkg, err := filepath.Abs("../../packages/opencode-megapowers")
	if err != nil {
		t.Fatal(err)
	}
	item := map[string]any{"package": pkg}
	doc := map[string]any{"plugins": []any{item}}
	if ok, legacy := OpenCodePluginStatus(doc, Current()); !ok || legacy {
		t.Fatalf("real package: registered=%t legacy=%t", ok, legacy)
	}
	item["options"] = map[string]any{"enabled": false}
	if ok, _ := OpenCodePluginStatus(doc, Current()); ok {
		t.Fatal("disabled registration credited")
	}
	delete(item, "options")
	item["package"] = filepath.Join(t.TempDir(), Current().OpenCodePackage)
	if ok, _ := OpenCodePluginStatus(doc, Current()); ok {
		t.Fatal("missing package credited")
	}
	item["package"] = "opencode-megapowers"
	item["options"] = map[string]any{"mode": "invalid"}
	if ok, _ := OpenCodePluginStatus(doc, Current()); ok {
		t.Fatal("invalid option credited")
	}
}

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
