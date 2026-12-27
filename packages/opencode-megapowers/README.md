# opencode-megapowers

Standalone zero-dependency OpenCode V2 plugin for Megapowers.

## Install

Use one trusted local checkout and Go 1.25+. Keep the checkout at the registered path. From its root, preview the binary install and OpenCode registration:

```sh
go run ./cmd/megapowers init --dry-run --harness opencode --opencode-package "$PWD/packages/opencode-megapowers" --mode ask
```

Remove `--dry-run` to apply. Modes: `ask`, `advisory`, `block`. Without a path, init keeps existing registrations and autoloads but skips new registration. It never adds an unpublished npm name. Existing options and disabled entries stay unchanged. `go run ./cmd/megapowers doctor` checks configuration, not whether OpenCode loaded the plugin. Restart OpenCode and check its plugin status.

If `~/.config/opencode/opencode.json` lists `opencode-megapowers` or a pinned npm name, doctor cannot verify its resolution. To switch to a local checkout, manually remove only the stale name first, then preview `init --opencode-package` as above.

Alternatively, add this entry manually to `~/.config/opencode/opencode.json`:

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

Preview removal from the checkout root with `go run ./cmd/megapowers init --undo --dry-run --harness opencode`. Remove `--dry-run` to apply. Only an unchanged entry matching `~/.config/megapowers/init-opencode.json` is removed. Remove manual entries or autoloads yourself. The binary, checkout and user data remain.

If registration fails after creating the receipt, fix the write error and retry the printed command. The same package path and mode reuse the receipt.

If undo keeps the receipt, compare it with `opencode.json`. To uninstall an edited entry, verify its package path and manually remove only that entry. Only if the registration is gone, move the orphan receipt aside as a backup before retrying setup.

## Included capabilities

- **Shell & bypass guards:** blocks unapproved external/destructive shell mutations, hook/signing bypass flags (`--no-verify`, `--no-gpg-sign`, `HUSKY=0`), and foreground `sleep` calls over 5 seconds in total. A long sleep is refused with advice to the agent, never a prompt.
- **Edit bar-guard:** inspects added code in edits and patches for skipped tests, lint suppressions, and empty error handlers.
- **Session receipts & advisory turn-end check:** tracks code files modified per session and emits an advisory instruction on `session.idle` when a completion claim lacks a fresh passing test run.
- **Runaway guard:** stops identical consecutive tool-call loops and repeated failure streaks while allowing subsequent recovery calls.
- **Compaction anchor:** re-injects the 3-line Megapowers boundary anchor on `session.compaction`.
- **Auto skill-catalog registration:** discovers local or configured Megapowers skill directories cleanly.
