package enforce

import (
	"encoding/json"
	"io/fs"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/lawzava/megapowers/internal/blueprint"
)

// nil keeps runner discovery. A non-nil empty map is a broken opt-in,
// never permission to fall back to a runner or a prose result.
type verificationScopes map[string]scopedGate

type scopedGate struct {
	command string
	dirs    []string
}

func loadVerificationScopes(cwd string) verificationScopes {
	_, scopes := blueprintGates(canonicalRepoRoot(cwd))
	return scopes
}

func validDir(dir string) bool {
	return fs.ValidPath(dir) && strings.TrimSpace(dir) == dir && !strings.ContainsAny(dir, `\:*?[]{}!`)
}

var simpleArg = regexp.MustCompile(`^[A-Za-z0-9_./:@%+=,-]+$`)

func parseScopes(raw json.RawMessage, gates map[string]any) verificationScopes {
	var dirs map[string]json.RawMessage
	if json.Unmarshal(raw, &dirs) != nil {
		return verificationScopes{}
	}
	scopes := verificationScopes{}
	for name, value := range dirs {
		invalid := verificationScopes{name: {}}
		var prefixes []string
		if strings.TrimSpace(name) == "" || json.Unmarshal(value, &prefixes) != nil || len(prefixes) == 0 {
			return invalid
		}
		for _, prefix := range prefixes {
			if !validDir(prefix) {
				return invalid
			}
		}
		var command string
		switch gate := gates[name].(type) {
		case string:
			command = gate
		case []any:
			var argv []string
			for _, arg := range gate {
				s, ok := arg.(string)
				if !ok || !simpleArg.MatchString(s) {
					return invalid
				}
				argv = append(argv, s)
			}
			command = strings.Join(argv, " ")
		}
		if !blueprint.SimpleGate(strings.Split(command, " ")) {
			return invalid
		}
		scopes[name] = scopedGate{command, prefixes}
	}
	return scopes
}

func (r *sessionReceipt) markEdited(files []string) {
	if len(files) == 0 {
		return
	}
	r.ModifiedCodeFiles = mergePaths(r.ModifiedCodeFiles, files)
	r.UnverifiedCodeFiles = mergePaths(r.UnverifiedCodeFiles, files)
	r.VerificationFresh = false
	for _, file := range files {
		delete(r.PassedGates, file)
	}
}

func (r *sessionReceipt) recordCheck(cmd, cwd string, passed bool, now time.Time) {
	cwd = resolvedCWD(cwd)
	root := canonicalRepoRoot(cwd)
	if r.BaselineCaptured && root != canonicalRepoRoot(r.BaselineCWD) {
		return
	}
	originalKey := checkKey(displayPath(cwd, root), cmd)
	key := originalKey
	gates, scopes := blueprintGates(root)
	var runs []verificationRun
	if scopes == nil {
		runs = verificationRuns(cmd, gates, 0, root, cwd)
		if len(runs) == 0 {
			return
		}
		for _, run := range runs {
			// A baseline-less legacy receipt cannot authorize Stop. Preserve
			// its diagnostic runner history for tools with unknown scope.
			if run.unresolved && passed && (r.BaselineCaptured || goPackageRunner(run.tokens)) {
				return
			}
		}
		if len(runs) == 1 && !runs[0].unresolved && strings.HasPrefix(cmd, "cd ") && len(splitShellSegmentsDetailed(cmd)) == 2 && strings.HasSuffix(cmd, runs[0].command) {
			key = checkKey(runs[0].dir, runs[0].command)
		}
	} else {
		declared := false
		for name, gate := range scopes {
			if gate.command == cmd && filepath.Clean(cwd) == root {
				declared = true
				if !passed {
					for _, evidence := range r.PassedGates {
						delete(evidence, name)
					}
				}
			}
		}
		if !declared {
			scopes.refresh(r)
			return
		}
	}
	if !passed {
		failures := &r.FailedCommands
		if scopes != nil {
			failures = &r.FailedGates
		}
		if *failures == nil {
			*failures = map[string]bool{}
		}
		(*failures)[key] = true
		r.VerificationFresh = false
		scopes.refresh(r)
		return
	}
	delete(r.FailedCommands, key)
	delete(r.FailedCommands, originalKey)
	delete(r.FailedGates, key)
	r.LastGateCmd = cmd
	r.LastGateAt = now.Format(time.RFC3339)
	if scopes != nil {
		if r.PassedGates == nil {
			r.PassedGates = map[string]map[string]string{}
		}
		for _, file := range r.ModifiedCodeFiles {
			for name, gate := range scopes {
				if gate.command == cmd && matchesDir(file, gate.dirs) {
					if r.PassedGates[file] == nil {
						r.PassedGates[file] = map[string]string{}
					}
					r.PassedGates[file][name] = cmd
				}
			}
		}
	} else {
		for _, run := range runs {
			r.UnverifiedCodeFiles = uncovered(run.tokens, run.dir, r.UnverifiedCodeFiles)
			delete(r.FailedCommands, checkKey(run.dir, run.command))
			if run.dir == "." && run.command == "go test ./..." {
				for failed := range r.FailedCommands {
					if plainPackageTest(failed) {
						delete(r.FailedCommands, failed)
					}
				}
			}
		}
		r.VerificationFresh = len(r.UnverifiedCodeFiles) == 0
	}
	scopes.refresh(r)
}

func checkKey(dir, command string) string {
	if dir == "" || dir == "." {
		return command
	}
	return dir + ": " + command
}

// Only the unfiltered root suite subsumes plain local package tests.
func plainPackageTest(key string) bool {
	if dir, command, ok := strings.Cut(key, ": "); ok && validDir(dir) {
		key = command
	}
	args := strings.Fields(key)
	if len(args) < 2 || args[0] != "go" || args[1] != "test" {
		return false
	}
	for i := 2; i < len(args); i++ {
		arg := args[i]
		if arg == "-run" && i+1 < len(args) && simpleArg.MatchString(args[i+1]) {
			i++
			continue
		}
		if strings.HasPrefix(arg, "-run=") && simpleArg.MatchString(arg) {
			continue
		}
		if arg != "." && (!strings.HasPrefix(arg, "./") || !validDir(arg[2:]) || !simpleArg.MatchString(arg)) {
			return false
		}
	}
	return true
}

func matchesDir(file string, dirs []string) bool {
	for _, dir := range dirs {
		if dir == "." || strings.HasPrefix(file, dir+"/") {
			return true
		}
	}
	return false
}

// Recompute at Stop too: edits observed by git and scope changes can
// invalidate evidence without a PostToolUse event.
func (scopes verificationScopes) refresh(r *sessionReceipt) []string {
	var missing []string
	if scopes != nil {
		r.UnverifiedCodeFiles = nil
		if len(scopes) == 0 {
			missing = append(missing, "invalid verification_scopes")
		}
		declared := map[string]bool{}
		for name, gate := range scopes {
			if gate.command == "" {
				missing = append(missing, "invalid verification_scopes gate "+name)
			}
			declared[gate.command] = true
		}
		if len(missing) == 0 {
			r.FailedCommands = nil
		}
		for cmd := range r.FailedGates {
			if !declared[cmd] {
				delete(r.FailedGates, cmd)
			} else {
				missing = append(missing, "passing rerun of "+cmd)
			}
		}
		for _, file := range r.ModifiedCodeFiles {
			before := len(missing)
			matched := false
			for name, gate := range scopes {
				if matchesDir(file, gate.dirs) {
					matched = true
					if r.PassedGates[file][name] != gate.command {
						missing = append(missing, name+" for "+file)
					}
				}
			}
			if !matched {
				missing = append(missing, "verification_scopes mapping for "+file)
			}
			if len(missing) != before {
				r.UnverifiedCodeFiles = append(r.UnverifiedCodeFiles, file)
			}
		}
		r.VerificationFresh = len(missing) == 0
	} else {
		r.FailedGates = nil
	}
	if scopes == nil {
		for cmd := range r.FailedCommands {
			missing = append(missing, "passing rerun of "+cmd)
			r.VerificationFresh = false
		}
	}
	sort.Strings(missing)
	return missing
}

func uncovered(runner []string, dir string, files []string) []string {
	var remaining []string
	for _, file := range files {
		if !runnerCovers(runner, dir, file) {
			remaining = append(remaining, file)
		}
	}
	return remaining
}

// Only infer scope for local Go package arguments. Preserve legacy
// runner behavior for commands whose coverage is unknown.
func goPackageRunner(tokens []string) bool {
	return len(tokens) >= 2 && strings.EqualFold(filepath.Base(tokens[0]), "go") && (strings.EqualFold(tokens[1], "test") || strings.EqualFold(tokens[1], "vet"))
}

func runnerCovers(tokens []string, cwd, file string) bool {
	if !goPackageRunner(tokens) {
		return true
	}
	var packages []string
	for i := 2; i < len(tokens); i++ {
		arg := tokens[i]
		if arg == "-args" || arg == "--args" || arg == "--" || arg == "2>&1" {
			break
		}
		switch arg {
		case "-race", "-v", "-short", "-cover", "-json", "-failfast":
			continue
		case "-timeout", "-count", "-tags", "-run":
			i++
			if i == len(tokens) {
				return false
			}
			continue
		}
		if strings.HasPrefix(arg, "-") {
			if strings.Contains(arg, "=") {
				continue
			}
			// A value such as -run ./... is not a package.
			return false
		}
		packages = append(packages, arg)
	}
	if len(packages) == 0 {
		packages = []string{"."}
	}
	for _, arg := range packages {
		if arg == "." && path.Dir(file) == path.Clean(cwd) {
			return true
		}
		if arg == "./..." {
			if cwd == "." || cwd == "" || strings.HasPrefix(file, cwd+"/") {
				return true
			}
			continue
		}
		if !strings.HasPrefix(arg, "./") {
			continue
		}
		dir, recursive := strings.CutSuffix(strings.TrimPrefix(arg, "./"), "/...")
		if !validDir(dir) {
			continue
		}
		dir = path.Join(cwd, dir)
		if recursive && strings.HasPrefix(file, dir+"/") || path.Dir(file) == dir {
			return true
		}
	}
	return false
}
