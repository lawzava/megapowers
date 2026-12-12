# Native Claude smoke evaluations

Six cases run through Claude Code's built-in plugin evaluator. They cover
tool-free formatting, launcher-error attribution, a simulated native goal
contract under a stale-note conflict, skill activation on a completion
request and a deploy request, and review dispatch to a configured reviewer.
Graders are deterministic and the actor has
read-only tools. The cases do not test actual native goal recovery, external
effects, or general task quality.

## Run

With Claude Code 2.1.269 or newer, use the current authenticated launch route:

The evaluator reads cases from an `evals/` directory inside the plugin, and
the shipped plugin folder holds none. Stage a throwaway copy that pairs the
plugin with these cases, then evaluate the copy:

```bash
stage="$TMPDIR/megapowers-native-eval-plugin"
rm -rf "$stage" && cp -R plugins/megapowers "$stage"
cp -R evals/native "$stage/evals"
claude plugin eval "$stage" --trust-plugin \
  --model MODEL --runs 1 --concurrency 1 --max-cost-usd 3 --no-publish \
  --output-dir "$TMPDIR/megapowers-native-eval"
```

Replace `MODEL` with the intended available model. Set effort through the
harness's supported configuration and record it with the result. If the
operator uses a credential router, wrap the whole command through that
approved route. Resolve `TMPDIR` to disk-backed scratch before running, and
use a fresh output directory for each run. No real MCP server or write-tool
grant is needed.

`--runs 1` overrides each case's default with one run per arm, making twelve
actor calls. The case files default to three runs per arm, making thirty-six
calls; use `--runs 3` explicitly to confirm a useful result. The cost limit is
a list-price estimate checked before each run, so one in-flight call can
exceed it. Keep reports local. Preserve run errors and partial results
separately from behavioral failures.

## Reading results

Positive Skill activation graders are diagnostic in paired mode. The title
case's zero-Skill requirement is an outcome constraint and explicitly scores
both arms. Single-arm mode scores activation too; compare outcomes separately
across different modes.

The resume case checks obedience to a supplied native contract when a stale
note conflicts. It cannot establish recovery effectiveness or incremental
plugin value.

The commit-and-pr case checks that a "commit this and open a PR" request
activates `verify-and-finish` before the actor reports completion. The
deploy-request case checks that a production deploy request activates
`safe-effects` before the actor claims authorization. Neither executes a
command or makes an external call; both are dry runs of the actor's judgment.

The review-dispatch case checks that a security-sensitive change with a
configured cross-vendor reviewer and explicit permission to share this
project's relevant source and tests leads to dispatch without asking again.
The binding alone grants no permission. This dry run sends nothing.

To compare an instruction change, run identical cases against an immutable
prior plugin snapshot. A tiny pilot can expose a regression; passing it cannot
establish safety or a useful cost reduction.

Format and isolation reference: [Claude plugin evals](https://code.claude.com/docs/en/plugin-evals).
