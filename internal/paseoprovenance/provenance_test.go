package paseoprovenance

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoadHandlesMissingMalformedAndLinkedRecords(t *testing.T) {
	emptyHome := t.TempDir()
	t.Setenv("HOME", emptyHome)
	ids, summary := Load(func(p string) bool { return p == "opencode" })
	if len(ids) != 0 || summary.Records != 0 || summary.Linked != 0 || summary.Note == "" {
		t.Fatalf("empty home: ids=%v summary=%+v", ids, summary)
	}

	home := t.TempDir()
	t.Setenv("HOME", home)
	paseo := filepath.Join(home, ".paseo")
	if err := os.MkdirAll(filepath.Join(paseo, "agents", "ws"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(paseo, "schedules"), 0o700); err != nil {
		t.Fatal(err)
	}
	write := func(rel, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(paseo, rel), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("schedules/s1.json", `{"target":{"type":"new-agent"},"runs":[{"agentId":"a-run"}]}`)
	write("schedules/bad.json", `{`)
	write("agents/ws/a1.json", `{"id":"a-run","provider":"opencode","persistence":{"sessionId":"ses-1"}}`)
	write("agents/ws/a2.json", `{"id":"a-label","provider":"claude","labels":{"paseo.parent-agent-id":"p1"},"persistence":{"sessionId":"ses-2"}}`)
	write("agents/ws/a3.json", `{"id":"a-human","provider":"opencode","persistence":{"sessionId":"ses-3"}}`)

	ids, summary = Load(func(p string) bool { return p == "opencode" || p == "claude" })
	if summary.Records != 3 || summary.Linked != 2 || summary.Unreadable != 1 {
		t.Fatalf("summary = %+v, want records=3 linked=2 unreadable=1", summary)
	}
	if !ids["opencode:ses-1"] || !ids["claude:ses-2"] || ids["opencode:ses-3"] {
		t.Fatalf("ids = %v", ids)
	}
}

func TestLoadRejectsSymlinkEscapeOutsidePaseoRoot(t *testing.T) {
	home := t.TempDir()
	outside := filepath.Join(t.TempDir(), "secret.json")
	if err := os.WriteFile(outside, []byte(`{"id":"a-escape","provider":"opencode","labels":{"paseo.parent-agent-id":"p"},"persistence":{"sessionId":"ses_escape"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	agentDir := filepath.Join(home, ".paseo", "agents", "ws")
	if err := os.MkdirAll(agentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(agentDir, "a-escape.json")); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	ids, summary := Load(func(string) bool { return true })
	if len(ids) != 0 || summary.Unreadable != 1 {
		t.Fatalf("symlink escape was not rejected: ids=%v summary=%+v", ids, summary)
	}
}
