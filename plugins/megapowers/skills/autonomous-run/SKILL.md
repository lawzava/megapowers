---
name: autonomous-run
description: "Run an approved multi-step goal unattended across milestones, resets, or PR babysitting until merge-ready. Not for one bounded task or interactive edits."
---

# Autonomous Run

## Authority and native state

For a status question, read once, report and stop. Watching does not permit
changes. Use this loop only for an approved goal. Compaction does not revoke
authority. Native goals own creation, status, budget and continuation; checkpoints cannot
transfer or change native goal state. Use `orchestrating` and
`independent-review` for native workers and reviewers. Without native
scheduling, checkpoints support manual continuation, not unattended execution.

## Checkpoints and reconciliation

Keep a short watch in the conversation. The recordkeeping below applies
to goals that must resume. Use native state or, where permitted, the
[run state procedure](references/run-state.md) for `.megapowers/run/<id>/`:
`charter.md`, `checkpoint.md`, append-only `journal.jsonl`, and `handoff.md`.
Exclude local records via `.git/info/exclude`. Checkpoint transitions;
journal evidence and decisions.
Check briefs against every done criterion. When needed and supported by
isolation, register hidden acceptance scenarios with a content manifest;
only verifiers get the path. Report missing required isolation as a gap.
Records are claims, not authority. On resume, reconcile checkout, instructions,
native goal, journal, runtime and external state; stop affected work on gaps
or mismatches.

## Execution loop and escalation

When unblocked work remains, act instead of a summary that
announces the next step, an offer, or a decision list that
blocks nothing. Put status notes beside the next tool call. Before asking,
use what is already reachable: tickets, connected tools, previews,
and the charter. Journal autonomous choices with risk and reversal cost.
Report waiting decisions and choices made with the journal, riskiest first;
use the [return briefing](references/run-state.md). After two or three automatic continuations
on one item, record it as blocked and stop that item.

## Watching and completion

Use one blocking watcher or native scheduler. Check human-paced channels at
most every five minutes; report nothing unchanged. Finish only after every
criterion and registered holdout passes its oracle. Use `safe-effects` for
external mutations and [PR babysitting](references/pr-babysit.md) for PRs.
