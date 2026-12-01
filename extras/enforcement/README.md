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
| `opencode/megapowers-enforce.mjs` | OpenCode V2 (and V1 `server` / `./v1` compat) | Zero-dependency ESM plugin (`id: "megapowers.enforce"`, `setup(ctx)`) classifying `tool.execute.before` payloads and caching verdicts, enforcing shell external/destructive guards and edit `bar-guard` via `permission.evaluate` (`mode: "ask"` default, `"block"`, or `"advisory"`), and appending the 3-line anchor in `session.compaction`. |

Pass `--ask` to `megapowers-enforce` to escalate `PreToolUse` matches to interactive
confirmation (`permissionDecision: "ask"`, supported by Claude Code) and emit advisory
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
node --test extras/enforcement/opencode/megapowers-enforce.test.mjs
```

## Uninstall

Remove the hook entries from your local Claude/Codex/OpenCode config and delete
`$HOME/.local/bin/megapowers-enforce`. Removing the companion does not affect
the installed `megapowers` skills plugin.
