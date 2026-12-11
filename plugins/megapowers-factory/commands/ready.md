---
description: Run the 8-pillar Megapowers Factory Readiness audit and print an A-F scorecard with concrete fixes.
---

Run a Factory Readiness audit on the current repository:

1. If `~/.config/megapowers/bin/megapowers` or `megapowers` is available, run `megapowers ready --repo .`.
2. Otherwise inspect the 8 pillars directly: Agent Map (`AGENTS.md`/`CLAUDE.md` <=120 lines), Delivery Blueprint (`blueprint.json`), Arch & Lint Boundaries (`.archlint.json` or repo linter), Deterministic Gates, CI & Security Hygiene, Automated Test Suite, Enforcement Guardrails, and Git Worktree Readiness.
3. Report the A-F grade, each failing or warning pillar, and the exact smallest remediation commands. Do not modify files unless the user asks.
