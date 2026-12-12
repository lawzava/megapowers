# megapowers-factory

Optional Claude Code companion plugin for [megapowers](../megapowers/README.md).
For skills alone, install only the passive core. The companion runs code
and requires Claude Code, a shell and a separate binary for checks.

`megapowers-factory` adds active Claude Code automation on top of `megapowers`:

- **Hooks** (`SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`, `PostCompact`).
  Matched shell and edit actions can prompt for confirmation. Stop is
  advisory. The [wrapper](bin/megapowers-hook.sh) tries `MEGAPOWERS_BIN`,
  `~/.config/megapowers/bin/megapowers`, then `megapowers` and
  `megapowers-enforce` on PATH. With no executable, it warns at session
  start and skips the checks.
- **Slash commands:** `/ready`, `/factory`, `/verify`, `/sync`, and `/review`.
- **Verifier:** [instructed to work read-only](agents/verifier.md), with
  Bash access. This isn't OS isolation or permission to disclose material.

## Setup

Check for duplicate standalone Claude hooks first. From the repository
root, preview the binary copy without registering standalone hooks:

```bash
go run ./cmd/megapowers init --binary-only --dry-run
```

Follow [install and verify](../../docs/install.md#choose-one-claude-code-hook-owner).
`/ready` inspects project signals. It doesn't run tests. To stop the hooks,
disable or [uninstall the companion](../../docs/install.md#remove-local-checks)
and restart. Binary-only setup has no standalone hook entries to undo.
[Session receipts](../../docs/privacy.md#local-records) can remain.
