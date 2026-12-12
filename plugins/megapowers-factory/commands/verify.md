---
description: Run fresh acceptance checks and bar-guard verification on the current diff before claiming completion.
---

Load and follow `megapowers:verify-and-finish`:

1. Inspect `git status` and `git diff` to see every modified file.
2. Run the repository's canonical validation and test gates fresh against the current working tree (no cached or stale claims).
3. Check that no tests, assertions, lint rules, or thresholds were weakened. For UI, inspect the rendering and drive changed interactions. For releases, capture supported layouts and reachable states.
4. Report exact commands, exit codes, and results; open with `VERIFIED:` only when all required gates pass, otherwise `NOT VERIFIED. Remaining: <gap>`.
