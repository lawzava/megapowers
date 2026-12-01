package contracts

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestScoreJudgedModeAndErrorExclusion(t *testing.T) {
	repo := root(t)
	dir := t.TempDir()

	baseRow := func(block, arm string, literal, judged, judgeErr float64) map[string]any {
		pluginHash := "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
		if arm == "treatment" {
			pluginHash = "sha256:1111111111111111111111111111111111111111111111111111111111111111"
		}
		return map[string]any{
			"schema_version": "1",
			"study":          "installed-plugin-ab",
			"evidence_class": "behavioral",
			"case_id":        "sample-case",
			"run_id":         "run-" + block + "-" + arm,
			"block_id":       block,
			"arm":            arm,
			"harness":        map[string]any{"name": "opencode", "cli_version": "2.2.6", "model": "claude-agent/opus", "effort": "high"},
			"source":         map[string]any{"repository": "lawzava/megapowers", "revision": "1111111111111111111111111111111111111111"},
			"prompt_hash":    "sha256:2222222222222222222222222222222222222222222222222222222222222222",
			"fixture_hash":   "sha256:3333333333333333333333333333333333333333333333333333333333333333",
			"plugin_hash":    pluginHash,
			"status":         "completed",
			"rc":             0,
			"duration_ms":    1000,
			"verdict":        "fail",
			"metrics": map[string]float64{
				"task_success":          0,
				"outcome_success":       literal,
				"judge_outcome_success": judged,
				"judge_error":           judgeErr,
			},
			"artifacts":   map[string]string{"manifest": "sha256:4444444444444444444444444444444444444444444444444444444444444444"},
			"environment": map[string]any{"os": "linux", "arch": "amd64", "sandbox": "opencode-config-isolated", "locale": "C"},
			"timestamp":   "2026-12-01T00:00:00Z",
		}
	}

	writeRows := func(name string, rows []map[string]any) string {
		t.Helper()
		var lines []string
		for _, r := range rows {
			b, err := json.Marshal(r)
			if err != nil {
				t.Fatal(err)
			}
			lines = append(lines, string(b))
		}
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}

	path := writeRows("judged.jsonl", []map[string]any{
		baseRow("b1", "treatment", 0, 1, 0),
		baseRow("b1", "control", 0, 0, 0),
		baseRow("b2", "treatment", 1, 1, 0),
		baseRow("b2", "control", 1, 0, 1),
	})

	out, code := command(t, repo, nil, "go", "run", "evals/score.go", "--strict", "--judged", path)
	if code != 0 {
		t.Fatalf("score --judged failed (%d):\n%s", code, out)
	}
	if !strings.Contains(out, "| 1/1 | 0/1 |") {
		t.Errorf("expected judged verdict 1/1 vs 0/1 with block b2 excluded:\n%s", out)
	}
	if !strings.Contains(out, "paired blocks excluded for judge_error: 1.") {
		t.Errorf("expected exact excluded block count line, got:\n%s", out)
	}

	// Missing judge_error must fail closed.
	missingErr := baseRow("b1", "treatment", 0, 1, 0)
	delete(missingErr["metrics"].(map[string]float64), "judge_error")
	missingPath := writeRows("missing-err.jsonl", []map[string]any{missingErr, baseRow("b1", "control", 0, 0, 0)})
	if _, code := command(t, repo, nil, "go", "run", "evals/score.go", "--strict", "--judged", missingPath); code == 0 {
		t.Error("score --judged accepted row missing judge_error")
	}

	// Non-binary judge_outcome_success must fail closed.
	nonBinaryPath := writeRows("nonbinary.jsonl", []map[string]any{
		baseRow("b1", "treatment", 0, 0.5, 0),
		baseRow("b1", "control", 0, 0, 0),
	})
	if _, code := command(t, repo, nil, "go", "run", "evals/score.go", "--strict", "--judged", nonBinaryPath); code == 0 {
		t.Error("score --judged accepted nonbinary judge_outcome_success")
	}
}
