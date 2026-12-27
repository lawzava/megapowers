// Command megapowers-enforce is an optional, opt-in deterministic hook handler
// for Claude Code and Codex CLI. It lives outside plugins/megapowers/ so the
// shipped plugin remains passive and code-free.
//
// Modes (--mode; empty infers the mode from hook_event_name):
//
//   - pre-tool-use: shell commands are checked for hook or signing bypass
//     (--no-verify, --no-gpg-sign, git commit -n, HUSKY=0, LEFTHOOK=0,
//     -c core.hooksPath=) and long foreground sleep, then for external or
//     destructive effects. MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL=1 skips only
//     the external or destructive check. Edit tools run bar-guard.
//   - post-tool-use: records code files edited by this session and passing
//     verification commands in a 0600 receipt under os.TempDir(), then
//     returns post-edit bar-guard diagnostics.
//   - bar-guard, post-edit-bar-guard: verification-weakening checks for edits.
//   - stop: with a session receipt, blocks a completion claim only when this
//     session edited code after its last passing check (a NOT VERIFIED gap
//     passes; prose receipts do not). Without a receipt, it falls back to
//     dirty git files plus a prose receipt.
//   - post-compact, session-start: emit the factual session anchor.
//
// --advisory emits context instead of blocking; --ask asks on PreToolUse
// (a long foreground sleep is denied, not asked) and warns without blocking
// on Stop.
package enforce

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const factualAAnchor = `Megapowers session boundaries (factual anchor):
1. Confirm exact target, effect, environment, and scope before external writes or destructive actions.
2. Fix root causes rather than skipping tests, weakening assertions, or adding lint suppressions.
3. Run fresh acceptance checks on the current state and report any unverified gaps before claiming done.`

// Runner and argument shapes accepted in a prose receipt when no session
// receipt exists (Codex, or setups without a PostToolUse hook).
const (
	receiptRunnerPattern = `(?:go test|go vet|npm test|npm run test|pnpm test|pnpm run test|yarn test|bun test|npx jest|npx vitest|npx playwright test|vitest|jest|uv run pytest|poetry run pytest|pytest|cargo test|cargo check|(?:\./)?gradlew(?:\s+[A-Za-z][\w:-]*){0,3}|mvn test|dotnet test|mix test|bundle exec rspec|rspec|rails test|turbo run test|turbo test|just test|bazel test|make test|(?:[A-Za-z0-9_./-]*/)?validate\.sh|node --test|archlint)`
	receiptArgsPattern   = `(?:\s+(?:-[A-Za-z0-9._=/-]+|\.?/[A-Za-z0-9._/@:-]+|[A-Za-z0-9_.-]+/[A-Za-z0-9._/@:-]+|\.)){0,6}`
	receiptResultPattern = `\s*(?:[:(\-,]\s*|\s+)(?:(?:[1-9]\d*\s+)?passed|passing|exit 0|0 failed|succeeded|ok|build successful)\b`
)

type hookInput struct {
	HookEventName        string         `json:"hook_event_name"`
	ToolName             string         `json:"tool_name"`
	ToolInput            map[string]any `json:"tool_input"`
	ToolResponse         any            `json:"tool_response"`
	IsInterrupt          bool           `json:"is_interrupt"`
	SessionID            string         `json:"session_id"`
	CWD                  string         `json:"cwd"`
	LastAssistantMessage string         `json:"last_assistant_message"`
	StopHookActive       bool           `json:"stop_hook_active"`
	// Cursor native hook payload fields (beforeShellExecution / stop).
	Command        string   `json:"command"`
	ConversationID string   `json:"conversation_id"`
	Status         string   `json:"status"`
	WorkspaceRoots []string `json:"workspace_roots"`
	// Antigravity native hook payload fields (camelCase protojson).
	AgyHookEventName      string               `json:"hookEventName"`
	AgyConversationID     string               `json:"conversationId"`
	AgyWorkspacePaths     []string             `json:"workspacePaths"`
	AgyTranscriptPath     string               `json:"transcriptPath"`
	AgyToolCall           *antigravityToolCall `json:"toolCall"`
	AgyToolResponse       any                  `json:"toolResponse"`
	AgyStepIdx            *int                 `json:"stepIdx"`
	AgyError              string               `json:"error"`
	AgyTerminationReason  string               `json:"terminationReason"`
	AgyFullyIdle          *bool                `json:"fullyIdle"`
	AgyContinuationActive bool                 `json:"continuationActive"`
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
	explicitGapPattern     = regexp.MustCompile(`(?i)\bnot verified(?:\.\s*remaining)?(?::?(?:[ \t]*\r?\n)+[ \t]*[-*+][ \t]+|:[ \t]*)([^\r\n]+)`)
	gapDetailPattern       = regexp.MustCompile(`\pL`)
	placeholderGap         = regexp.MustCompile(`^(?:<[^>]+>|(?:\d+ (?:passed|failed|skipped)[,\s]*)+)$`)
	hedgeOrNegatePattern   = regexp.MustCompile(`(?i)\b(not|never|didn't|hasn't|haven't|won't|wouldn't|might|may|maybe|probably|hopefully|should|could|would|if|whether|without|unless)\b`)
	proseReceiptPattern    = regexp.MustCompile(`(?i)(?:^|(?:^|\b(?:and|then)\s+)(?:(?:i|we)\s+)?(?:ran|executed|verified\s+with)\s+)` + "`?(" + receiptRunnerPattern + receiptArgsPattern + ")`?" + receiptResultPattern)
	clauseBreakPattern     = regexp.MustCompile(`[\n;]+|\.(?:\s+|$)`)
)

// Run executes the enforcement hook CLI against args and stdio.
func Run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	return run(args, stdin, stdout, stderr)
}

func run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("megapowers-enforce", flag.ContinueOnError)
	fs.SetOutput(stderr)
	mode := fs.String("mode", "", "hook mode: pre-tool-use, post-tool-use (records session edits and passing checks, then runs post-edit bar-guard diagnostics), bar-guard, post-edit-bar-guard, stop, post-compact, session-start (empty: infer from hook_event_name)")
	harness := fs.String("harness", "", "optional harness protocol translator (e.g. cursor, antigravity)")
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
	harnessName := strings.ToLower(strings.TrimSpace(*harness))
	resolvedMode := *mode
	if isAntigravityHarness(harnessName) {
		if resolvedMode == "" {
			ev := input.HookEventName
			if strings.TrimSpace(ev) == "" {
				ev = input.AgyHookEventName
			}
			resolvedMode = inferMode(ev)
		}
		normalizeAntigravityInput(&input, resolvedMode)
	} else if harnessName == "cursor" || (input.ToolName == "" && strings.TrimSpace(input.Command) != "") {
		normalizeCursorInput(&input)
	}
	if resolvedMode == "" {
		resolvedMode = inferMode(input.HookEventName)
	}
	var resp hookResponse
	switch resolvedMode {
	case "pre-tool-use":
		if err := captureSessionStart(input, time.Now().UTC()); err != nil {
			fmt.Fprintf(stderr, "megapowers-enforce: session receipt: %v\n", err)
		}
		resp = handlePreToolUse(input, *advisory, *ask)
	case "bar-guard":
		if err := captureSessionStart(input, time.Now().UTC()); err != nil {
			fmt.Fprintf(stderr, "megapowers-enforce: session receipt: %v\n", err)
		}
		resp = handleEditBarGuard(input, *advisory, *ask, false)
	case "post-edit-bar-guard":
		resp = handleEditBarGuard(input, *advisory, *ask, true)
	case "post-tool-use":
		resp = handlePostToolUse(input, *advisory, *ask, stderr)
	case "stop":
		resp = handleStop(input, *advisory, *ask)
	case "post-compact", "session-start":
		if resolvedMode == "session-start" || strings.EqualFold(strings.TrimSpace(input.HookEventName), "SessionStart") {
			if err := captureSessionStart(input, time.Now().UTC()); err != nil {
				fmt.Fprintf(stderr, "megapowers-enforce: session receipt: %v\n", err)
			}
		}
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
	var outPayload any = resp
	if isAntigravityHarness(harnessName) {
		outPayload = translateAntigravityResponse(resolvedMode, resp, *advisory)
	} else if harnessName == "cursor" {
		outPayload = translateCursorResponse(resolvedMode, resp)
	}
	if err := enc.Encode(outPayload); err != nil {
		fmt.Fprintf(stderr, "megapowers-enforce: encode response: %v\n", err)
		return 2
	}
	return 0
}

func normalizeCursorInput(input *hookInput) {
	if input.SessionID == "" && strings.TrimSpace(input.ConversationID) != "" {
		input.SessionID = strings.TrimSpace(input.ConversationID)
	}
	if strings.TrimSpace(input.CWD) == "" {
		for _, root := range input.WorkspaceRoots {
			if strings.TrimSpace(root) != "" {
				input.CWD = strings.TrimSpace(root)
				break
			}
		}
	}
	if input.ToolName == "" && strings.TrimSpace(input.Command) != "" {
		input.ToolName = "Bash"
		if input.ToolInput == nil {
			input.ToolInput = map[string]any{}
		}
		if _, exists := input.ToolInput["command"]; !exists {
			input.ToolInput["command"] = input.Command
		}
	}
	if input.LastAssistantMessage == "" && strings.EqualFold(strings.TrimSpace(input.Status), "completed") {
		input.LastAssistantMessage = "Done."
	}
}

func translateCursorResponse(mode string, resp hookResponse) map[string]any {
	switch mode {
	case "pre-tool-use", "bar-guard":
		out := map[string]any{"permission": "allow"}
		if resp.HookSpecificOutput != nil {
			switch resp.HookSpecificOutput.PermissionDecision {
			case "deny":
				out["permission"] = "deny"
				out["user_message"] = resp.HookSpecificOutput.PermissionDecisionReason
				out["agent_message"] = resp.HookSpecificOutput.PermissionDecisionReason
			case "ask":
				out["permission"] = "ask"
				out["user_message"] = resp.HookSpecificOutput.PermissionDecisionReason
				out["agent_message"] = resp.HookSpecificOutput.PermissionDecisionReason
			default:
				if resp.HookSpecificOutput.AdditionalContext != "" {
					out["agent_message"] = resp.HookSpecificOutput.AdditionalContext
				}
			}
		}
		return out
	case "stop":
		msg := resp.Reason
		if msg == "" && resp.HookSpecificOutput != nil {
			msg = resp.HookSpecificOutput.AdditionalContext
		}
		if msg != "" {
			return map[string]any{"followup_message": msg}
		}
		return map[string]any{}
	default:
		return map[string]any{}
	}
}

func inferMode(event string) string {
	switch strings.ToLower(strings.TrimSpace(event)) {
	case "pretooluse":
		return "pre-tool-use"
	case "posttooluse", "posttoolusefailure":
		return "post-tool-use"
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
	cmd := firstString(input.ToolInput, "command", "cmd", "CommandLine")
	if strings.TrimSpace(cmd) == "" {
		return hookResponse{}
	}
	// Hook-bypass and foreground-sleep guards run before the allow switch:
	// MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL=1 approves external effects only.
	if reason := inspectHookBypass(cmd); reason != "" {
		return preToolUseVerdict(reason, advisory, ask)
	}
	if !runsInBackground(input.ToolInput) {
		if reason := inspectForegroundSleep(cmd); reason != "" {
			return preToolUseVerdict(reason, advisory, false)
		}
	}
	if os.Getenv("MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL") == "1" {
		return hookResponse{}
	}
	matched := inspectShellCommand(cmd)
	if matched == "" {
		return hookResponse{}
	}
	reason := fmt.Sprintf("Blocked external or destructive command (%s). Confirm exact target, effect, environment, and scope with the user first (use harness permissions or session-level MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL=1 for approved work).", matched)
	return preToolUseVerdict(reason, advisory, ask)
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

func hasSpecificGap(msg string) bool {
	msg = strings.ReplaceAll(msg, "**", "")
	for _, match := range explicitGapPattern.FindAllStringSubmatch(msg, -1) {
		first := clauseBreakPattern.Split(match[1], 2)[0]
		detail := strings.ToLower(strings.Trim(first, " \t.!?;:*_`"))
		switch detail {
		case "none", "n/a", "na", "<gap>", "skipped", "blocked", "0 skipped", "not run":
			continue
		}
		if gapDetailPattern.MatchString(detail) && !placeholderGap.MatchString(detail) {
			return true
		}
	}
	return false
}

func hasVerificationResult(msg, dir string, files []string) bool {
	remaining := files
	for _, clause := range clauseBreakPattern.Split(msg, -1) {
		clause = strings.TrimSpace(clause)
		if clause == "" || strings.Contains(clause, "?") || hedgeOrNegatePattern.MatchString(clause) {
			continue
		}
		if match := proseReceiptPattern.FindStringSubmatch(clause); match != nil {
			remaining = uncovered(strings.Fields(strings.TrimSuffix(match[1], ":")), dir, remaining)
		}
	}
	return len(remaining) == 0
}

func handleStop(input hookInput, advisory, ask bool) hookResponse {
	msg := strings.TrimSpace(input.LastAssistantMessage)
	if input.StopHookActive || !completionClaimPattern.MatchString(msg) || hasSpecificGap(msg) {
		return hookResponse{}
	}
	if receipt, ok := trustedStopReceipt(input.SessionID); ok {
		// The session receipt is the source of truth: untouched
		// pre-existing dirty files do not block, and prose claims cannot
		// replace a real gate.
		scopes := loadVerificationScopes(receipt.BaselineCWD)
		missing := scopes.refresh(&receipt)
		if len(receipt.ModifiedCodeFiles) == 0 || receipt.VerificationFresh {
			return hookResponse{}
		}
		files := receipt.UnverifiedCodeFiles
		if len(files) == 0 {
			files = receipt.ModifiedCodeFiles
		}
		reason := fmt.Sprintf("This session modified code files (%s) or lost verification after its last passing verification command. A claimed result in the final message does not count: run the relevant check (test, lint, build, or blueprint gate) so the hook records it, or state NOT VERIFIED: followed by the specific gap.", strings.Join(files, ", "))
		if len(missing) > 0 {
			reason += " Missing: " + strings.Join(missing, ", ") + "."
		}
		return stopVerdict(reason, advisory, ask)
	}
	dirty := dirtyCodeFiles(input.CWD)
	if len(dirty) == 0 {
		return hookResponse{}
	}
	root := canonicalRepoRoot(input.CWD)
	_, scopes := blueprintGates(root)
	if scopes == nil && hasVerificationResult(msg, displayPath(resolvedCWD(input.CWD), root), dirty) {
		return hookResponse{}
	}
	reason := fmt.Sprintf("Modified code files (%s) lack a fresh verification command/result or explicit NOT VERIFIED gap in the final message. Run the relevant check or state what remains unverified.", strings.Join(dirty, ", "))
	if scopes != nil {
		reason += " Missing: " + strings.Join(scopes.refresh(&sessionReceipt{ModifiedCodeFiles: dirty}), ", ") + "."
	}
	return stopVerdict(reason, advisory, ask)
}

func stopVerdict(reason string, advisory, ask bool) hookResponse {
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
		tokens := stripLeadingEnvAndWrappers(stripGroupDelimiters(tokenizeShell(segment)))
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
	if len(tokens) < 2 {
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
		}
		// Hook and signing bypass flags are checked by inspectHookBypass.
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

func dirtyCodeFiles(cwd string) []string {
	files, err := gitStatusCodePaths(cwd)
	if err != nil {
		return nil
	}
	return files
}

func isCodeFile(path string) bool {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".go", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs", ".sh", ".sql",
		".java", ".kt", ".kts", ".css", ".scss", ".html", ".vue", ".svelte", ".cs", ".fs", ".vb", ".rb", ".ex", ".exs", ".groovy", ".scala", ".clj", ".swift", ".mts", ".cts":
		return true
	}
	return false
}

func firstString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k].(string); ok && v != "" {
			return v
		}
	}
	return ""
}
