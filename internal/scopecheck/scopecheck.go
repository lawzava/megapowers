// Package scopecheck checks whether all changed files in a Git worktree
// (committed since --base, staged, unstaged, and non-ignored untracked)
// stay inside an explicit set of owned path globs.
package scopecheck

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os/exec"
	"sort"
	"strings"

	"github.com/lawzava/megapowers/internal/blueprint"
)

type stringSlice []string

func (s *stringSlice) String() string { return strings.Join(*s, ",") }
func (s *stringSlice) Set(v string) error {
	v = strings.TrimSpace(v)
	if v == "" {
		return errors.New("owned pattern must not be empty")
	}
	*s = append(*s, v)
	return nil
}

// Report is the structured result of a scope check.
type Report struct {
	Worktree string   `json:"worktree"`
	Base     string   `json:"base"`
	Owned    []string `json:"owned"`
	Outside  []string `json:"outside"`
	Changed  int      `json:"changed"`
}

// Run executes the scopecheck subcommand.
// Exit codes: 0 all changed paths are owned, 3 one or more paths are outside,
// 2 usage or git inspection error.
func Run(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("scopecheck", flag.ContinueOnError)
	fs.SetOutput(stderr)
	worktree := fs.String("worktree", ".", "git worktree directory to inspect")
	base := fs.String("base", "main", "base git revision")
	asJSON := fs.Bool("json", false, "emit JSON output")
	var owned stringSlice
	fs.Var(&owned, "owned", "owned path glob (repeatable)")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}
	if len(owned) == 0 {
		fmt.Fprintln(stderr, "usage: scopecheck --worktree <dir> --base <ref> --owned <glob> [--owned <glob>...]")
		return 2
	}
	rep, err := Check(*worktree, *base, owned)
	if err != nil {
		fmt.Fprintf(stderr, "scopecheck: %v\n", err)
		return 2
	}
	if *asJSON {
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(rep)
	} else {
		for _, p := range rep.Owned {
			fmt.Fprintf(stdout, "owned\t%s\n", p)
		}
		for _, p := range rep.Outside {
			fmt.Fprintf(stdout, "outside\t%s\n", p)
		}
		fmt.Fprintf(stdout, "scopecheck: %d changed, %d outside\n", rep.Changed, len(rep.Outside))
	}
	if len(rep.Outside) > 0 {
		return 3
	}
	return 0
}

// Check inspects changed files in worktree relative to base against owned globs.
func Check(worktree, base string, ownedGlobs []string) (Report, error) {
	if strings.TrimSpace(worktree) == "" {
		worktree = "."
	}
	if strings.TrimSpace(base) == "" {
		return Report{}, errors.New("base ref is required")
	}
	if len(ownedGlobs) == 0 {
		return Report{}, errors.New("at least one --owned glob is required")
	}
	if _, err := gitOutput(worktree, "rev-parse", "--verify", base+"^{commit}"); err != nil {
		return Report{}, fmt.Errorf("invalid base ref %q: %w", base, err)
	}
	topRaw, err := gitOutput(worktree, "rev-parse", "--show-toplevel")
	if err != nil {
		return Report{}, fmt.Errorf("resolve git toplevel: %w", err)
	}
	topRoot := strings.TrimSpace(string(topRaw))

	changedSet := map[string]struct{}{}
	// 1. Committed + staged + unstaged relative to base commit (from repo root, including gitlink changes even when ignore=all).
	if out, err := gitOutput(topRoot, "diff", "--ignore-submodules=none", "--name-status", "-z", base); err != nil {
		return Report{}, fmt.Errorf("git diff %s: %w", base, err)
	} else {
		for _, p := range parseNameStatusZ(out) {
			changedSet[p] = struct{}{}
		}
	}
	// 2. Also include staged-only changes vs base in case a file was staged then reverted in worktree.
	if out, err := gitOutput(topRoot, "diff", "--cached", "--ignore-submodules=none", "--name-status", "-z", base); err != nil {
		return Report{}, fmt.Errorf("git diff --cached %s: %w", base, err)
	} else {
		for _, p := range parseNameStatusZ(out) {
			changedSet[p] = struct{}{}
		}
	}
	// 3. Non-ignored untracked files across the full repository root (not just current subdir).
	if out, err := gitOutput(topRoot, "ls-files", "--others", "--exclude-standard", "-z"); err != nil {
		return Report{}, fmt.Errorf("git ls-files: %w", err)
	} else {
		for _, raw := range bytes.Split(out, []byte{0}) {
			if len(raw) > 0 {
				changedSet[string(raw)] = struct{}{}
			}
		}
	}
	// 4. Catch dirty submodules even when .gitmodules sets ignore = dirty/all.
	if out, err := gitOutput(topRoot, "status", "--porcelain=v1", "-z", "--ignore-submodules=none"); err != nil {
		return Report{}, fmt.Errorf("git status: %w", err)
	} else {
		for _, p := range parsePorcelainZ(out) {
			changedSet[p] = struct{}{}
		}
	}

	changed := make([]string, 0, len(changedSet))
	for p := range changedSet {
		changed = append(changed, p)
	}
	sort.Strings(changed)

	rep := Report{
		Worktree: worktree,
		Base:     base,
		Owned:    []string{},
		Outside:  []string{},
		Changed:  len(changed),
	}
	for _, p := range changed {
		if matchesAny(ownedGlobs, p) {
			rep.Owned = append(rep.Owned, p)
		} else {
			rep.Outside = append(rep.Outside, p)
		}
	}
	return rep, nil
}

func matchesAny(globs []string, path string) bool {
	for _, g := range globs {
		if strings.HasSuffix(g, "/") {
			if strings.HasPrefix(path, g) {
				return true
			}
			continue
		}
		if blueprint.MatchGlob(g, path) {
			return true
		}
	}
	return false
}

func parseNameStatusZ(raw []byte) []string {
	parts := bytes.Split(raw, []byte{0})
	var paths []string
	for i := 0; i < len(parts); {
		status := string(parts[i])
		if status == "" {
			i++
			continue
		}
		i++
		if i >= len(parts) {
			break
		}
		first := string(parts[i])
		if first != "" {
			paths = append(paths, first)
		}
		i++
		if strings.HasPrefix(status, "R") || strings.HasPrefix(status, "C") {
			if i < len(parts) && len(parts[i]) > 0 {
				paths = append(paths, string(parts[i]))
			}
			i++
		}
	}
	return paths
}

func parsePorcelainZ(raw []byte) []string {
	parts := bytes.Split(raw, []byte{0})
	var paths []string
	for i := 0; i < len(parts); i++ {
		rec := string(parts[i])
		if len(rec) < 4 {
			continue
		}
		xy := rec[:2]
		p := rec[3:]
		if p != "" {
			paths = append(paths, p)
		}
		if xy[0] == 'R' || xy[0] == 'C' || xy[1] == 'R' || xy[1] == 'C' {
			i++
			if i < len(parts) && len(parts[i]) > 0 {
				paths = append(paths, string(parts[i]))
			}
		}
	}
	return paths
}

func gitOutput(dir string, args ...string) ([]byte, error) {
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	var out, stderr bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg != "" {
			return nil, fmt.Errorf("%w: %s", err, msg)
		}
		return nil, err
	}
	return out.Bytes(), nil
}
