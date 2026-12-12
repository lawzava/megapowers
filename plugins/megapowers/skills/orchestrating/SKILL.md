---
name: orchestrating
description: "Coordinate 2+ independent parallel lanes, fan-out workers, or output-only subagents with disjoint ownership. Not for one bounded task or serial steps."
---

# Orchestrating

Honor explicit delegation requests. Otherwise, delegate only when coordination
value exceeds its overhead. Keep a no-op, one bounded task, or sequential
dependency path inline. Scan dependencies, boundaries, ownership, and oracle
before dispatch. Without a capable worker, do the permitted work inline
and check it directly. Report any required independent review as outstanding.

Native agents are the default for matching lanes. Use one to three direct
children with fresh, bounded context. Dispatch independent lanes before waiting,
continue independent lead work, and join every identity through completion,
failure, or confirmed cancellation. Start a planned task once its prerequisites
have passed their oracle and ownership is disjoint from running lanes; do not
wait for a whole wave.

Before dispatch, read [native dispatch and lane lifecycle](references/native-dispatch.md).
Read-only tasks need no worktree. Simple tasks need no registry.
One bounded output-only lane may use one
fresh-context child returning `verdict`, `evidence`, `uncertainty`, and `next`.
Keep bulky payloads in artifacts. For verbose checks use the run-receipt
pattern in `verify-and-finish`.

Preflight tools, authentication, permissions, and write authority. Brief the
outcome, disjoint ownership, constraints, oracle, prohibited scope, return
condition, nested-delegation limit, and an advisory time budget; keep a hard
timeout where needed. When a lane passes that budget, tell it once to stop
and report; then follow the lane lifecycle. Shared guidance has one writer;
shared writes and Git stay lead-owned.

Give each writer a repo-relative fence and an out-of-scope line. Run the
[fence and lead-leak checks](references/fences.md) on the actual worker checkout
before integration. A fence violation is an automatic kickback before review.
Reconcile lead drift against the baseline without overwriting existing work.

Honor an operator-selected route. For non-trivial delegation,
read `~/.config/megapowers/agent-capabilities.md` once per session if present
([template](assets/agent-capabilities.md)). Reuse it until its identity changes.
Default to native routes when unspecified.
Ranking or naming a reviewer cannot authorize access,
disclosure, writes or effects.

Choose an available reviewer under the user's independence and reviewer
instructions; see `independent-review`.
Before review dispatch, set its scope and correction-round budget. A spent
budget leaves unresolved findings open; it never converts them into approval.
Use the [reviewer contract](references/review-contract.md). Start a fresh agent
per correction round with the original brief and every later directive,
following the correction-round guidance in `independent-review`.
Group related failures in one lane. Join all
identities before synthesis; a missing or silent result is a gap, never a pass.
Treat each report as a claim and check its evidence before using it: re-run
load-bearing claims yourself and sample the rest. Ordinary handoffs use inline
inspection plus `verify-and-finish`; only an approved goal surviving
interruption uses `autonomous-run`.
