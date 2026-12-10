package contracts

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// These files are handwritten API-shaped inputs; no exporter or report rewrite.
func TestOpenCodeMinerFilesAndManifest(t *testing.T) {
	root := repoRoot(t)
	tool := buildOpenCodeMine(t, root)
	const valid = `{"data":{"info":{"id":"one","location":{"directory":"/work/demo"}},"messages":[{"type":"user","text":"Did you test it?"}]}}`
	for _, tc := range []struct {
		name, manifest, status, environment        string
		invalid, duplicate, missing                bool
		sessions, skipped, partial, skippedSources int
	}{
		{name: "plain files", status: "complete", environment: "offline", sessions: 1},
		{name: "invalid beside valid", status: "partial", environment: "offline", invalid: true, sessions: 1, skipped: 1, partial: 1},
		{name: "duplicate IDs", status: "complete", environment: "offline", duplicate: true, sessions: 1},
		{name: "missing path", status: "skipped", environment: "offline", missing: true, skippedSources: 1},
		{name: "complete manifest", manifest: `{"status":"complete","skipped_sessions":0,"environment":"inherited"}`, status: "complete", environment: "inherited", sessions: 1},
		{name: "partial manifest", manifest: `{"status":"partial","skipped_sessions":2,"environment":"without_xdg_state_home"}`, status: "partial", environment: "without_xdg_state_home", sessions: 1, skipped: 2, partial: 1},
		{name: "skipped manifest", manifest: `{"status":"skipped","skipped_sessions":0,"environment":"inherited"}`, status: "skipped", environment: "inherited", skippedSources: 1},
		{name: "malformed manifest", manifest: `{`, status: "partial", environment: "offline", sessions: 1, partial: 1},
		{name: "invalid manifest status", manifest: `{"status":"wrong","skipped_sessions":0,"environment":"inherited"}`, status: "partial", environment: "offline", sessions: 1, partial: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			write := func(name, data string) {
				t.Helper()
				if err := os.WriteFile(filepath.Join(dir, name), []byte(data), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if tc.sessions > 0 {
				write("one.json", valid)
			}
			write("notes.txt", "not JSON; ignored")
			if tc.invalid {
				write("bad.json", "{")
			}
			if tc.duplicate {
				write("two.json", valid)
			}
			if tc.manifest != "" {
				write("export-status", tc.manifest)
			}
			input := dir
			if tc.missing {
				input = filepath.Join(dir, "missing")
			}
			cmd := exec.Command(tool, "--all-workspaces", "--harness", "opencode", "--opencode-export", input, "--format", "json")
			cmd.Env = isolatedMineEnv(t)
			var stderr bytes.Buffer
			cmd.Stderr = &stderr
			data, _ := cmd.Output()
			wantCode, wantDiag := 0, ""
			if tc.partial > 0 || tc.skippedSources > 0 {
				wantCode = 1
				wantDiag = fmt.Sprintf("incomplete sources: skipped %d, partial %d", tc.skippedSources, tc.partial)
			}
			if cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != wantCode {
				t.Fatalf("exit code: want %d, got %v\nstdout: %s\nstderr: %s", wantCode, cmd.ProcessState, data, stderr.String())
			}
			if wantDiag != "" && !strings.Contains(stderr.String(), wantDiag) {
				t.Fatalf("missing %q in stderr: %s", wantDiag, stderr.String())
			}
			if wantDiag == "" && strings.Contains(stderr.String(), "incomplete sources:") {
				t.Fatalf("unexpected incomplete diagnostic: %s", stderr.String())
			}
			var report struct {
				Sessions       int `json:"sessions_scanned"`
				Skipped        int `json:"skipped_sessions"`
				Partial        int `json:"partial_sources"`
				SkippedSources int `json:"skipped_sources"`
				BySource       map[string]struct {
					Status      string `json:"status"`
					Environment string `json:"environment"`
				} `json:"by_source"`
			}
			if err := json.Unmarshal(data, &report); err != nil {
				t.Fatal(err)
			}
			source := report.BySource["opencode"]
			if report.Sessions != tc.sessions || report.Skipped != tc.skipped || report.Partial != tc.partial || report.SkippedSources != tc.skippedSources || source.Status != tc.status || source.Environment != tc.environment {
				t.Fatalf("unexpected miner report: %s\nstderr: %s", data, stderr.String())
			}
		})
	}
}

// Any skipped or partial requested source fails the miner with exit 1 after
// the full report reaches stdout, in every mode and format.
func TestOpenCodeMineSourceHealthExitCodes(t *testing.T) {
	root := repoRoot(t)
	tool := buildOpenCodeMine(t, root)
	const valid = `{"data":{"info":{"id":"one","location":{"directory":"/work/demo"}},"messages":[{"type":"user","text":"Did you test it?"}]}}`
	exportDir := func(status string) string {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "one.json"), []byte(valid), 0600); err != nil {
			t.Fatal(err)
		}
		manifest := fmt.Sprintf(`{"status":%q,"skipped_sessions":0,"environment":"inherited"}`, status)
		if err := os.WriteFile(filepath.Join(dir, "export-status"), []byte(manifest), 0600); err != nil {
			t.Fatal(err)
		}
		return dir
	}
	skippedDir, partialDir, completeDir := exportDir("skipped"), exportDir("partial"), exportDir("complete")
	claudeRoot, codexRoot := t.TempDir(), t.TempDir()
	cases := []struct {
		name             string
		args             []string
		skipped, partial int
		populated        bool
	}{
		{name: "opencode without export", args: []string{"--harness", "opencode"}, skipped: 1},
		{name: "all skipped export", args: []string{"--harness", "all", "--opencode-export", skippedDir}, skipped: 1, populated: true},
		{name: "opencode partial export", args: []string{"--harness", "opencode", "--opencode-export", partialDir}, partial: 1, populated: true},
		{name: "all partial export", args: []string{"--harness", "all", "--opencode-export", partialDir}, partial: 1, populated: true},
		{name: "opencode complete export", args: []string{"--harness", "opencode", "--opencode-export", completeDir}, populated: true},
		{name: "all complete export", args: []string{"--harness", "all", "--opencode-export", completeDir}, populated: true},
		{name: "both", args: []string{"--harness", "both"}},
		{name: "claude", args: []string{"--harness", "claude"}},
		{name: "codex", args: []string{"--harness", "codex"}},
	}
	modes := [][]string{{"scorecard"}, {"corrections"}, {"recall", "--topic", "test"}}
	for _, tc := range cases {
		for _, mode := range modes {
			for _, format := range []string{"text", "json"} {
				t.Run(tc.name+"/"+mode[0]+"/"+format, func(t *testing.T) {
					args := append(append([]string{}, mode...), "--all-workspaces", "--claude-root", claudeRoot, "--codex-root", codexRoot, "--format", format)
					args = append(args, tc.args...)
					cmd := exec.Command(tool, args...)
					cmd.Env = isolatedMineEnv(t)
					var stdout, stderr bytes.Buffer
					cmd.Stdout, cmd.Stderr = &stdout, &stderr
					_ = cmd.Run()
					incomplete := tc.skipped > 0 || tc.partial > 0
					wantCode := 0
					if incomplete {
						wantCode = 1
					}
					if cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != wantCode {
						t.Fatalf("exit: want %d, got %v\nstdout: %s\nstderr: %s", wantCode, cmd.ProcessState, stdout.String(), stderr.String())
					}
					if format == "json" {
						var report struct {
							Skipped         int `json:"skipped_sources"`
							Partial         int `json:"partial_sources"`
							SessionsScanned int `json:"sessions_scanned"`
							HumanTurns      int `json:"human_turns"`
							ClassifiedTurns int `json:"classified_turns"`
							Sessions        []struct {
								Session string `json:"session"`
							} `json:"sessions"`
						}
						if err := json.Unmarshal(stdout.Bytes(), &report); err != nil || report.Skipped != tc.skipped || report.Partial != tc.partial {
							t.Fatalf("json report (%v): %s", err, stdout.String())
						}
						if tc.populated {
							ok := report.SessionsScanned == 1
							switch mode[0] {
							case "scorecard":
								ok = ok && report.HumanTurns == 1
							case "corrections":
								ok = ok && report.ClassifiedTurns == 1
							case "recall":
								ok = ok && len(report.Sessions) == 1 && report.Sessions[0].Session == "one"
							}
							if !ok {
								t.Fatalf("json %s payload: %s", mode[0], stdout.String())
							}
						}
					} else {
						want := []string{fmt.Sprintf("sources: skipped %d, partial %d", tc.skipped, tc.partial)}
						if tc.populated {
							switch mode[0] {
							case "scorecard":
								want = append(want, "opencode-mine scorecard:", "sessions: 1, human turns: 1,")
							case "corrections":
								want = append(want, "verification (1)", "sessions scanned 1,")
							case "recall":
								want = append(want, "1 matching session(s)", "Did you test it?", "summary: sessions scanned 1,")
							}
						}
						for _, w := range want {
							if !strings.Contains(stdout.String(), w) {
								t.Fatalf("text report lacks %q: %s", w, stdout.String())
							}
						}
					}
					diag := fmt.Sprintf("incomplete sources: skipped %d, partial %d", tc.skipped, tc.partial)
					if incomplete && !strings.Contains(stderr.String(), diag) {
						t.Fatalf("stderr lacks %q: %s", diag, stderr.String())
					}
					if !incomplete && strings.Contains(stderr.String(), "incomplete sources:") {
						t.Fatalf("unexpected diagnostic: %s", stderr.String())
					}
				})
			}
		}
	}
}

// isolatedMineEnv keeps the caller's own Paseo records out of a miner run.
func isolatedMineEnv(t *testing.T) []string {
	t.Helper()
	home := t.TempDir()
	return append(os.Environ(), "HOME="+home, "USERPROFILE="+home)
}

func TestOpenCodeExporterFiltersAndOutput(t *testing.T) {
	root := repoRoot(t)
	tool := filepath.Join(t.TempDir(), "exporter")
	if out, code := run(t, root, nil, "go", "build", "-o", tool, "./scripts/cmd/opencode-export"); code != 0 {
		t.Fatal(out)
	}
	for _, output := range []string{"relative-export", filepath.Join(root, "exports"), root} {
		out, code := run(t, root, nil, tool, "--output", output, "--all-workspaces")
		if code != 2 {
			t.Fatalf("unsafe output accepted (%d): %s", code, out)
		}
	}
	info := openCodeInfo("keep", "/work/demo", "")
	other := openCodeInfo("other", "/work/other", "")
	old := openCodeInfo("old", "/work/demo", "")
	old["time"] = map[string]any{"updated": 1767225600000}
	command, fixture := fakeSessionMineOpenCode(t, map[string][]string{
		"/api/session?limit=100&order=desc":      {openCodeJSON(map[string]any{"data": []any{info, other, old, openCodeInfo("moved", "/work/demo", "")}})},
		"/api/experimental/session/keep/export":  {openCodeExport(info, openCodeMessage("user", "Ready"))},
		"/api/experimental/session/moved/export": {openCodeExport(openCodeInfo("moved", "/work/other", ""), openCodeMessage("user", "Moved"))},
	})
	outDir := filepath.Join(t.TempDir(), "exports")
	out, code := run(t, root, nil, tool, "--output", outDir, "--workspace", "/work/demo", "--since", "2026-11-01", "--opencode-cmd", command)
	if code != 0 {
		t.Fatalf("filtered export (%d): %s", code, out)
	}
	var summary struct {
		Written int `json:"exports_written"`
	}
	if json.Unmarshal([]byte(out), &summary) != nil || summary.Written != 1 {
		t.Fatalf("moved session was exported: %s", out)
	}
	calls, err := os.ReadFile(filepath.Join(fixture, "calls"))
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(calls, []byte("/other/export")) || bytes.Contains(calls, []byte("/old/export")) || !bytes.Contains(calls, []byte("/keep/export")) {
		t.Fatalf("wrong exports: %s", calls)
	}
	status, err := os.ReadFile(filepath.Join(outDir, "export-status"))
	if err != nil {
		t.Fatal(err)
	}
	var manifest struct {
		Status string `json:"status"`
	}
	if json.Unmarshal(status, &manifest) != nil || manifest.Status != "complete" {
		t.Fatalf("manifest: %s", status)
	}
}
