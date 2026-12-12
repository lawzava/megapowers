# Repository signals

Count passing project signals out of six. Strict checks require all six and
a valid blueprint if present. Local integration is optional.

| Signal | Evidence for a pass | Limit |
|---|---|---|
| Agent map | Nonempty `AGENTS.md` or `CLAUDE.md` up to 150 lines | Longer maps warn. Check accuracy separately. |
| Architecture and lint | Recognized configuration | Rules may not run. |
| Validation | Candidate script, build file or manifest | Confirm the actual command. |
| CI | Workflow and `.gitignore` | Having just one triggers a warning. Neither proves effective policy. |
| Tests | Recognized test filenames | Not coverage or passing results. |
| Git | Git worktree with committed HEAD | Missing HEAD warns. Cleanliness and isolation are separate checks. |
| Optional blueprint | Schema-valid `blueprint.json` | Not proof of enforcement. |
| Optional integration | Local binary and recognized configuration | Having just one triggers a warning. Verify execution separately. |

## Legacy structural grade

Each of the eight signals contributes 12.5 points for a pass, half for a
warning, zero for failure or absence, even for optional setup. Round the sum
to the nearest integer, halves up: A starts at 90, B at 80, C at 70, D at 60,
otherwise F.

## Example

All six project signals present. No optional setup. Legacy score: 75 (C).
The manifest exists but the test command is undocumented. Reproduce the CI
test run from a clean checkout and document that command.
