# Orchestration

megapowers adds decision rules around native harness features. It does not add a
second scheduler or agent runtime.

A lane is one independent piece of work that a single agent can own.

## Start with task shape

| Task shape | Route |
|---|---|
| One clear, bounded change | Work inline. Load the task skill that supplies the missing discipline. |
| One bounded output-only investigation | Consider one fresh-context agent when it saves lead context. Return `verdict`, `evidence`, `uncertainty`, and `next`, not the raw payload. |
| Unclear behavior, interface, risk, or acceptance check | Use `design-and-plan`. |
| Explicit request to stress-test a plan or decision before acting | Use `grill-me` (explicit invocation only). |
| Several disjoint deliverables | Consider native agents with explicit, non-overlapping ownership. |
| Four or more durable lanes, dependencies, or repeated follow-ups | Use native team or task coordination when the harness provides it. Otherwise use staged waves. |
| Ordinary handoff, takeover, or harness switch | Inspect current state inline and use `verify-and-finish`; earlier approvals do not transfer. |
| Explicit request to confirm completion, record learnings, and clean up the session | Use `close-off` (explicit invocation only). |
| An approved goal that must survive interruption | Use a native goal plus `autonomous-run` checkpoints. |
| Historical rationale or contested evidence | Use `evidence-research`; research does not authorize a change or publication. |
| Daily/weekly rollup, ops check-in, decision brief, or cross-channel sync | Use `work-sync`; briefs never authorize sending or mutating trackers. |
| Residual high-stakes uncertainty after executable checks | Use `independent-review`. |
| Deploy, message, migration, charge, destructive query, or external write | Use `safe-effects` before execution. |
| Audit repo readiness across 8 software-factory pillars (A to F) or draft a lean `AGENTS.md` | Use `repo-readiness`. |
| Behavior-preserving sweep to prune dead code, stale docs, or lint baseline debt | Use `entropy-garden`. |
| Specify HTTP/RPC/GraphQL wire formats, error codes, DB schemas, or expand-contract migrations | Use `api-and-data-contracts`. |
| Build or redesign UI screens/components with design tokens, accessibility, and viewport QA | Use `ui-and-visual-build`. |
| Threat model, auth/secret/supply-chain audit, and rollback checklist before release | Use `security-and-release`. |
| Structured business/product decision memo with one-way vs two-way door reversibility | Use `decision-and-strategy`. |
| Timeboxed meeting pre-reads, agendas, decision logs, owner actions, and recap drafts | Use `meeting-and-stakeholder-ops`. |
| Active outage or business escalation needing SEV triage, containment, updates, and postmortem | Use `incident-and-triage`. |

`orchestrating` starts with a short lane scan. Honor explicit delegation requests.
Otherwise, delegate only when coordination value exceeds its overhead, such as
independent searches that shorten elapsed time or keep bulky evidence out of
the lead's context. An available parallel lane does not require dispatch.
Keep a no-op, one bounded task, or a sequential dependency path inline. When
delegating, dispatch independent lanes before duplicating their work, and join
every returned identity. Repeat the scan after scope or context changes.

## Choose from one personal registry

For non-trivial delegation, `orchestrating` looks for the optional personal
registry at `~/.config/megapowers/agent-capabilities.md`, one editable file
shared across local harnesses. It stays outside repositories and the installed
plugin. Read it once per session when present. Simple tasks need no registry.

The file is Markdown so the lead can read it directly. Start from the
[template](../plugins/megapowers/skills/orchestrating/assets/agent-capabilities.md),
which defines the version 2 fields: `policy`, `profiles`, `lead_preferences`,
`bindings`, and `fallbacks`. `policy` is optional; without
`capability_floor`, no floor applies.

`intelligence`, `speed`, and `cost` are relative operator judgments, not
measured facts. Version 1 files that use `reasoning` and `optimize` remain
readable; treat `reasoning` as `intelligence`.

A binding can be ranked by capability only when `rankable: true`, its model
and effort are known, it is available to the active harness, it fits the
lane's role and write boundary, it meets the capability floor, and it has
native access. Keep ambient or otherwise unverified bindings unranked; use
them only through an explicit task-shape route. For independent review, apply the
user's independence rules; prefer a different vendor when available.
Among eligible bindings, prefer the fastest, then the cheapest. Escalate only
at a declared trigger.

An unavailable binding is reported, not silently replaced. A `fallbacks`
entry applies only when access, disclosure, and permissions for it already
exist. A failed task check calls for diagnosis, not a provider switch.

Missing, expired, malformed, or unreadable data falls back to native defaults.
This is model-readable guidance, not parser-enforced validation: if the lead
cannot establish that the required fields and expiry are usable, it ignores the
registry. Check `expires_at` with normal file tools before using it.

Choose an available reviewer under the user's global independence and reviewer
instructions. Cross-vendor review is preferred but optional unless required.
Native subagents and native review use their existing
interfaces and permissions. Inspect secrets and disclosure scope before
sending off-machine. The plugin supplies no review launcher.
An `independent-review` binding selects a reviewer. It does not permit sharing.
Require standing approval or an explicit grant covering the reviewer,
project and material.
Dispatch without asking again within that scope. Ask before sharing outside it
and honor denials. The registry cannot grant access or approve writes or
effects. Do not put
credentials, account identifiers, command lines, or private source paths in it.

## Delegate safely

Use direct agents for one to three independent lanes. For larger or durable
work, prefer native team or task state that records ownership, dependencies, and
completion. If the harness lacks it and the plan records each task's
prerequisites, start a task once its prerequisites have passed their oracle,
within the direct-agent limit. Without recorded prerequisites, dispatch staged
waves and synthesize before the next wave. Use milestone checkpoints or a
fresh-lead handoff before the lead context becomes a program log.

Before dispatch, confirm the child has the required tools, MCP access,
authentication, network, permissions, and write access. Reuse any personal
registry until its identity changes. Use fresh
or bounded child context for self-contained work. Use full history only when a
brief cannot carry the required context.

A useful task brief names:

- one outcome;
- exact file or module ownership;
- relevant interfaces and constraints;
- the acceptance check;
- what the worker must not change;
- the return condition and whether nested delegation is allowed.

The default return contains a verdict, evidence references, uncertainty, and
the next decision. An output-only task returns those fields as one JSON object.
Keep raw payloads outside the lead context. Require an artifact path only when
bulky evidence cannot fit this bounded return. Send delta-only follow-ups with
only new or changed facts.

Parallel ownership must be disjoint. Keep shared interfaces and dependent tasks
sequential. The lead remains the single writer for integration and Git, reads
the returned artifacts, resolves conflicts, and reruns the real check.

Give each writer a path fence and check the actual worker checkout with the
[fence checker](../plugins/megapowers/skills/orchestrating/references/fences.md).
A fence violation is an automatic kickback before review. Capture lead state
before dispatch and reconcile any lead drift before integration; drift alone
does not identify its author.

Continue lead work while agents run. Then prefer completion events or
asynchronous waits within tool deadlines and the required update cadence;
avoid repeated reads of unchanged status and keep a final readback. Batch
eligible agents before waiting. Spawning agents one at a time and waiting on
each is not parallel fan-out.

Same-provider agents provide parallelism and context separation. They do not
provide vendor independence. Use another available model for review when the
stakes warrant it, following the user's reviewer instructions.

Set the review scope and correction-round budget before dispatch. Track queued
and running review requests until completion or confirmed cancellation. Target
follow-up reviews at fixes and affected boundaries. Repeat a full review only
when new evidence or changes justify it. A budget limit leaves unresolved
findings open; an approval does not settle another pending review.
Require the [reviewer contract](../plugins/megapowers/skills/orchestrating/references/review-contract.md):
`verdict`, `scope.creep`, `scope.shrink`, and located, evidenced findings with
severity. The lead fails any blocker, major, creep or shrink regardless of the
stated verdict; nits never fail. Use a fresh agent for each correction round,
carrying the original brief and all later directives without resetting the cap.

## Keep durable runs small

Prefer the harness's native goal and wait mechanisms and follow their current
tool contracts for status changes, budgets, and continuation. `autonomous-run`
stays experimental. On 2026-10-24 the
[resume proof](../evals/studies/resume-proof/README.md) passed every
repetition on its three-criterion fixture: Claude Code (Opus 5.5) 2 of 2
fresh-session and 2 of 2 post-`/compact` runs, and Codex (gpt-6.1-sol) 2 of 2
fresh-session runs. Each resumed session ran `resume` and finished from run
state without committing. Codex has no headless compaction to test, and runs
longer than one small fixture remain unproven. Add
ignored `.megapowers/run/<id>/` files only when work must resume after context
or process loss under a currently approved autonomous goal:

- `charter.md` freezes the outcome, boundaries, approvals, and cap.
- `checkpoint.md` records workspace and artifact identity, current milestone,
  evidence, delegate ownership, remaining approved side effects, blocker, and
  next safe command.
- `journal.jsonl` records observed transitions and their evidence.
- `handoff.md` captures a concise cross-session resume brief when transferring work.

Update durable state at real transitions, not every turn. On resume, reconcile
repository, worktree, branch, HEAD, runtime, and external state before acting.
Report unresolved blockers and stop affected work on missing evidence or a
workspace mismatch. Use read-only inspection to resolve uncertainty. Compaction
does not revoke existing approvals. Verify scope and approvals after a crash,
handoff, or harness change; native goals do not transfer automatically across
harnesses. Portable checkpoint labels do not change native goal status. A
journal proves only what its check proved.

## Stop rules

Set a bounded check before expensive work: a passing test, decision criterion,
candidate count, time budget, or retry limit. Three failed fixes on one approach
require a new diagnosis, not more retries. Side effects outside the machine
still require exact approval even inside an autonomous goal.
