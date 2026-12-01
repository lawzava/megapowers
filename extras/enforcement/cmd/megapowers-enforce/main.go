// Command megapowers-enforce is an optional, opt-in deterministic hook handler
// for Claude Code and Codex CLI. It lives outside plugins/megapowers/ so the
// shipped plugin remains passive and code-free.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

const factualAAnchor = `Megapowers session boundaries (factual anchor):
1. Confirm exact target, effect, environment, and scope before external writes or destructive actions.
2. Fix root causes rather than skipping tests, weakening assertions, or adding lint suppressions.
3. Run fresh acceptance checks on the current state and report any unverified gaps before claiming done.`

type hookInput struct {
	HookEventName        string         `json:"hook_event_name"`
	ToolName             string         `json:"tool_name"`
	ToolInput            map[string]any `json:"tool_input"`
	CWD                  string         `json:"cwd"`
	LastAssistantMessage string         `json:"last_assistant_message"`
	StopHookActive       bool           `json:"stop_hook_active"`
}

type hookSpecificOutput struct {
	HookEventName            string `json:"hookEventName,omitempty"`
	PermissionDecision       string `json:"permissionDecision,omitempty"`
	PermissionDecisionReason string `json:"permissionDecisionReason,omitempty"`
	AdditionalContext        string `json:"additionalContext,omitempty"`
}

type hookResponse struct {
	Decision           string              `json:"decision,omitempty"`
	Reason             string              `json:"reason,omitempty"`
	HookSpecificOutput *hookSpecificOutput `json:"hookSpecificOutput,omitempty"`
}

var (
	skipPattern                     = regexp.MustCompile(`\bt\.Skip(f|Now)?\s*\(|\.(skip|only)\s*\(|\bit\.todo\s*\(|\b(xit|xdescribe)\s*\(|\bpytest\.mark\.(skip|skipif|xfail)\b|@unittest\.skip\b|\bpytest\.skip\s*\(|#\[\s*ignore\s*\]`)
	suppressionPattern              = regexp.MustCompile(`\bnolint\b|//\s*lint:ignore\b|#\s*nosec\b|\bnosemgrep\b|eslint-disable|@SuppressWarnings\b|#\s*pylint:\s*disable\b|#\s*pyright:\s*ignore\b|@ts-ignore\b|@ts-expect-error\b|#\s*noqa\b|#\s*type:\s*ignore\b|gitleaks:allow|#\[\s*allow\s*\(|//\s*@ts-nocheck\b|istanbul ignore|pragma:\s*no cover`)
	emptyErrorPattern               = regexp.MustCompile(`\bcatch\s*(\([^)]*\)\s*)?\{\s*\}|\bexcept\b[^:]*:\s*pass\s*(#.*)?$|\bif\s+err\s*!=\s*nil\s*\{\s*\}`)
	multilineBraceEmptyErrorPattern = regexp.MustCompile(`\bcatch\s*(\([^)]*\)\s*)?\{\s*\}|\bif\s+err\s*!=\s*nil\s*\{\s*\}`)
	pythonExceptHeaderPattern       = regexp.MustCompile(`^([ \t]*)except\b[^:\n]*:\s*(?:#.*)?$`)
	pythonPassLinePattern           = regexp.MustCompile(`^([ \t]+)pass\s*(?:#.*)?$`)
	unifiedHunkHeaderPattern        = regexp.MustCompile(`^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@`)
	waiverPattern                   = regexp.MustCompile(`\bbar-guard:allow[ \t]+\S`)

	completionClaimPattern = regexp.MustCompile(`(?i)\b(done|complete|completed|ready to merge|ready for review|all set|fixed|resolved|finished)\b`)
	explicitGapPattern     = regexp.MustCompile(`(?i)(not verified|\bunverified\b|\bnot run\b|\bskipped\b|\bblocked\b)`)
	hedgeOrNegatePattern   = regexp.MustCompile(`(?i)\b(not|never|didn't|hasn't|haven't|won't|wouldn't|might|may|maybe|probably|hopefully|should|could|would|if|whether|without|unless)\b`)
	ranReceiptPattern      = regexp.MustCompile(`(?i)(?:^|\b(?:and|then)\s+)(?:(?:i|we)\s+)?(?:ran|executed|verified\s+with)\s+` + "`?" + `(?:go test|npm test|vitest|pytest|cargo test|validate\.sh|make test|node --test)(?:\s+(?:-[A-Za-z0-9._=/-]+|\.?/[A-Za-z0-9._/@:-]+|[A-Za-z0-9_.-]+/[A-Za-z0-9._/@:-]+)){0,6}` + "`?" + `\s*(?:[:(\-,]\s*|\s+)(?:passed|passing|exit 0|0 failed|succeeded|ok)\b`)
	directReceiptPattern   = regexp.MustCompile(`(?i)^` + "`?" + `(?:go test|npm test|vitest|pytest|cargo test|validate\.sh|make test|node --test)(?:\s+(?:-[A-Za-z0-9._=/-]+|\.?/[A-Za-z0-9._/@:-]+|[A-Za-z0-9_.-]+/[A-Za-z0-9._/@:-]+)){0,6}` + "`?" + `\s*(?:[:(\-,]\s*|\s+)(?:passed|passing|exit 0|0 failed|succeeded|ok)\b`)
	clauseBreakPattern     = regexp.MustCompile(`[\n;]+|\.(?:\s+|$)`)
)

func main() {
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}

func run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("megapowers-enforce", flag.ContinueOnError)
	fs.SetOutput(stderr)
	mode := fs.String("mode", "", "hook mode: pre-tool-use, bar-guard, post-edit-bar-guard, stop, post-compact")
	advisory := fs.Bool("advisory", false, "emit advisory context instead of blocking")
	ask := fs.Bool("ask", false, "emit PreToolUse ask confirmation (and advisory Stop context) instead of hard-blocking")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}
	raw, err := io.ReadAll(io.LimitReader(stdin, 4<<20))
	if err != nil {
		fmt.Fprintf(stderr, "megapowers-enforce: read stdin: %v\n", err)
		return 2
	}
	var input hookInput
	if len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, &input); err != nil {
			fmt.Fprintf(stderr, "megapowers-enforce: decode hook JSON: %v\n", err)
			return 2
		}
	}
	resolvedMode := *mode
	if resolvedMode == "" {
		resolvedMode = inferMode(input.HookEventName)
	}
	var resp hookResponse
	switch resolvedMode {
	case "pre-tool-use":
		resp = handlePreToolUse(input, *advisory, *ask)
	case "bar-guard":
		resp = handleEditBarGuard(input, *advisory, *ask, false)
	case "post-edit-bar-guard":
		resp = handleEditBarGuard(input, *advisory, *ask, true)
	case "stop":
		resp = handleStop(input, *advisory, *ask)
	case "post-compact", "session-start":
		eventName := input.HookEventName
		if eventName == "" {
			eventName = "PostCompact"
		}
		resp = hookResponse{
			HookSpecificOutput: &hookSpecificOutput{
				HookEventName:     eventName,
				AdditionalContext: factualAAnchor,
			},
		}
	default:
		fmt.Fprintf(stderr, "megapowers-enforce: unknown mode %q\n", resolvedMode)
		return 2
	}
	enc := json.NewEncoder(stdout)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(resp); err != nil {
		fmt.Fprintf(stderr, "megapowers-enforce: encode response: %v\n", err)
		return 2
	}
	return 0
}

func inferMode(event string) string {
	switch strings.ToLower(strings.TrimSpace(event)) {
	case "pretooluse":
		return "pre-tool-use"
	case "posttooluse":
		return "post-edit-bar-guard"
	case "stop":
		return "stop"
	case "postcompact", "sessionstart":
		return "post-compact"
	default:
		return ""
	}
}

func handlePreToolUse(input hookInput, advisory, ask bool) hookResponse {
	switch strings.ToLower(input.ToolName) {
	case "edit", "write", "multiedit", "notebookedit", "patch", "apply_patch":
		return handleEditBarGuard(input, advisory, ask, false)
	case "bash", "shell", "exec_command", "run_command":
	default:
		return hookResponse{}
	}
	if os.Getenv("MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL") == "1" {
		return hookResponse{}
	}
	cmd := firstString(input.ToolInput, "command", "cmd", "CommandLine")
	if strings.TrimSpace(cmd) == "" {
		return hookResponse{}
	}
	matched := inspectShellCommand(cmd)
	if matched == "" {
		return hookResponse{}
	}
	reason := fmt.Sprintf("Blocked external or destructive command (%s). Confirm exact target, effect, environment, and scope with the user first (use harness permissions or session-level MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL=1 for approved work).", matched)
	if advisory {
		return hookResponse{
			HookSpecificOutput: &hookSpecificOutput{
				HookEventName:     "PreToolUse",
				AdditionalContext: reason,
			},
		}
	}
	if ask {
		return hookResponse{
			HookSpecificOutput: &hookSpecificOutput{
				HookEventName:            "PreToolUse",
				PermissionDecision:       "ask",
				PermissionDecisionReason: reason,
			},
		}
	}
	return hookResponse{
		Decision: "block",
		Reason:   reason,
		HookSpecificOutput: &hookSpecificOutput{
			HookEventName:            "PreToolUse",
			PermissionDecision:       "deny",
			PermissionDecisionReason: reason,
		},
	}
}

type editUnit struct {
	content     string
	changedMask []bool
}

func handleEditBarGuard(input hookInput, advisory, ask, postEdit bool) hookResponse {
	switch strings.ToLower(input.ToolName) {
	case "edit", "write", "multiedit", "notebookedit", "patch", "apply_patch":
	default:
		return hookResponse{}
	}
	filePath := firstString(input.ToolInput, "file_path", "filePath", "path")
	units := extractEditUnits(input.ToolInput)
	if len(units) == 0 {
		return hookResponse{}
	}
	var finding string
	for _, unit := range units {
		if f := inspectEditContent(filePath, unit.content, unit.changedMask); f != "" {
			finding = f
			break
		}
	}
	if finding == "" {
		return hookResponse{}
	}
	eventName := input.HookEventName
	if postEdit {
		eventName = "PostToolUse"
	} else if eventName == "" {
		eventName = "PreToolUse"
	}
	isPre := !postEdit && strings.EqualFold(eventName, "PreToolUse")
	reason := fmt.Sprintf("bar-guard detected verification weakening in %s: %s. Fix the root cause instead, or document a deliberate waiver with `bar-guard:allow <reason>`.", filePath, finding)
	if advisory || !isPre {
		return hookResponse{
			Decision: func() string {
				if advisory || ask || postEdit {
					return ""
				}
				return "block"
			}(),
			Reason: func() string {
				if advisory || ask || postEdit {
					return ""
				}
				return reason
			}(),
			HookSpecificOutput: &hookSpecificOutput{
				HookEventName:     eventName,
				AdditionalContext: reason,
			},
		}
	}
	if ask {
		return hookResponse{
			HookSpecificOutput: &hookSpecificOutput{
				HookEventName:            "PreToolUse",
				PermissionDecision:       "ask",
				PermissionDecisionReason: reason,
			},
		}
	}
	return hookResponse{
		Decision: "block",
		Reason:   reason,
		HookSpecificOutput: &hookSpecificOutput{
			HookEventName:            "PreToolUse",
			PermissionDecision:       "deny",
			PermissionDecisionReason: reason,
		},
	}
}

func extractPatchEditUnits(patchText string) []editUnit {
	lines := strings.Split(patchText, "\n")
	isApplyPatch := false
	hasDiffGit := false
	hasHunk := false
	hasMinusHeader := false
	hasPlusHeader := false
	for _, l := range lines {
		if l == "*** Begin Patch" || strings.HasPrefix(l, "*** Update File:") || strings.HasPrefix(l, "*** Add File:") {
			isApplyPatch = true
		}
		if strings.HasPrefix(l, "diff --git ") {
			hasDiffGit = true
		}
		if unifiedHunkHeaderPattern.MatchString(l) {
			hasHunk = true
		}
		if strings.HasPrefix(l, "--- ") {
			hasMinusHeader = true
		}
		if strings.HasPrefix(l, "+++ ") {
			hasPlusHeader = true
		}
	}
	isUnifiedDiff := !isApplyPatch && (hasDiffGit || hasHunk || (hasMinusHeader && hasPlusHeader))
	if !isApplyPatch && !isUnifiedDiff {
		return []editUnit{{content: patchText}}
	}
	var units []editUnit
	var curLines []string
	var curMask []bool
	flush := func() {
		if len(curLines) > 0 {
			units = append(units, editUnit{
				content:     strings.Join(curLines, "\n"),
				changedMask: curMask,
			})
			curLines = nil
			curMask = nil
		}
	}
	inHunk := false
	oldRem, newRem := 0, 0
	for i := 0; i < len(lines); i++ {
		line := lines[i]
		if isApplyPatch {
			if line == "*** Begin Patch" || line == "*** End Patch" ||
				strings.HasPrefix(line, "*** Update File:") ||
				strings.HasPrefix(line, "*** Delete File:") ||
				strings.HasPrefix(line, "*** Move to:") {
				flush()
				inHunk = false
				continue
			}
			if strings.HasPrefix(line, "*** Add File:") {
				flush()
				inHunk = true
				continue
			}
			if line == "@@" || strings.HasPrefix(line, "@@ ") {
				flush()
				inHunk = true
				continue
			}
			if !inHunk {
				continue
			}
			if strings.HasPrefix(line, "+") {
				curLines = append(curLines, line[1:])
				curMask = append(curMask, true)
			} else if strings.HasPrefix(line, " ") {
				curLines = append(curLines, line[1:])
				curMask = append(curMask, false)
			}
			continue
		}
		if oldRem > 0 || newRem > 0 {
			if strings.HasPrefix(line, "+") {
				curLines = append(curLines, line[1:])
				curMask = append(curMask, true)
				if newRem > 0 {
					newRem--
				}
			} else if strings.HasPrefix(line, "-") {
				if oldRem > 0 {
					oldRem--
				}
			} else if strings.HasPrefix(line, `\`) {
				// "\ No newline at end of file" does not affect counts.
			} else {
				if strings.HasPrefix(line, " ") {
					curLines = append(curLines, line[1:])
				} else {
					curLines = append(curLines, line)
				}
				curMask = append(curMask, false)
				if oldRem > 0 {
					oldRem--
				}
				if newRem > 0 {
					newRem--
				}
			}
			if oldRem == 0 && newRem == 0 {
				flush()
			}
			continue
		}
		if strings.HasPrefix(line, "diff --git ") {
			flush()
			oldRem, newRem = 0, 0
			continue
		}
		if strings.HasPrefix(line, "--- ") && i+1 < len(lines) && strings.HasPrefix(lines[i+1], "+++ ") {
			flush()
			i++
			continue
		}
		if m := unifiedHunkHeaderPattern.FindStringSubmatch(line); m != nil {
			flush()
			oldRem = 1
			if m[2] != "" {
				if n, err := strconv.Atoi(m[2]); err == nil {
					oldRem = n
				}
			}
			newRem = 1
			if m[4] != "" {
				if n, err := strconv.Atoi(m[4]); err == nil {
					newRem = n
				}
			}
		}
	}
	flush()
	return units
}

func extractEditUnits(toolInput map[string]any) []editUnit {
	var out []editUnit
	for _, k := range []string{"new_string", "newString", "content", "Replacement"} {
		if v, ok := toolInput[k].(string); ok && v != "" {
			out = append(out, editUnit{content: v})
		}
	}
	if v, ok := toolInput["patchText"].(string); ok && v != "" {
		out = append(out, extractPatchEditUnits(v)...)
	}
	if edits, ok := toolInput["edits"].([]any); ok {
		for _, item := range edits {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			for _, k := range []string{"new_string", "newString", "content", "Replacement"} {
				if v, ok := m[k].(string); ok && v != "" {
					out = append(out, editUnit{content: v})
				}
			}
		}
	}
	return out
}

func hasVerificationResultOrGap(msg string) bool {
	if explicitGapPattern.MatchString(msg) {
		return true
	}
	for _, clause := range clauseBreakPattern.Split(msg, -1) {
		clause = strings.TrimSpace(clause)
		if clause == "" || strings.Contains(clause, "?") || hedgeOrNegatePattern.MatchString(clause) {
			continue
		}
		if ranReceiptPattern.MatchString(clause) || directReceiptPattern.MatchString(clause) {
			return true
		}
	}
	return false
}

func handleStop(input hookInput, advisory, ask bool) hookResponse {
	if input.StopHookActive {
		return hookResponse{}
	}
	dirty := dirtyCodeFiles(input.CWD)
	if len(dirty) == 0 {
		return hookResponse{}
	}
	msg := strings.TrimSpace(input.LastAssistantMessage)
	if msg == "" || !completionClaimPattern.MatchString(msg) || hasVerificationResultOrGap(msg) {
		return hookResponse{}
	}
	reason := fmt.Sprintf("Modified code files (%s) lack a fresh verification command/result or explicit NOT VERIFIED gap in the final message. Run the relevant check or state what remains unverified.", strings.Join(dirty, ", "))
	if advisory || ask {
		return hookResponse{
			HookSpecificOutput: &hookSpecificOutput{
				HookEventName:     "Stop",
				AdditionalContext: reason,
			},
		}
	}
	return hookResponse{
		Decision: "block",
		Reason:   reason,
	}
}

func hasEmptyPythonExceptSuite(lines []string, changedMask []bool) bool {
	for i := 0; i < len(lines); i++ {
		if waiverPattern.MatchString(lines[i]) {
			continue
		}
		m := pythonExceptHeaderPattern.FindStringSubmatch(lines[i])
		if m == nil {
			continue
		}
		baseIndent := len(m[1])
		var suiteIndices []int
		for j := i + 1; j < len(lines); j++ {
			trimmed := strings.TrimSpace(lines[j])
			if trimmed == "" || strings.HasPrefix(trimmed, "#") {
				continue
			}
			indent := len(lines[j]) - len(strings.TrimLeft(lines[j], " \t"))
			if indent <= baseIndent {
				break
			}
			suiteIndices = append(suiteIndices, j)
		}
		if len(suiteIndices) == 1 && pythonPassLinePattern.MatchString(lines[suiteIndices[0]]) {
			passIdx := suiteIndices[0]
			if waiverPattern.MatchString(lines[passIdx]) {
				continue
			}
			if changedMask == nil || changedMask[i] || changedMask[passIdx] {
				return true
			}
		}
	}
	return false
}

func hasMultilineBraceEmptyError(filteredLines []string, changedMask []bool) bool {
	joined := strings.Join(filteredLines, "\n")
	if changedMask == nil {
		return multilineBraceEmptyErrorPattern.MatchString(joined)
	}
	matches := multilineBraceEmptyErrorPattern.FindAllStringIndex(joined, -1)
	if len(matches) == 0 {
		return false
	}
	lineStarts := make([]int, len(filteredLines))
	offset := 0
	for i, line := range filteredLines {
		lineStarts[i] = offset
		offset += len(line) + 1
	}
	for _, span := range matches {
		start, end := span[0], span[1]-1
		for i, line := range filteredLines {
			ls := lineStarts[i]
			le := ls + len(line)
			if le >= start && ls <= end && changedMask[i] {
				return true
			}
		}
	}
	return false
}

func inspectEditContent(_, content string, changedMask []bool) string {
	lines := strings.Split(content, "\n")
	filtered := make([]string, 0, len(lines))
	for i, line := range lines {
		if waiverPattern.MatchString(line) {
			filtered = append(filtered, "/* bar-guard-waived */")
			continue
		}
		filtered = append(filtered, line)
		if changedMask != nil && !changedMask[i] {
			continue
		}
		if skipPattern.MatchString(line) {
			return "skipped or focused test"
		}
		if suppressionPattern.MatchString(line) {
			return "linter, type, or security suppression"
		}
		if emptyErrorPattern.MatchString(line) {
			return "empty error handler"
		}
	}
	if hasMultilineBraceEmptyError(filtered, changedMask) || hasEmptyPythonExceptSuite(lines, changedMask) {
		return "empty error handler"
	}
	return ""
}

func inspectShellCommand(command string) string {
	return inspectShellCommandDepth(command, 0)
}

func inspectShellCommandDepth(command string, depth int) string {
	if depth > 4 {
		return ""
	}
	for _, segment := range splitShellSegments(command) {
		tokens := tokenizeShell(segment)
		tokens = stripLeadingEnvAndWrappers(tokens)
		if len(tokens) == 0 {
			continue
		}
		if inner, ok := nestedShellScript(tokens); ok {
			if reason := inspectShellCommandDepth(inner, depth+1); reason != "" {
				return reason
			}
			continue
		}
		if reason := inspectCommandTokens(tokens); reason != "" {
			return reason
		}
	}
	return ""
}

func nestedShellScript(tokens []string) (string, bool) {
	if len(tokens) < 3 {
		return "", false
	}
	switch filepath.Base(tokens[0]) {
	case "sh", "bash", "zsh", "dash", "ksh":
		for i := 1; i < len(tokens)-1; i++ {
			if tokens[i] == "-c" || tokens[i] == "-lc" || tokens[i] == "-ec" {
				return tokens[i+1], true
			}
		}
	case "eval":
		return strings.Join(tokens[1:], " "), true
	}
	return "", false
}

func inspectCommandTokens(tokens []string) string {
	cmd := filepath.Base(tokens[0])
	args := tokens[1:]
	switch cmd {
	case "git":
		sub, rest := gitSubcommand(args)
		switch sub {
		case "push":
			for _, a := range rest {
				if a == "--force" || a == "-f" || a == "--force-with-lease" {
					return "git push --force"
				}
			}
			return "git push"
		case "reset":
			for _, a := range rest {
				if a == "--hard" {
					return "git reset --hard"
				}
			}
		case "clean":
			for _, a := range rest {
				if strings.HasPrefix(a, "-") && (strings.Contains(a, "f") || a == "--force") {
					return "git clean -f"
				}
			}
		case "branch":
			for _, a := range rest {
				if a == "-D" {
					return "git branch -D"
				}
			}
		case "commit":
			for _, a := range rest {
				if a == "--no-verify" || a == "-n" {
					return "git commit --no-verify"
				}
				if a == "--no-gpg-sign" {
					return "git commit --no-gpg-sign"
				}
			}
		}
	case "gh":
		if len(args) >= 2 {
			switch args[0] {
			case "pr":
				switch args[1] {
				case "merge", "comment", "close", "create", "edit", "review":
					return "gh pr " + args[1]
				}
			case "issue":
				switch args[1] {
				case "comment", "close", "create", "edit":
					return "gh issue " + args[1]
				}
			case "release":
				switch args[1] {
				case "create", "delete", "edit":
					return "gh release " + args[1]
				}
			case "api":
				if hasMutatingHTTPFlag(args[1:]) {
					return "gh api mutation"
				}
			}
		}
	case "npm", "pnpm", "yarn", "cargo":
		if len(args) > 0 && args[0] == "publish" {
			return cmd + " publish"
		}
	case "kubectl":
		if len(args) > 0 {
			switch args[0] {
			case "apply", "delete", "patch", "scale", "rollout":
				return "kubectl " + args[0]
			}
		}
	case "terraform", "tofu":
		if len(args) > 0 && (args[0] == "apply" || args[0] == "destroy") {
			return cmd + " " + args[0]
		}
	case "helm":
		if len(args) > 0 && (args[0] == "install" || args[0] == "upgrade" || args[0] == "uninstall" || args[0] == "delete") {
			return "helm " + args[0]
		}
	case "curl", "wget":
		if hasMutatingHTTPFlag(args) && hasNonLocalURL(args) {
			return cmd + " external write"
		}
	case "rm":
		recursive, force := false, false
		var targets []string
		for _, a := range args {
			if a == "--" {
				continue
			}
			if strings.HasPrefix(a, "--") {
				if a == "--recursive" {
					recursive = true
				}
				if a == "--force" {
					force = true
				}
				continue
			}
			if strings.HasPrefix(a, "-") && len(a) > 1 {
				if strings.ContainsAny(a[1:], "rR") {
					recursive = true
				}
				if strings.Contains(a[1:], "f") {
					force = true
				}
				continue
			}
			targets = append(targets, a)
		}
		if recursive && force {
			for _, t := range targets {
				clean := strings.TrimSpace(t)
				if clean == "/" || clean == "~" || clean == "." || clean == ".." || clean == "*" || strings.HasPrefix(clean, "~/") {
					return "rm -rf " + clean
				}
			}
		}
	}
	return ""
}

func gitSubcommand(args []string) (string, []string) {
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "-C" || a == "-c" || a == "--git-dir" || a == "--work-tree" {
			i++
			continue
		}
		if strings.HasPrefix(a, "-") {
			continue
		}
		return a, args[i+1:]
	}
	return "", nil
}

func hasMutatingHTTPFlag(args []string) bool {
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "-X" || a == "--request" || a == "--method":
			if i+1 < len(args) {
				m := strings.ToUpper(args[i+1])
				if m == "POST" || m == "PUT" || m == "PATCH" || m == "DELETE" {
					return true
				}
			}
		case strings.HasPrefix(a, "-X"):
			m := strings.ToUpper(strings.TrimPrefix(a, "-X"))
			if m == "POST" || m == "PUT" || m == "PATCH" || m == "DELETE" {
				return true
			}
		case a == "-d" || a == "--data" || a == "--data-raw" || a == "--data-binary" || a == "--json" || a == "-F" || a == "-f" || a == "--field":
			return true
		}
	}
	return false
}

func hasNonLocalURL(args []string) bool {
	for _, a := range args {
		if !strings.HasPrefix(a, "http://") && !strings.HasPrefix(a, "https://") {
			continue
		}
		u, err := url.Parse(a)
		if err != nil {
			return true
		}
		host := strings.ToLower(u.Hostname())
		if host != "localhost" && host != "127.0.0.1" && host != "::1" {
			return true
		}
	}
	return false
}

func stripLeadingEnvAndWrappers(tokens []string) []string {
	for len(tokens) > 0 {
		t := tokens[0]
		if strings.Contains(t, "=") && !strings.HasPrefix(t, "-") && !strings.HasPrefix(t, "=") {
			tokens = tokens[1:]
			continue
		}
		switch filepath.Base(t) {
		case "env":
			tokens = tokens[1:]
			for len(tokens) > 0 {
				arg := tokens[0]
				if arg == "--" {
					tokens = tokens[1:]
					break
				}
				if arg == "-S" || arg == "--split-string" {
					if len(tokens) >= 2 {
						expanded := tokenizeShell(tokens[1])
						tokens = append(expanded, tokens[2:]...)
						continue
					}
					tokens = tokens[1:]
					continue
				}
				if strings.HasPrefix(arg, "-S") && len(arg) > 2 {
					expanded := tokenizeShell(strings.TrimPrefix(arg, "-S"))
					tokens = append(expanded, tokens[1:]...)
					continue
				}
				if strings.HasPrefix(arg, "--split-string=") {
					expanded := tokenizeShell(strings.TrimPrefix(arg, "--split-string="))
					tokens = append(expanded, tokens[1:]...)
					continue
				}
				if arg == "-u" || arg == "--unset" || arg == "-C" || arg == "--chdir" {
					if len(tokens) >= 2 {
						tokens = tokens[2:]
						continue
					}
					tokens = tokens[1:]
					continue
				}
				if strings.HasPrefix(arg, "-") {
					tokens = tokens[1:]
					continue
				}
				break
			}
			continue
		case "sudo":
			tokens = tokens[1:]
			for len(tokens) > 0 {
				arg := tokens[0]
				if arg == "--" {
					tokens = tokens[1:]
					break
				}
				if arg == "-u" || arg == "-g" || arg == "-C" || arg == "-h" || arg == "-p" || arg == "-r" || arg == "-t" || arg == "-U" {
					if len(tokens) >= 2 {
						tokens = tokens[2:]
						continue
					}
					tokens = tokens[1:]
					continue
				}
				if strings.HasPrefix(arg, "-") {
					tokens = tokens[1:]
					continue
				}
				break
			}
			continue
		case "command", "nohup", "exec":
			tokens = tokens[1:]
			for len(tokens) > 0 && strings.HasPrefix(tokens[0], "-") {
				arg := tokens[0]
				tokens = tokens[1:]
				if arg == "--" {
					break
				}
			}
			continue
		case "timeout":
			tokens = tokens[1:]
			for len(tokens) > 0 {
				arg := tokens[0]
				if arg == "--" {
					tokens = tokens[1:]
					break
				}
				if arg == "-k" || arg == "--kill-after" || arg == "-s" || arg == "--signal" {
					if len(tokens) >= 2 {
						tokens = tokens[2:]
						continue
					}
					tokens = tokens[1:]
					continue
				}
				if strings.HasPrefix(arg, "-") {
					tokens = tokens[1:]
					continue
				}
				break
			}
			if len(tokens) > 0 {
				tokens = tokens[1:] // duration argument
			}
			continue
		case "nice":
			tokens = tokens[1:]
			if len(tokens) >= 2 && (tokens[0] == "-n" || tokens[0] == "--adjustment") {
				tokens = tokens[2:]
			} else if len(tokens) > 0 && strings.HasPrefix(tokens[0], "-") {
				tokens = tokens[1:]
			}
			continue
		}
		break
	}
	return tokens
}

type heredocSpec struct {
	delimiter string
	stripTabs bool
}

func stripHeredocBodies(command string) string {
	if !strings.Contains(command, "<<") {
		return command
	}
	lines := strings.Split(command, "\n")
	out := make([]string, 0, len(lines))
	var pending []heredocSpec
	for _, line := range lines {
		if len(pending) > 0 {
			top := pending[0]
			candidate := line
			if top.stripTabs {
				candidate = strings.TrimLeft(candidate, "\t")
			}
			if candidate == top.delimiter {
				pending = pending[1:]
			}
			continue
		}
		out = append(out, line)
		var quote byte
		escaped := false
		for i := 0; i < len(line); i++ {
			c := line[i]
			if escaped {
				escaped = false
				continue
			}
			if quote == 0 && c == '\\' {
				escaped = true
				continue
			}
			if quote != 0 {
				if c == quote {
					quote = 0
				}
				continue
			}
			if c == '\'' || c == '"' {
				quote = c
				continue
			}
			if c == '<' && i+1 < len(line) && line[i+1] == '<' {
				if i+2 < len(line) && line[i+2] == '<' {
					i += 2
					continue
				}
				j := i + 2
				stripTabs := false
				if j < len(line) && line[j] == '-' {
					stripTabs = true
					j++
				}
				for j < len(line) && (line[j] == ' ' || line[j] == '\t') {
					j++
				}
				var delim strings.Builder
				var dq byte
				for j < len(line) {
					ch := line[j]
					if dq != 0 {
						if ch == dq {
							dq = 0
							j++
							continue
						}
						delim.WriteByte(ch)
						j++
						continue
					}
					if ch == '\'' || ch == '"' {
						dq = ch
						j++
						continue
					}
					if ch == '\\' && j+1 < len(line) {
						delim.WriteByte(line[j+1])
						j += 2
						continue
					}
					if ch == ' ' || ch == '\t' || ch == '\r' || ch == ';' || ch == '&' || ch == '|' || ch == '<' || ch == '>' || ch == '(' || ch == ')' {
						break
					}
					delim.WriteByte(ch)
					j++
				}
				if delim.Len() > 0 {
					pending = append(pending, heredocSpec{delimiter: delim.String(), stripTabs: stripTabs})
				}
				i = j - 1
			}
		}
	}
	return strings.Join(out, "\n")
}

func splitShellSegments(s string) []string {
	s = stripHeredocBodies(s)
	var segments []string
	var cur strings.Builder
	var quote byte
	escaped := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if escaped {
			cur.WriteByte(c)
			escaped = false
			continue
		}
		if quote == 0 && c == '\\' {
			escaped = true
			cur.WriteByte(c)
			continue
		}
		if quote != 0 {
			if c == quote {
				quote = 0
			}
			cur.WriteByte(c)
			continue
		}
		if c == '\'' || c == '"' {
			quote = c
			cur.WriteByte(c)
			continue
		}
		if c == ';' || c == '\n' || c == '|' || c == '&' {
			if strings.TrimSpace(cur.String()) != "" {
				segments = append(segments, cur.String())
			}
			cur.Reset()
			if (c == '|' || c == '&') && i+1 < len(s) && s[i+1] == c {
				i++
			}
			continue
		}
		cur.WriteByte(c)
	}
	if strings.TrimSpace(cur.String()) != "" {
		segments = append(segments, cur.String())
	}
	return segments
}

func tokenizeShell(s string) []string {
	var tokens []string
	var cur strings.Builder
	var quote byte
	escaped := false
	inToken := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if escaped {
			cur.WriteByte(c)
			escaped = false
			inToken = true
			continue
		}
		if quote == 0 && c == '\\' {
			escaped = true
			inToken = true
			continue
		}
		if quote != 0 {
			if c == quote {
				quote = 0
			} else {
				cur.WriteByte(c)
			}
			continue
		}
		if c == '\'' || c == '"' {
			quote = c
			inToken = true
			continue
		}
		if c == ' ' || c == '\t' || c == '\r' || c == '\n' {
			if inToken {
				tokens = append(tokens, cur.String())
				cur.Reset()
				inToken = false
			}
			continue
		}
		cur.WriteByte(c)
		inToken = true
	}
	if inToken {
		tokens = append(tokens, cur.String())
	}
	return tokens
}

func dirtyCodeFiles(cwd string) []string {
	if strings.TrimSpace(cwd) == "" {
		return nil
	}
	cmd := exec.Command("git", "-C", cwd, "status", "--porcelain=v1", "-uall", "-z")
	out, err := cmd.Output()
	if err != nil {
		return nil
	}
	records := bytes.Split(out, []byte{0})
	var files []string
	for i := 0; i < len(records); i++ {
		rec := string(records[i])
		if len(rec) < 4 {
			continue
		}
		xy := rec[:2]
		path := rec[3:]
		if xy[0] == 'R' || xy[0] == 'C' || xy[1] == 'R' || xy[1] == 'C' {
			// In -z mode, the next NUL-delimited record holds the original path.
			i++
		}
		switch strings.ToLower(filepath.Ext(path)) {
		case ".go", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs", ".sh", ".sql":
			files = append(files, path)
		}
	}
	return files
}

func firstString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k].(string); ok && v != "" {
			return v
		}
	}
	return ""
}
