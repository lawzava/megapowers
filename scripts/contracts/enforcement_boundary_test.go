package contracts

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/lawzava/megapowers/scripts/internal/maintain"
)

func TestEnforcementCompanionsStayOutsideShippedPlugin(t *testing.T) {
	root := repoRoot(t)
	for _, rel := range []string{
		"extras/enforcement/README.md",
		"extras/enforcement/cmd/megapowers-enforce/main.go",
		"extras/enforcement/claude/hooks.json",
		"extras/enforcement/codex/hooks.json",
		"extras/enforcement/opencode/megapowers-enforce.mjs",
		"extras/enforcement/opencode/v1.mjs",
		"extras/enforcement/opencode/package.json",
	} {
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel))); err != nil {
			t.Errorf("missing enforcement companion file %s: %v", rel, err)
		}
	}
	for _, rel := range []string{
		"extras/enforcement/claude/hooks.json",
		"extras/enforcement/codex/hooks.json",
	} {
		var doc struct {
			Hooks map[string][]any `json:"hooks"`
		}
		if err := json.Unmarshal([]byte(read(t, root, rel)), &doc); err != nil {
			t.Errorf("%s invalid JSON: %v", rel, err)
			continue
		}
		if len(doc.Hooks["PreToolUse"]) == 0 || len(doc.Hooks["Stop"]) == 0 {
			t.Errorf("%s must configure PreToolUse and Stop hooks", rel)
		}
	}
	var pkg struct {
		Type    string            `json:"type"`
		Exports map[string]string `json:"exports"`
	}
	if err := json.Unmarshal([]byte(read(t, root, "extras/enforcement/opencode/package.json")), &pkg); err != nil {
		t.Errorf("extras/enforcement/opencode/package.json invalid JSON: %v", err)
	} else if pkg.Type != "module" || pkg.Exports["./server"] != "./megapowers-enforce.mjs" || pkg.Exports["./v1"] != "./v1.mjs" {
		t.Errorf("extras/enforcement/opencode/package.json must export ./server and ./v1, got %+v", pkg)
	}
	if _, err := os.Stat(filepath.Join(root, "plugins/megapowers/enforcement")); !os.IsNotExist(err) {
		t.Error("enforcement companion must never live inside plugins/megapowers/")
	}
}

func TestEnforcementValidateRunsAllOpenCodeNodeSuites(t *testing.T) {
	root := repoRoot(t)
	src := read(t, root, "scripts/internal/maintain/validate.go")
	if strings.Contains(src, `"extras/enforcement/opencode/megapowers-enforce.test.mjs"`) {
		t.Error("validate.go must not hardcode only megapowers-enforce.test.mjs; it must discover all extras/enforcement/opencode/*.test.mjs suites")
	}
	if !strings.Contains(src, "OpenCodeTestFiles(") {
		t.Error("validate.go must use OpenCodeTestFiles to discover OpenCode Node test suites")
	}

	got, err := maintain.OpenCodeTestFiles(root)
	if err != nil {
		t.Fatalf("OpenCodeTestFiles(%q) failed: %v", root, err)
	}
	matches, err := filepath.Glob(filepath.Join(root, "extras", "enforcement", "opencode", "*.test.mjs"))
	if err != nil {
		t.Fatalf("glob OpenCode tests: %v", err)
	}
	var want []string
	for _, m := range matches {
		rel, err := filepath.Rel(root, m)
		if err != nil {
			t.Fatalf("rel %q: %v", m, err)
		}
		want = append(want, filepath.ToSlash(rel))
	}
	sort.Strings(want)
	if len(want) < 2 {
		t.Fatalf("expected multiple OpenCode test files, got %v", want)
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("OpenCodeTestFiles(root) = %v, want %v", got, want)
	}

	if _, err := maintain.OpenCodeTestFiles(t.TempDir()); err == nil {
		t.Error("OpenCodeTestFiles on directory with no *.test.mjs must return an error")
	}
}
