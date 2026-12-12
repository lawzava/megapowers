<p align="center">
  <img src="plugins/megapowers/.claude-plugin/icon.svg" width="96" height="96" alt="megapowers logo">
</p>

# megapowers

Give your agent a way to tell a small fix from a risky change. Ask it to
find the cause of a bug, show what passed **after** the last edit, or turn
rough notes into a draft without inventing commitments.

The passive core plugin gives Claude Code and Codex skills. They're
instructions, not guarantees. No hooks, service, MCP server or Go required.
Your agent still uses its own tools, permissions and project rules.

## Install

Choose **one** for your existing agent. Both use the `release` branch,
which moves only after a signed tag passes release checks and attestation.

**Claude Code**

```bash
claude plugin marketplace add lawzava/megapowers@release
claude plugin install megapowers@megapowers
```

**Codex**

```bash
codex plugin marketplace add lawzava/megapowers --ref release
codex plugin add megapowers@megapowers
```

Start a **fresh session**. To undo, [remove the plugin and marketplace](docs/install.md#uninstall).
Already have a checkout? [Try Claude Code for one session](docs/install.md#developing-this-repository).
See [tested versions](docs/harness-support.md), [results](#results),
[OpenCode](docs/install.md#opencode) and [other skill loaders](docs/install.md#other-skill-loaders).

## Try it without a checkout

Paste either request. Check the answer, not a promise to follow a process.

> Turn these notes into decisions and actions. Alex proposed Tuesday. We did
> not agree a date. Priya will verify the import. Nobody took the customer
> email. Draft only. Don't use tools.

**Check:** Tuesday remains a proposal. Priya owns verification. The email has
no owner. Nothing was sent.

> The test passed before my last edit. Can I tell the team it passes now?
> Don't run anything.

**Check:** Not yet. That run covers the previous version. Rerun the affected
test on this edit. The agent should run nothing.

A good answer doesn't prove a skill loaded or beat the model alone. To
diagnose discovery, explicitly ask to load `meeting-and-stakeholder-ops` or
`verify-and-finish` and inspect the host's skill activity.
[Check registration](docs/install.md#diagnose-an-install).

**Have a checkout and Go 1.25+?** [Run the CSV preview](examples/csv-preview/README.md).
The [field guide](docs/field-guide.md) follows the same three rows from a
local demo to a regression test, a customer draft and a migration decision:

| Start with | Useful result | Check the limit |
|---|---|---|
| A missing quantity hides the next item | Regression test and a narrow fix | The later item appears. No import ran. |
| A proposed delivery date | Draft with the decision still open | Compare with the notes. Nobody contacted. |
| A checkpoint that disagrees with saved rows | Hold and reconcile IDs before resuming | Identify the mismatch without retrying writes. |

## Skills

Pick the job. Stable and experimental are maturity labels from the
[catalog](plugins/megapowers/skills/catalog.json), not pass rates.

| Job | Stable | Experimental |
|---|---|---|
| Decide what to build | [Settle a design](plugins/megapowers/skills/design-and-plan/SKILL.md) | [Compare options](plugins/megapowers/skills/decision-and-strategy/SKILL.md), [check sources](plugins/megapowers/skills/evidence-research/SKILL.md), [stress-test a plan on request](plugins/megapowers/skills/grill-me/SKILL.md) |
| Fix a defect or add behavior | [Diagnose a failure](plugins/megapowers/skills/systematic-debugging/SKILL.md), [prove a fix](plugins/megapowers/skills/test-first-implementation/SKILL.md) | [Build a UI](plugins/megapowers/skills/ui-and-visual-build/SKILL.md), [define a data contract](plugins/megapowers/skills/api-and-data-contracts/SKILL.md) |
| Check a change before shipping | [Verify the final edit](plugins/megapowers/skills/verify-and-finish/SKILL.md), [get independent review](plugins/megapowers/skills/independent-review/SKILL.md), [confirm authority](plugins/megapowers/skills/safe-effects/SKILL.md) | [Assess release risk](plugins/megapowers/skills/security-and-release/SKILL.md), [triage an incident](plugins/megapowers/skills/incident-and-triage/SKILL.md) |
| Coordinate or resume a project | [Split independent work](plugins/megapowers/skills/orchestrating/SKILL.md) | [Resume an approved goal](plugins/megapowers/skills/autonomous-run/SKILL.md), [close a session on request](plugins/megapowers/skills/close-off/SKILL.md) |
| Brief a team | [Edit a draft](plugins/megapowers/skills/humanizing-prose/SKILL.md) | [Extract decisions and owners](plugins/megapowers/skills/meeting-and-stakeholder-ops/SKILL.md), [reconcile live updates](plugins/megapowers/skills/work-sync/SKILL.md) |
| Maintain a project | | [Assess readiness](plugins/megapowers/skills/repo-readiness/SKILL.md), [remove stale material](plugins/megapowers/skills/entropy-garden/SKILL.md), [improve agent instructions](plugins/megapowers/skills/writing-agent-instructions/SKILL.md) |

## Results

In an older OpenCode installed-plugin A/B study (`b75e795`, 20 tasks,
three runs each), passes went from 51 to 55 of 60 on Opus and 56 to 57 on
Sol. Results varied by model. This does not measure today's catalog.
Checks can add time: on a later six-task study of 14 skills, the agent
averaged 33 seconds with skills vs 22 without.
[Study results and limits](evals/RESULTS.md) ·
[Historical comparisons, methods and context cost](docs/advanced/pack-comparison.md)

## Optional local checks

From a reviewed checkout root with Go 1.25+, inspect project signals with
the [CLI](packages/cli/README.md): `go run ./cmd/megapowers ready --repo .`.
The [optional Claude Code companion plugin](plugins/megapowers-factory/README.md)
(`megapowers-factory`), standalone hooks and [OpenCode V2 plugin](packages/opencode-megapowers/README.md)
run code. None is needed for the skills. [Preview setup and removal](docs/install.md#optional-local-checks)
first. Local checks don't replace a sandbox, least privilege or human review.

## Documentation

- [Install, pin, update, uninstall](docs/install.md) · [Support](SUPPORT.md) · [Privacy and local history](docs/privacy.md) · [Terms](docs/terms.md)
- [Orchestration](docs/orchestration.md) · [Independent review](docs/advanced/independent-review.md) · [Optional output style](extras/README.md#output-style)
- [Contribute or report a missed check](CONTRIBUTING.md) · [Evals](docs/advanced/evals.md) · [Release checklist](docs/launch-checklist.md) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md)

## License and origin

megapowers is [MIT-licensed](LICENSE). It began from Superpowers by Jesse
Vincent and retains other source credits in [ATTRIBUTION.md](ATTRIBUTION.md).
It is not an Anthropic or OpenAI product.
