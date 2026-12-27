# Optional deterministic enforcement companions

These adapters live strictly outside `plugins/megapowers/` so the shipped
plugin stays 100% passive, code-free, and compliant with both the Anthropic
Plugin Directory and OpenAI Plugins Directory.

Skills guide judgment; these opt-in hooks add defense-in-depth guardrails
across long sessions and context compaction. Shell command matching is
best-effort; harness permissions and OS sandboxing remain the primary security
boundary.

## What is included

| Component | Target harness | Guardrails |
|---|---|---|
| `cmd/megapowers-enforce/` | Claude Code & Codex CLI | `PreToolUse` (`Bash`: best-effort check for external/destructive shell mutations including `sh -c`/`bash -c`/`timeout`/`nohup` wrappers; `Edit\|Write\|MultiEdit`: pre-write `bar-guard` check across `new_string`, `content`, `patchText`, and `MultiEdit` `edits[]` for skipped tests, suppressions, and empty error handlers), `Stop` (checks NUL-delimited `git status --porcelain=v1 -uall -z` for dirty or newly created code files and requires a concrete check command/result or explicit `NOT VERIFIED` gap, with `stop_hook_active` loop guard), `PostCompact` / `SessionStart` (injects a 3-line factual session boundary anchor). |
| `claude/hooks.json` | Claude Code | Ready-to-merge hook entries wiring `PreToolUse` (`Bash` and `Edit\|Write\|MultiEdit`, `--ask`), `PostToolUse` (`Edit\|Write\|MultiEdit\|NotebookEdit\|Bash`, `--mode post-tool-use --ask`, records session receipts), `Stop` (`--ask`), and `PostCompact` to `megapowers-enforce`. Every entry sets `timeout: 5`. |
| `codex/hooks.json` | Codex CLI | Ready-to-merge `hooks.json` entries wiring `PreToolUse` (default blocking), `Stop` (`--advisory`), and `SessionStart` to `megapowers-enforce`. Every entry sets `timeout: 5`. |
| `opencode/megapowers-enforce.mjs` | OpenCode V2 (and V1 `server` / `./v1` compat) | Zero-dependency ESM plugin (`id: "megapowers.enforce"`, `setup(ctx)`) classifying `tool.execute.before` payloads and caching verdicts, enforcing shell external/destructive guards and edit `bar-guard` via `permission.evaluate` (`mode: "ask"` default, `"block"`, or `"advisory"`), and appending the 3-line anchor in `session.compaction`. |
| `fixtures/enforce-parity.jsonl` | Go and OpenCode tests | Shared golden corpus: one declarative case per line (`id`, `kind` of `shell`/`edit`/`stop`, `input`, `options`, `expected`). `cmd/megapowers-enforce/parity_test.go` and `opencode/parity.test.mjs` both run every case, so the two runtimes must agree. |

### Session guards and receipts

- **Hook and signing bypass:** `--no-verify`, `--no-gpg-sign`, `git commit -n`
  (also bundled, as in `-anm`), `HUSKY=0`, `LEFTHOOK=0`, `HUSKY_SKIP_HOOKS=1`,
  and `git -c core.hooksPath=...` are blocked. Option values such as
  `git commit -m -n` and quoted text such as `echo "--no-verify"` are not.
- **Foreground sleep:** a command whose foreground `sleep` calls add up to more
  than 5 seconds, or with a duration the guard cannot read such as `$DELAY`, is
  refused with advice to the agent (also behind `timeout`, `bash -c`, or before
  `&&`). It never prompts you, even with `--ask` or `mode: "ask"`. Shorter
  sleeps, `sleep 60 &`, sleeps inside loop bodies, and tool calls the harness
  runs in the background are allowed. In OpenCode, a permission request with no
  recorded tool call skips this guard, because its loop and background context
  is unknown.
- Both guards run before `MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL=1`: that switch
  approves external effects only, never bypasses or foreground waits.
- **Session receipts:** `--mode post-tool-use` records files edited by the
  session and checks since each edit. Wire both `PostToolUse` and
  `PostToolUseFailure` for Claude Bash. Receipts cover only this repository,
  not scratch files outside it. Rerun a failed command. A plain root
  `go test ./...` can also clear local package test failures, including
  `-run` filters, but not race, tagged or vet failures. Local Go package
  checks do not clear sibling packages.
  Other recognized runners are broad heuristics unless you opt into
  [declared scopes](../blueprint/README.md#verification-scopes).
  Prefer standalone checks. A piped brace group can hide the exit status
  of an earlier command in the group. The receipt may withhold credit even
  with `set -eo pipefail`; rerun the check directly.
  When a trusted receipt exists, `Stop` uses it instead of the
  final message: prose such as `make test: passed` cannot replace a recorded
  gate. Report an actual gap as `NOT VERIFIED. Remaining: database tests`
  or `NOT VERIFIED: database tests`. This permits an honest status report
  without marking the edits verified. `0 skipped` is not a gap. Without
  a receipt (Codex), `Stop` falls back to `git status` plus a concrete prose
  receipt such as `pnpm test: passed`, `bun test: 12 passed`, or
  `./gradlew test: BUILD SUCCESSFUL`.

Pass `--ask` to `megapowers-enforce` to escalate `PreToolUse` matches, except
foreground sleeps, to interactive confirmation (`permissionDecision: "ask"`, supported by Claude Code) and emit advisory
`Stop` context without hard-blocking. Pass `--advisory` for warning context only across
all hook modes (for Codex CLI hooks, prefer `--advisory` or default blocking unless your
Codex build supports `permissionDecision: "ask"`). If both `--advisory` and `--ask` are
passed, `--advisory` takes precedence. `--mode post-edit-bar-guard` is always post-edit
diagnostic feedback (`PostToolUse` `additionalContext`) and never emits a pre-tool
`permissionDecision`. To allow external commands for an approved session, set
`MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL=1` in the hook/harness process environment
(never rely on agent-supplied command prefixes). For a deliberate `bar-guard`
exception, add `bar-guard:allow <reason>` on the same line.

## Build and install

### Claude Code and Codex CLI

Build the local Go binary (Go 1.25+, standard library only):

```bash
go build -o "$HOME/.local/bin/megapowers-enforce" ./extras/enforcement/cmd/megapowers-enforce
```

Ensure `$HOME/.local/bin` is on your `PATH`, then merge the `hooks` block from:

- **Claude Code:** `extras/enforcement/claude/hooks.json` into your local
  Claude settings file.
- **Codex CLI:** `extras/enforcement/codex/hooks.json` into your local Codex
  `hooks.json` (with the Codex hooks feature enabled).

### OpenCode V2

Register the local plugin package directory in your OpenCode V2 configuration
under `"plugins"` (do not copy it into `plugins/megapowers/`):

```json
{
  "plugins": [
    {
      "package": "/absolute/path/to/megapowers/extras/enforcement/opencode",
      "options": {
        "mode": "ask"
      }
    }
  ]
}
```

Or auto-discover it by placing a plugin wrapper package in
`~/.config/opencode/plugins/` that re-exports `megapowers-enforce.mjs`.
Legacy OpenCode V1 callers that invoke a callable default export can import
`extras/enforcement/opencode/v1.mjs` (exported as `"./v1"`).

Supported `options` keys (invalid values throw a `TypeError` during `setup`):

- `mode`: `"ask"` (default: escalates to interactive approval via `permission.evaluate`), `"block"` (`effect = "deny"`), or `"advisory"` (writes a session instruction warning without blocking). You can also set `MEGAPOWERS_ENFORCE_MODE`.
- `enabled`, `shell`, `barGuard`, `compaction`: booleans (all default `true`).
- `allowExternal`: boolean (defaults to `MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL === "1"`).

## Verify locally

```bash
go test -v ./extras/enforcement/...
node --test extras/enforcement/opencode/*.test.mjs
```

## Uninstall

Remove the hook entries from your local Claude/Codex/OpenCode config and delete
`$HOME/.local/bin/megapowers-enforce`. Removing the companion does not affect
the installed `megapowers` skills plugin.
