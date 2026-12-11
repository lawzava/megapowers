# opencode-megapowers

Standalone zero-dependency OpenCode V2 plugin for Megapowers.

## Install

From a local checkout prior to npm publication, register the package directory in `~/.config/opencode/opencode.json`:

```json
{
  "plugins": [
    {
      "package": "/path/to/megapowers/packages/opencode-megapowers",
      "options": { "mode": "ask" }
    }
  ]
}
```

Once `opencode-megapowers` is published to npm, register `"opencode-megapowers"` in `"plugin"` (or run `megapowers init --harness opencode`).

## Included capabilities

- **Shell & bypass guards:** blocks unapproved external/destructive shell mutations, hook/signing bypass flags (`--no-verify`, `--no-gpg-sign`, `HUSKY=0`), and foreground `sleep`.
- **Edit bar-guard:** inspects added code in edits and patches for skipped tests, lint suppressions, and empty error handlers.
- **Session receipts & advisory turn-end check:** tracks code files modified per session and emits an advisory instruction on `session.idle` when a completion claim lacks a fresh passing test run.
- **Runaway guard:** stops identical consecutive tool-call loops and repeated failure streaks while allowing subsequent recovery calls.
- **Compaction anchor:** re-injects the 3-line Megapowers boundary anchor on `session.compaction`.
- **Auto skill-catalog registration:** discovers local or configured Megapowers skill directories cleanly.
