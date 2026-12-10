// Command megapowers is the unified, brand-parameterized CLI for setup,
// diagnostics, deterministic enforcement, scope fences, blueprint risk tiers,
// and Factory Readiness audits.
package main

import (
	"fmt"
	"io"
	"os"

	"github.com/lawzava/megapowers/internal/blueprint"
	"github.com/lawzava/megapowers/internal/brand"
	"github.com/lawzava/megapowers/internal/doctor"
	"github.com/lawzava/megapowers/internal/enforce"
	"github.com/lawzava/megapowers/internal/harnessinit"
	"github.com/lawzava/megapowers/internal/readiness"
	"github.com/lawzava/megapowers/internal/scopecheck"
)

// Version is overridden at release build time via -ldflags "-X main.Version=...".
var Version = "0.60.0"

func main() {
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}

func run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	b := brand.Current()
	if len(args) == 0 {
		printUsage(stdout, b)
		return 0
	}
	switch args[0] {
	case "init":
		return harnessinit.Run(args[1:], stdout, stderr)
	case "doctor":
		return doctor.Run(args[1:], stdout, stderr)
	case "enforce":
		return enforce.Run(args[1:], stdin, stdout, stderr)
	case "scopecheck":
		return scopecheck.Run(args[1:], stdout, stderr)
	case "blueprint":
		return blueprint.Run(args[1:], stdin, stdout, stderr)
	case "ready":
		return readiness.Run(args[1:], stdout, stderr)
	case "version", "--version", "-v":
		fmt.Fprintf(stdout, "%s %s\n", b.CLI, Version)
		return 0
	case "help", "--help", "-h":
		printUsage(stdout, b)
		return 0
	default:
		fmt.Fprintf(stderr, "%s: unknown command %q\n\n", b.CLI, args[0])
		printUsage(stderr, b)
		return 2
	}
}

func printUsage(w io.Writer, b brand.Meta) {
	fmt.Fprintf(w, `%s (%s) - software factory CLI and enforcement companion

Usage:
  %s <command> [flags]

Commands:
  init        Detect harnesses, install binary under ~/.config/%s/bin/, wire absolute-path hooks, run doctor and ready
  doctor      Verify installed binary, harness hooks, blueprint.json, and local toolchain
  enforce     Run deterministic PreToolUse, PostToolUse, bar-guard, Stop, or PostCompact hook
  scopecheck  Verify all changed files in a worktree stay within owned globs
  blueprint   Validate blueprint.json and classify diff risk tier (Tier 0/1/2)
  ready       Run the 8-pillar Factory Readiness audit and print an A-F scorecard
  version     Print CLI version
`, b.CLI, b.DisplayName, b.CLI, b.Slug)
}
