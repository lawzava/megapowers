//go:build unix

package paseoprovenance

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestLoadDoesNotBlockOnJSONFIFO(t *testing.T) {
	home := t.TempDir()
	agentDir := filepath.Join(home, ".paseo", "agents", "ws")
	if err := os.MkdirAll(agentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	fifo := filepath.Join(agentDir, "pipe.json")
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Fatal(err)
	}
	// Also place a FIFO directly as a workspace directory entry under agents/
	// to prove directory enumeration itself never blocks.
	dirFifo := filepath.Join(home, ".paseo", "agents", "fifo-ws")
	if err := syscall.Mkfifo(dirFifo, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	ids, summary := Load(func(string) bool { return true })
	if len(ids) != 0 || summary.Records != 1 || summary.Unreadable != 1 {
		t.Fatalf("FIFO was not rejected cleanly: ids=%v summary=%+v", ids, summary)
	}
}
