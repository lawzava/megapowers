//go:build unix

package enforce

import (
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestAntigravityTranscriptFIFODoesNotBlock(t *testing.T) {
	fifoPath := filepath.Join(t.TempDir(), "transcript.jsonl")
	if err := syscall.Mkfifo(fifoPath, 0o600); err != nil {
		t.Fatalf("mkfifo: %v", err)
	}
	done := make(chan string, 1)
	go func() {
		done <- readLastAntigravityAssistantMessage(fifoPath)
	}()
	select {
	case msg := <-done:
		if msg != "" {
			t.Fatalf("FIFO transcript must return empty string, got %q", msg)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("F4 regression: reading FIFO transcriptPath blocked")
	}
}
