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
| `claude/hooks.json` | Claude Code | Ready-to-merge hook entries wiring `PreToolUse` (`Bash` and `Edit\|Write\|MultiEdit`), `Stop`, and `PostCompact` to `megapowers-enforce`. |
| `codex/hooks.json` | Codex CLI | Ready-to-merge `hooks.json` entries wiring `PreToolUse`, `Stop`, and `SessionStart` to `megapowers-enforce`. |
| `opencode/megapowers-enforce.mjs` | OpenCode V2 | Zero-dependency ESM plugin enforcing `tool.execute.before` (external/destructive shell + pre-write `bar-guard` edit/`multiedit` checks) and `experimental.session.compacting` (3-line factual anchor). |

Pass `--advisory` to `megapowers-enforce` if you want warning context instead
of blocking decisions. To allow external commands for an approved session, set
`MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL=1` in the hook/harness process environment
(never rely on agent-supplied command prefixes). For a deliberate `bar-guard`
exception, add `bar-guard:allow <reason>` on the same line. If you wire
`--mode bar-guard` on `PostToolUse` instead of `PreToolUse`, treat it as
post-edit diagnostic feedback (the file write has already occurred).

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

Register the ESM plugin path in your local OpenCode configuration (do not copy
it into `plugins/megapowers/`):

```json
{
  "plugin": [
    "/absolute/path/to/megapowers/extras/enforcement/opencode/megapowers-enforce.mjs"
  ]
}
```

## Verify locally

```bash
go test -v ./extras/enforcement/...
node --test extras/enforcement/opencode/megapowers-enforce.test.mjs
```

## Uninstall

Remove the hook entries from your local Claude/Codex/OpenCode config and delete
`$HOME/.local/bin/megapowers-enforce`. Removing the companion does not affect
the installed `megapowers` skills plugin.
