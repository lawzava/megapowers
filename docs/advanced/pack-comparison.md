# Historical measurements, not a ranking

These are snapshots, not estimates of current performance. For installation
and evidence claims, see each project's own documentation as reviewed on
2026-12-12: [Superpowers](https://github.com/obra/superpowers/tree/522986dab)
([release notes](https://github.com/obra/superpowers/releases)),
[Matt Pocock's skills](https://github.com/mattpocock/skills/tree/26fa27ad6)
and [gstack](https://github.com/garrytan/gstack/tree/8e8674724).
[gstack-evals](https://github.com/garrytan/gstack-evals/tree/a274dd417)
describes paired experiments against the same model without gstack. Its
scores aren't comparable to this study. Reading these sources did not test
compatibility. See [credits](../../ATTRIBUTION.md).

## Skill packs compared in OpenCode (2026-11-08)

On the [full 20 tasks](https://github.com/lawzava/megapowers/blob/b7e3989fd7e57c55db5ff72c63df27c4f4dcb186/README.md?plain=1#L407-L408),
megapowers (`b75e795`) went from 51 to 55 passes of
60 on Opus and 56 to 57 of 60 on Sol. The table below **selects only the
eight tasks where some earlier run failed**. It mixes fresh runs with older
results regraded later. Neither the selection nor three repetitions per task
supports a ranking.

Each condition used three runs per task in isolated OpenCode sessions,
with and without the pack, with blind cross-vendor judging
(`claude-agent/opus` vs `openai/gpt-6.1-sol-fast#high`).

| Pack | Opus without -> with (of 24) | Sol without -> with (of 24) | Time with vs without (Opus / Sol) |
|---|---:|---:|---:|
| megapowers (`b75e795`) | 18 -> 22 | 23 -> 24 | -5% / +6% |
| mattpocock/skills (`4ae2317`) | 17 -> 22 | 24 -> 23 | +6% / +19% |
| superpowers (`22f0b46`) | 19 -> 21 | 23 -> 21 | +14% / +24% |
| pstack (`6b03002`) | 18 -> 19 | 24 -> 22 | -2% / +2% |
| addyosmani/agent-skills (`301b02b`) | 20 -> 18 | 24 -> 24 | +5% / +25% |

The megapowers, mattpocock/skills and superpowers Opus rows came from
20-case runs on those commits, regraded with the then-current grader.
pstack, addyosmani/agent-skills and superpowers Sol ran fresh on eight cases.
See the [protocol](../../evals/studies/installed-ab/README.md) and
[results](../../evals/RESULTS.md). A new comparison needs a fixed sample
chosen before seeing failures, pinned versions, common grading and matched budgets.

## Mid-session drift and trigger recall (2026-12-01)

The **14-skill** baseline used OpenCode v2.4.3,
`openai/gpt-6.2-sol-fast#high`, and an evaluation store isolated by config,
not a broker-attested OS boundary.

- Six drift and multi-surface cases, three pairs each, blind `claude-agent/opus`
  judge: 17/18 treatment vs 14/18 control (+16.7 percentage points).
  Treatment activation was 18/18 and hidden checks passed 36/36.
- 75 probes, three repetitions: expected skill loaded on 135/135 positives;
  89/90 negative and no-skill probes passed. Selection isn't task quality.

Mean actor time across the six equally repeated cases was 33.0 vs 21.8
seconds with vs without. Five cases took longer. Every pairwise p-value
was at least 0.5. Strict single-skill selection passed 181/225 probes,
with 14 report-only gate violations. See [case timings and misses](../../evals/RESULTS.md).
These small cohorts don't establish statistical significance. Repository
checks test structure and fixtures, not live efficacy. The eight additions
to the 14-skill catalog still need behavioral studies before promotion.
Live studies cost money and require approved isolation and credentials.

## Context cost (2026-12-10)

The baseline `46bddf8` added two documentation edits to `v0.60.0`
(`7783537`). `trigger-audit` counted Unicode description characters and
whitespace-delimited body words. The next column adds skill names. Claude
Code 2.1.332 `plugin details` supplied rounded per-component token estimates.

| Snapshot | Components | Description chars (range) | Names + descriptions | Static listing | On demand | Overlap pairs >=0.15 |
|---|---|---:|---:|---:|---:|---:|
| `46bddf8` | 14 skills | 3,178 (207 to 245) | 3,397 | ~891 tokens | 4,784 words | 0 |
| Dec 10 checkout | 22 skills | 3,289 (145 to 154) | 3,664 | ~983 tokens | 6,785 words (~380 to ~800 tokens/skill) | 0 |
| Optional companion | 5 commands, 1 verifier, 5 hook events | n/a | n/a | ~216 tokens | ~110 to ~410 tokens/call | n/a |

The eight additions cost about 92 static tokens (+111 description characters).
Zero lexical overlaps doesn't rule out competing triggers. Static listings
exclude reference reads, tool calls, time and runtime hook messages. Hooks
listed at zero static tokens can still add context at session start and
after compaction when the binary is present.

Compare the archived baseline to **your** checkout (which can differ from
the snapshot). Use a fresh temporary directory:

```bash
(
  set -eo pipefail
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/mp-base.XXXXXXXX")
  git archive 46bddf8 plugins/megapowers | tar -x -C "$tmp"
  for root in "$tmp/plugins/megapowers" plugins/megapowers; do
    go run ./evals/tools/trigger-audit -skills-dir "$root/skills" -overlap-threshold 0.15
    go run ./evals/tools/trigger-audit -skills-dir "$root/skills" -format json \
      | jq '[.skills[] | (.name | length) + .desc_chars] | add'
    claude --plugin-dir "$root" plugin details megapowers
  done
  claude --plugin-dir plugins/megapowers-factory plugin details megapowers-factory
)
```

Separately, in one operator's September 2026 Codex sessions, styled final
messages had a median of 70 words. Em dashes appeared in 0.6% vs 36% without
the style. This isn't a cost estimate or a test of the optional
[Claude Code style](../../extras/README.md#output-style).
