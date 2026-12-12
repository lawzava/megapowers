---
name: decision-and-strategy
description: "Frame high-stakes business or technical choices with option matrices, reversibility, assumptions, and a clear recommendation. Not for code specs."
---

# Decision and Strategy

For a reversible choice, recommend the smallest useful experiment and
state what would change your mind. Use a memo when the decision warrants it.

## Frame the decision before comparing options

1. **Decision statement:** name the exact choice, owner and deadline if known, and
   what happens if no decision is made (`status quo` / `do nothing`).
2. **Reversibility:** classify as a **two-way door** (cheap to reverse; bias
   to fast experiment) or **one-way door** (high reversal cost; require higher
   evidence and explicit sign-off).
3. **Evaluation criteria:** use only decisive criteria with weights or hard
   constraints (cost, time to value, risk, compliance, team bandwidth).

## Compare real alternatives honestly

Compare real options against the same criteria, including deferral when
viable. Never pad with strawman options.

- Separate **verified facts** (dated primary sources or observed numbers) from
  **assumptions** and **open unknowns**.
- State the concrete **failure mode** and **reversal cost** of each option,
  especially the recommended one.
- Identify which assumptions could flip the recommendation and the cheapest
  test for each.

## Lead with the recommendation

Open with the recommendation, key risks and the decision needed next.
Use a comparison table when it clarifies tradeoffs
(see [decision memo template](references/decision-memo.md)). Keep drafts
read-only; never send or publish without explicit confirmation.
