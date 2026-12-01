package contracts

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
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
