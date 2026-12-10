# megapowers-factory

Optional Claude Code companion plugin for [megapowers](../megapowers/README.md).
The core `megapowers` plugin remains 100% passive and code-free for directory compliance across Claude.ai, Cowork, Claude Code, Codex, and OpenCode.

`megapowers-factory` adds active Claude Code automation on top of `megapowers`:

- **Deterministic hooks** (`SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`, `PostCompact`) routed through a graceful wrapper that checks `~/.config/megapowers/bin/megapowers`, `PATH`, and `megapowers-enforce`, and never bricks sessions when the binary is not installed yet.
- **Slash commands:** `/ready`, `/factory`, `/verify`, `/sync`, and `/review`.
- **Independent verifier subagent:** read-only skeptical oracle runner (`agents/verifier.md`).

## Setup

Install the companion plugin from the marketplace in Claude Code:

```text
/plugin install megapowers-factory --marketplace lawzava/megapowers
```

Then build and install the unified binary in binary-only mode from a checkout so `megapowers-factory` remains the sole owner of Claude hooks (avoiding duplicate hook execution):

```bash
go build -o ~/.config/megapowers/bin/megapowers ./cmd/megapowers
~/.config/megapowers/bin/megapowers init --binary-only
```

Once tagged npm releases are published, `npx megapowers init --binary-only` provides the same bootstrap without a local Go toolchain.
