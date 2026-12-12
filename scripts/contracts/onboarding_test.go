package contracts

import (
	"encoding/json"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestOnboardingJobMap(t *testing.T) {
	root := repoRoot(t)
	var catalog struct {
		Skills []struct{ Name, Status string }
	}
	if err := json.Unmarshal([]byte(read(t, root, "plugins/megapowers/skills/catalog.json")), &catalog); err != nil {
		t.Fatal(err)
	}
	want := make(map[string]string)
	for _, skill := range catalog.Skills {
		want[skill.Name] = skill.Status
	}

	body := read(t, root, "README.md")
	_, table, found := strings.Cut(body, "\n| Job | Stable | Experimental |\n")
	if !found {
		t.Fatal("README: missing job map with stable and experimental columns")
	}
	table, _, _ = strings.Cut(table, "\n\n")
	link := regexp.MustCompile(`\[[^]]+\]\(plugins/megapowers/skills/([^/]+)/SKILL\.md\)`)
	for row := range strings.SplitSeq(table, "\n") {
		cells := strings.Split(row, "|")
		if len(cells) != 5 || link.MatchString(cells[1]) {
			t.Fatalf("malformed job map row: %s", row)
		}
		for i, status := range []string{"stable", "experimental"} {
			for _, match := range link.FindAllStringSubmatch(cells[i+2], -1) {
				name := match[1]
				if expected, ok := want[name]; !ok {
					t.Errorf("unknown or duplicate skill: %s", name)
				} else if expected != status {
					t.Errorf("%s listed as %s, catalog says %s", name, status, expected)
				}
				delete(want, name)
			}
		}
	}
	for name := range want {
		t.Errorf("missing skill in job map: %s", name)
	}
}

func TestOnboardingMissingBinaryHint(t *testing.T) {
	root := repoRoot(t)
	empty := t.TempDir()
	env := []string{"HOME=" + empty, "PATH=" + empty, "MEGAPOWERS_BIN="}
	out, code := run(t, root, env, filepath.Join(root, "plugins/megapowers-factory/bin/megapowers-hook.sh"), "--mode", "session-start")
	var response struct {
		HookSpecificOutput struct{ HookEventName, AdditionalContext string }
	}
	if code != 0 || json.Unmarshal([]byte(out), &response) != nil || response.HookSpecificOutput.HookEventName != "SessionStart" {
		t.Fatalf("expected SessionStart JSON, got exit %d: %s", code, out)
	}
	for _, marker := range []string{"checkout", "go run ./cmd/megapowers init --binary-only", "--dry-run"} {
		requireContains(t, response.HookSpecificOutput.AdditionalContext, marker, "missing binary hint")
	}
}
