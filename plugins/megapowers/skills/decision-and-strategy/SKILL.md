---
name: decision-and-strategy
description: "Frame high-stakes business or technical choices with option matrices, reversibility, assumptions, and a clear recommendation. Not for code specs."
---

# Decision and Strategy

Turn ambiguous strategic or operational choices into a crisp, defensible
decision memo that an operator or leadership team can approve or reject in two
minutes. Works identically with or without a local code repository.

## Frame the decision before comparing options

1. **Decision statement:** name the exact choice, decision owner, deadline, and
   what happens if no decision is made (`status quo` / `do nothing`).
2. **Reversibility:** classify as a **two-way door** (cheap to reverse; bias
   to fast experiment) or **one-way door** (high reversal cost; require higher
   evidence and explicit sign-off).
3. **Evaluation criteria:** list 3 to 5 concrete criteria with weights or hard
   constraints (cost, time to value, risk, compliance, team bandwidth).

## Compare real alternatives honestly

Evaluate 2 to 4 genuinely distinct options (including doing nothing or
deferring) against the same criteria. Never pad with strawman options.

- Separate **verified facts** (dated primary sources or observed numbers) from
  **assumptions** and **open unknowns**.
- State the concrete **failure mode** and **reversal cost** of each option,
  especially the recommended one.
- Identify the **single assumption** that, if disproved, flips the
  recommendation, and the cheapest test to check it.

## Lead with the recommendation

Open with the recommended option in one sentence, followed by the compact
comparison table, key risks, and the exact decision or approval needed next
(see [decision memo template](references/decision-memo.md)). Keep drafts
read-only; never send or publish without explicit confirmation.
