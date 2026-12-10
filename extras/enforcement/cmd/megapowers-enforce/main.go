// Command megapowers-enforce is an optional, opt-in deterministic hook handler
// for Claude Code and Codex CLI. It delegates to internal/enforce so the
// standalone binary and the unified megapowers CLI execute identical rules.
package main

import (
	"os"

	"github.com/lawzava/megapowers/internal/enforce"
)

func main() {
	os.Exit(enforce.Run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}
