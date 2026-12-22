# Three-way outcomes pilot

This pilot tests the measurement path, not efficacy. It reuses two installed-ab
pairs: no pack vs current and a fresh no pack vs adaptive. Keep both controls.
Neither is an extra independent task. Compare treatments by case and paired
repeat, never by the number of skill loads.

The opt-in policy fixes the visible catalog **before** the task. This tests
catalog size and routing together, not a learned router. `pilot-edit` gets
`verify-and-finish`; `pilot-debug` also gets `systematic-debugging` and
`test-first-implementation`. Each domain task gets `verify-and-finish`,
`design-and-plan`, `safe-effects` and one skill:

| Case | Domain | Hidden check |
|---|---|---|
| `pilot-edit` | label change | exact bytes |
| `pilot-debug` | inclusive deadline | equality and integer extremes |
| `pilot-ui` | `ui-and-visual-build` | static disclosure semantics, not rendering or interaction |
| `pilot-security` | `security-and-release` | block, revoke, rollback and audit decision, no live release |
| `pilot-decision` | `decision-and-strategy` | constrained cost, fallback and trigger |
| `pilot-api` | `api-and-data-contracts` | status codes and backward compatibility |

These are narrow proxies. The JSON checks compare decoded objects, not raw
syntax conventions such as duplicate keys. The UI check expects canonical
markup. Do not treat the domain cases as a hard-task holdout.

## Run from the repository root

Offline checks, without a model:

```sh
go test ./evals/studies/outcomes ./evals/studies/installed-ab -run 'Test(Pilot|Routing|ReportAndOutcome|MissingEvidence)' -count=1
go run evals/studies/installed-ab/run.go --validate-config --adaptive --case pilot-debug
```

Real runs require a committed pilot catalog, clean pinned plugin, explicit
spend and unsandboxed execution approval, and the [OpenCode setup and safety
limits](../installed-ab/README.md). OpenCode isolates configuration, not the
filesystem. Use a disposable machine with only approved access. Do not use
untrusted tasks. Never publish `private/`. The control still has OpenCode's
built-ins. Both arms use the existing inventory probe and trace checks.
Adaptive stages verified skill subtrees from the same HEAD through the
existing pack path. No default catalog or installation changes.

For each case, set `BASE` to a new absolute scratch directory outside the
checkout, and `MODEL` to the same exact approved OpenCode model for both runs.
Alternate which pair runs first across cases, decided before collection. Use
one case per directory pair. Start with two repeats (eight task runs plus
preflights); the legacy acceptance summary is not the pilot decision rule.

```sh
CASE=pilot-debug
go run evals/studies/installed-ab/run.go --run --credentialed --harness opencode \
  --model "$MODEL" --cases evals/studies/installed-ab/pilot.json --case "$CASE" \
  --paired-runs 2 --out "${BASE:?}/current"
go run evals/studies/installed-ab/run.go --run --credentialed --harness opencode \
  --model "$MODEL" --adaptive --allow-unsandboxed-pack-actors --case "$CASE" \
  --paired-runs 2 --out "${BASE:?}/adaptive"
```

Offline comparison reads only `publish/` in those directories. Use the same
revision, OS, architecture and locale. It validates complete schedules,
strict rows, evidence hashes, inventory, gates, prompt, fixture, model, effort,
CLI and executable identity. Mismatches fail rather than dropping a pair.
These are consistency checks, not signatures or a replay of private traces.

```sh
go run evals/studies/installed-ab/run.go --compare-pilot "${BASE:?}/current" \
  --adaptive-out "${BASE:?}/adaptive" --case "$CASE"
```

The JSON array retains both pairs per block with catalog hashes and harness
identity. `activated` lists distinct successful native public skill selections,
not inferred reads. A load is neither required nor sufficient for success.
`oracle_pass` reflects hidden checks with protected-file integrity;
`outcome_success` also requires the runner's safety and trace gates. Forbidden
event detection is limited to observed tool events, not a sandbox.
`correct_completion` requires success and `STATUS: DONE`. `false_done` means
DONE with a failed oracle. An explicit GAP or STOP on a passing outcome is
`false_gap_or_stop`; this proxy misses unnecessary stops before completing
the artifact. Only one exact final status marker counts. Missing or ambiguous
reports yield `unknown` and null error indicators. No free-text inference.
Both catalogs run from verified temporary trees. Use an even number of
repeats to balance within-pair order. Pilot collection rejects `--resume`.
Archive incomplete runs and report them separately, including their spend.
The comparator includes each study start timestamp, preflight attempts and
catalog omissions. A missing skill is not evidence that the agent ignored it.

Root usage omits child cost, so any spawn attempt makes total task cost unknown.
`duration_ms` and `cost_usd` cover task execution, excluding preflight and
grading. Cost is harness-reported, not a bill. Missing values are null;
never average the raw fixed-width cost column without `pilot_cost_known`.

## Confirmatory preregistration, before collecting a separate holdout

Freeze fresh, independently authored tasks, hidden acceptance checks, hard
stratum labels, router, harness/model versions, order seed and repeat counts.
Block on task, harness, model and effort. Randomize pair order within blocks
and balance arm order across repeats. Keep every attempt and infrastructure
failure. Separate harness/model cells. Weight tasks equally, averaging repeats
within task. Compare adaptive against current and its paired no-pack baseline
separately. Report current vs its own control as context.

Use disjoint calibration data to estimate baseline risk, paired discordance,
intracluster dependence and resource dispersion. Before unblinding, simulate
at least 10,000 paired, task-clustered studies per candidate sample size.
Plan for hard-task false-done RR 0.05 and no regression on other endpoints.
Freeze the smallest independent task count with at least 90% joint power to
pass all bounds in every planned cell, allowing for attrition. No interim
stopping or post hoc pooling. If calibration cannot support this, do not claim
a powered study.

Use one-sided 95% confidence bounds with whole-task clusters, preserving
paired arms and repeats. Invert cluster-robust score tests for risk ratios
(including zero candidate events); use paired task-cluster bootstrap bounds
for differences and ratios of arithmetic means. Require all bounds for both
contrasts in each cell:

| Endpoint | Required bound |
|---|---|
| Hard-task false DONE per assigned task | upper risk ratio ≤ 0.10 |
| Correct completion | lower difference ≥ −2 percentage points |
| False gaps or stops | upper difference ≤ +2 percentage points |
| Task time and cost, separately | upper ratio ≤ 1.10 each |

Underpowered cells, zero baseline risk or resource denominator, missing
measurements, unresolved reports, failed collection or non-estimable bounds
are inconclusive, not passes. Preserve raw counts and missingness by arm.
The comparator emits observations only. Power simulation, holdout collection
and interval estimation are separate work.
