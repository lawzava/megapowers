---
description: Dispatch or run an independent skeptical review of the current diff ranked by concrete failure scenarios.
---

Load and follow `megapowers:independent-review`:

1. Identify the exact diff scope (`git diff` against base) and whether Tier 2 risk zones (security, auth, billing, concurrency, migrations, data integrity, or >100 non-test lines) are touched.
2. Delegate to the `verifier` subagent or an independent cross-vendor reviewer with the exact diff and acceptance criteria.
3. Rank every finding as `blocking`, `major`, or `minor` with a concrete failure scenario; drop speculative comments without a failure scenario.
