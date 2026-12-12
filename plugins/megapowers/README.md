# megapowers plugin

Find the cause of a bug, verify the last edit and turn notes into decisions.
These passive skills use the tools and permissions Claude Code or Codex
already has. They don't force the agent to follow instructions.

For the `release` branch, Codex or removal, use the
[install guide](https://github.com/lawzava/megapowers/blob/main/docs/install.md).
Alternatively, Claude Code 2.1.275+ can install directly from the marketplace:

```text
/plugin install megapowers --marketplace lawzava/megapowers
```

Start a fresh session. [Try two tasks without a checkout](https://github.com/lawzava/megapowers#try-it-without-a-checkout).

## Contents

- [Find a skill by job](https://github.com/lawzava/megapowers#skills).
  `skills/catalog.json` marks each skill stable or experimental.
- `skills/index.json`: the OpenCode HTTP catalog for all shipped skills and their files.
- `plugin.json` (Agent Plugins 1.0), `.claude-plugin/plugin.json`, and
  `.codex-plugin/plugin.json`: plugin metadata for each harness.

## Communication style

The plugin does not apply a session-wide style. Invoke
`humanizing-prose` for writing tasks that need its editing guidance.
An optional Claude Code output style lives in repository-only
[extras](https://github.com/lawzava/megapowers/blob/main/extras/README.md#output-style)
for manual installation.

The plugin contains no executable code, hooks, or MCP configuration. It needs
no Go runtime. Optional helpers and setup skills stay in repository-only extras.

## Security

The plugin supplies workflow guidance, with no command guard or gates. Use
the harness permission system and OS sandbox for enforcement. The
independent-review skill supplies guidance only. The agent chooses another
available model under your reviewer instructions and checks secrets and
disclosure scope before sending material off-machine. Reviewer selection
alone doesn't authorize sharing files. Read the
[security policy](https://github.com/lawzava/megapowers/blob/main/SECURITY.md)
before enabling external review.

Repository-only helpers and setup skills are described in
[extras](https://github.com/lawzava/megapowers/blob/main/extras/README.md).
They do not ship with this plugin or its HTTP skill catalog.

## Attribution

The workflow descends from
[Superpowers](https://github.com/obra/superpowers) by Jesse Vincent, used under
the MIT License. See the
[full attribution](https://github.com/lawzava/megapowers/blob/main/ATTRIBUTION.md).
