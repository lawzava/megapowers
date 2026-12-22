package enforce

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestReceiptSequences(t *testing.T) {
	raw, err := os.ReadFile("../../extras/enforcement/fixtures/receipt-sequences.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		ID        string
		Blueprint json.RawMessage
		Steps     []struct {
			Blueprint                        json.RawMessage
			Edit, Command, Message, Decision string
			Exit                             *int
		}
	}
	if err := json.Unmarshal(raw, &cases); err != nil || len(cases) < 5 {
		t.Fatalf("receipt sequences (%d): %v", len(cases), err)
	}
	for _, c := range cases {
		t.Run(c.ID, func(t *testing.T) {
			isolateTempDir(t)
			repo := parityRepo(t, nil)
			for _, name := range []string{"a", "b"} {
				if err := os.Mkdir(filepath.Join(repo, name), 0700); err != nil {
					t.Fatal(err)
				}
			}
			if c.Blueprint != nil {
				if err := os.WriteFile(filepath.Join(repo, "blueprint.json"), c.Blueprint, 0600); err != nil {
					t.Fatal(err)
				}
			}
			startSession(t, c.ID, repo)
			for i, step := range c.Steps {
				if step.Blueprint != nil {
					if err := os.WriteFile(filepath.Join(repo, "blueprint.json"), step.Blueprint, 0600); err != nil {
						t.Fatal(err)
					}
				}
				if step.Edit != "" {
					postEdit(t, c.ID, repo, step.Edit)
				}
				if step.Command != "" {
					if step.Exit == nil {
						t.Fatalf("step %d lacks exit status", i)
					}
					postBash(t, c.ID, repo, step.Command, map[string]any{"exit_code": *step.Exit})
				}
				if step.Message == "" {
					step.Message = "Done."
				}
				resp, output := stopHook(t, c.ID, repo, step.Message)
				got := resp.Decision
				if got == "" {
					got = "allow"
				}
				if got != step.Decision {
					t.Errorf("step %d: want %s, got %s", i, step.Decision, output)
				}
			}
		})
	}
}
