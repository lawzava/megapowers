# Privacy policy

Effective date: 2026-11-16

This policy covers the passive megapowers plugin and its skills. The local
records section also describes optional components distributed separately.

## What megapowers is

The core plugin is a set of instruction text files (skills). It ships no
executable code, hooks, MCP server, telemetry, or network client.

## Data collected

The publisher, lawzava, collects no personal data through the plugin. The
publisher receives none, stores none, and shares none through the core.
This does not mean your agent, host or local tools retain nothing.

## Where your data goes

The agent product that loads the skills, for example Claude Code, ChatGPT,
or Codex, processes your content. That provider's own terms and privacy
policy apply. The skills run inside the permissions you grant that product.

Some skills guide the agent to ask another model for an independent review,
or to act outside your machine. These actions use only tools you already
configured and authorized. Choosing a reviewer doesn't authorize disclosure.
Before the agent sends material off-machine, the
skill text tells it to check for secrets and disclosure scope. Before an
outward effect, the skill text tells it to confirm authority for the exact
target. This is guidance to the agent, not enforcement.

If you open a GitHub issue or discussion, GitHub processes that data under
GitHub's own policies.

## Local records

Installing the skills doesn't create these records. Using a skill or an
optional executable can. Keep them private and outside version control.

- `autonomous-run` can keep a charter, journal, evidence and handoff in
  `.megapowers/run/<id>/` or in chat. See [run state](../plugins/megapowers/skills/autonomous-run/references/run-state.md).
- `close-off` can retain a lesson in the project-designated surface or
  native memory. With permission, the [correction inbox](../plugins/megapowers/skills/close-off/references/correction-inbox.md)
  uses a configured path, ignored `.local/ai-corrections.jsonl`,
  `$XDG_STATE_HOME/megapowers/corrections.jsonl` or
  `~/.local/state/megapowers/corrections.jsonl`. Decline retention to skip it.
  The guidance limits the private inbox to 30 redacted candidate lessons.
  Entries expire after 30 days and are pruned on append, not by a timer.
  They aren't automatically loaded as instructions. To inspect or delete
  one, open the active file privately and identify its repository and
  mistake class. Remove only the intended JSON line. These are instructions,
  not enforced storage limits.
- The companion and standalone CLI hooks can process tool inputs, outputs
  and Git state. [Session receipts](../internal/enforce/session_receipt.go)
  under the host's temporary directory (`megapowers-enforce-<uid>/`) can
  include session IDs, workspace and file paths, fingerprints, verification
  commands and timestamps. Don't put secrets in commands.
- The OpenCode V2 integration tracks session edits in memory. Managed
  setup records the package path and mode in `~/.config/megapowers/init-opencode.json`
  for removal. It isn't a verification record.

## Your controls

You choose whether to install the plugin and which permissions and tools
your agent product has. You can uninstall the plugin at any time; see
[docs/install.md](./install.md). Removal doesn't purge local history.
After sessions end, review the locations above and remove only records you
own and no longer need, subject to project retention rules. Use managed undo
before removing its ownership receipt. Manage provider history separately.

## Contact

Ask questions in
[GitHub issues](https://github.com/lawzava/megapowers/issues). Report
security problems as described in [SECURITY.md](../SECURITY.md).

## Changes

Changes to this policy are made through the repository history.
