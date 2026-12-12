---
name: verify-and-finish
description: "Run fresh acceptance checks before claiming completion, commit, PR, handoff, or visual QA; local runs never prove remote state. Not for isolated tests."
---

# Verify and Finish

Check whether the outcome already holds with the cheapest fresh oracle. Report
a verified no-op before broad checks only if no work, review, or manual gate
remains; an external no-op needs external readback.

Respect limits on running checks. If asked whether a previous run proves
a later edit, say it does not. Run each authorized acceptance oracle fresh
against the current artifact. Read the whole
result; claim only what it proves. An empty search proves absence only after
finding a known positive. Never weaken a test, baseline, threshold, or predicate
to obtain a pass. After any code change that touches tests, baselines,
thresholds, or predicates, run the [bar guard](references/bar-guard.md) and fix
or report each finding. Inspect the diff for missing criteria and scope changes.
Preserve exit status and output.
Use [run receipts](references/run-receipt.md) for checks that can outlive the
tool timeout or lose output. Block on completion, not a guessed wait.

Label inspection and inference, not as executed checks. Rerun relevant checks
after a rebase onto a changed base. Distinguish declared configuration from
runtime behavior. Exercise the claimed boundary, recording environment and
correlation identity, or mark it unverified. A local build cannot prove external
or user-visible outcomes. Recurrence claims need schedule, hook, or config readback.

Run affected user journeys through the user's surface; name agreed substitutes'
limits. For web or UI changes, follow [visual QA](references/visual-qa.md).
For recurring journeys, offer a repeatable
[verification driver](references/verification-driver.md). Map each requirement
to fresh evidence or a gap. Join every requested review before finishing;
follow user rules for `independent-review`.

Before handoff, commit, PR, merge, or release, run canonical checks and inspect
the diff and workspace. Remove generated excess; report scope creep. Keep
review packages and evidence under `$TMPDIR` unless asked otherwise. Report
review provenance. Confirm target branch and authority before commits,
publication, merges, or branch/worktree deletion. For cross-session resumption,
use the [handoff guide](references/handoff.md); for PRs, the
[PR body guide](references/pr-body.md).

State the result, the check and what that evidence does not cover.
Formal verification means an explicit request or required gate for a
pass/fail verdict against acceptance criteria, not a routine status update.
For formal verification only, lead with `VERIFIED: <claim>` when every
criterion has fresh oracle evidence or `NOT VERIFIED. Remaining: <gap>`
when any is missing. Cite the rule or result behind each gap.
