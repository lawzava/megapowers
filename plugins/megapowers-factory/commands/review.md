---
description: Dispatch or run an independent skeptical review of the current diff ranked by concrete failure scenarios.
---

Load and follow `megapowers:independent-review`:

1. Identify the exact diff scope (`git diff` against base) and whether Tier 2 risk zones (security, auth, billing, concurrency, migrations, data integrity, or >100 non-test lines) are touched.
2. Check independence and permission to disclose the diff and criteria before dispatch. A `verifier` must meet the same requirements. Report a gap if no eligible reviewer is available.
3. Use the skill's structured verdict, scope and findings. Rank each finding `blocker`, `major`, or `nit` with a concrete failure scenario and evidence.
