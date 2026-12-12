---
description: Run the 8-pillar Megapowers Factory Readiness audit and print an A-F scorecard with concrete fixes.
---

Run a Factory Readiness audit on the current repository:

```sh
cli="${MEGAPOWERS_BIN:-}"
if [ ! -x "$cli" ]; then cli="${HOME:-}/.config/megapowers/bin/megapowers"; fi
if [ ! -x "$cli" ]; then
  cli=$(command -v megapowers) || { echo "Megapowers binary missing; audit not run" >&2; exit 1; }
fi
"$cli" ready --repo .
```

If missing, ask for the absolute path to the installed CLI in `MEGAPOWERS_BIN`. No Go checkout or hook installation is required. Report project signals separately from optional integration. The legacy grade measures file and configuration presence, not test results. Suggest the smallest fixes for warnings or missing signals. Do not modify files unless asked.
