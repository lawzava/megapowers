# Launch and directory submission checklist

All steps below are manual operator actions. Do not run pushes, publishes, or
external submissions without explicit approval for the exact target and version.

## 1. Pre-release candidate gates

Before cutting a release version `X.Y.Z`:

1. **Refresh harness evidence first** (required before `scripts/release.sh`,
   which runs `scripts/check-freshness.sh` and rejects reviews older than 30
   days): inspect current Claude Code and Codex documentation, run the named
   oracles in [docs/harness-support.md](./harness-support.md), update the
   `<!-- freshness-sources -->` block, and verify:
   ```bash
   scripts/check-freshness.sh
   ```
2. **Bump version consistently** across:
   - `plugins/megapowers/plugin.json`
   - `plugins/megapowers/.claude-plugin/plugin.json`
   - `plugins/megapowers/.codex-plugin/plugin.json`
   - `plugins/megapowers-factory/.claude-plugin/plugin.json`
   - `packages/cli/package.json` (including `optionalDependencies`)
   - `packages/opencode-megapowers/package.json`
   - `packaging/homebrew/megapowers.rb`
3. **Regenerate the OpenCode skill catalog** and move `CHANGELOG.md` entries
   under `## X.Y.Z - YYYY-MM-DD`, then commit the clean candidate revision:
   ```bash
   go run ./scripts/cmd/maintainer opencode-index
   ```
4. **Run the full release validator** on the clean committed candidate:
   ```bash
   scripts/release.sh X.Y.Z
   ```

## 2. Reproducible Context Cost and live behavioral benchmarks

Run zero-cost static context-cost checks on the exact candidate commit:

```bash
go run ./evals/tools/trigger-audit -overlap-threshold 0.15
claude --plugin-dir plugins/megapowers plugin details megapowers
claude --plugin-dir plugins/megapowers-factory plugin details megapowers-factory
```

Before promoting any *experimental* skill in
`plugins/megapowers/skills/catalog.json` to `stable`, run BOTH activation and
per-skill behavioral evaluations (note: paid API usage; approve budget and
model before running):

1. **Trigger recall (selection events only, not task quality):** requires the
   dedicated owner-provisioned OpenCode evaluation binary
   (`$HOME/.opencode/bin/opencode`) and isolated evaluation store
   (`$HOME/.local/share/megapowers-eval`), not a regular signed-in OpenCode
   profile (see
   [evals/studies/trigger-recall/README.md](../evals/studies/trigger-recall/README.md)
   and
   [evals/studies/installed-ab/README.md](../evals/studies/installed-ab/README.md#opencode-mechanics-smoke)):
   ```bash
   go run ./evals/studies/trigger-recall --run --credentialed \
     --harness opencode --model 'openai/gpt-6.2-sol-fast#high' \
     --cases evals/studies/trigger-recall/cases.json \
     --gates evals/studies/trigger-recall/gates.json \
     --reps 3 --actor-timeout 4m --out "$TMPDIR/trigger-recall-X.Y.Z"
   ```
   OpenCode trigger-recall runs are report-only in `gates.json` (only Claude
   enforces gates automatically), so inspect and resolve any report-only gate
   violations before promoting skills.
2. **Per-skill behavioral cases with acceptance oracles:** the existing
   native smoke cases in `evals/native/` do not cover every skill.
   Author and run paired `installed-ab` behavioral cases (with hidden oracles
   and explicit acceptance criteria) for each experimental skill being promoted,
   and run `claude plugin eval` on a staged copy of `plugins/megapowers` +
   `evals/native/` as a regression check on core skills.
3. Record sanitized `publish/manifest.json` and `publish/results.jsonl` totals
   in [evals/RESULTS.md](../evals/RESULTS.md).

## 3. Release artifacts and distribution channels

| Channel | Artifact / command | Notes |
|---|---|---|
| Attested `release` branch | Push signed tag `vX.Y.Z` | Pushing the signed tag triggers `.github/workflows/release.yml`, which verifies signatures, runs install smoke, emits attestation, and automatically fast-forwards `release` only after attestation passes. Never fast-forward `release` manually without attestation. |
| GitHub Release + CLI binaries | From a clean checkout of the verified tag `vX.Y.Z`, build into a fresh output directory: `out="$TMPDIR/dist-X.Y.Z" && rm -rf "$out" && scripts/build-release-artifacts.sh --version X.Y.Z --out "$out"`. Then (with separate publish approval) upload only the exact archives listed in `archives/SHA256SUMS.txt` plus `archives/SHA256SUMS.txt` via `gh release create "vX.Y.Z" --title "vX.Y.Z" --verify-tag "$out/archives/SHA256SUMS.txt" $(awk '{print "'"$out"'/archives/" $2}' "$out/archives/SHA256SUMS.txt")` | Builds cross-OS CLI tarballs/zip, `archives/SHA256SUMS.txt`, `@megapowers/cli-*` npm dirs under `npm/`, and rendered `megapowers.rb`. Publish the GitHub Release and upload the exact tag-built archives and checksums **before** pushing the Homebrew formula, because `megapowers.rb` downloads those GitHub Release assets. |
| OpenAI Plugins Directory | `go run ./scripts/cmd/maintainer directory-edition --out "$TMPDIR/megapowers-directory"` | Produces deterministic `megapowers-X.Y.Z.zip` (100% passive skills-only ZIP drawn from `plugins/megapowers` with `.codex-plugin/plugin.json`). Upload manually in the OpenAI portal; directory acceptance is external and unverified locally. |
| Anthropic Plugin Directory (passive core) | `plugins/megapowers` (zero code, zero hooks, zero MCPs) | Submit the passive core for Claude.ai/Cowork and Claude Code discovery. Local `claude plugin validate --strict plugins/megapowers` checks manifest structure only; external directory acceptance and Cowork runtime behavior remain unverified until submitted and tested. |
| Claude Code marketplace companion | `plugins/megapowers-factory` via `.claude-plugin/marketplace.json` | Optional Claude Code only companion containing executable hook wrapper scripts (not for Claude.ai/Cowork). Local `claude plugin validate --strict` verifies structure only. |
| `skills.sh` | `npx skills add lawzava/megapowers` | Discovers only the `SKILL.md` files under `plugins/megapowers/skills/` (extras use `GUIDE.md`; `megapowers-factory` has no `skills/`). |
| npm | `npm publish --access public` on `@megapowers/cli-*`, `packages/cli`, `packages/opencode-megapowers` | Publish platform binary packages first, then root `megapowers` and `opencode-megapowers`. |
| Homebrew tap | Push rendered `megapowers.rb` from `$TMPDIR/dist` to `lawzava/homebrew-tap` | Verify `brew install lawzava/tap/megapowers && megapowers ready --repo .`. |

## 4. Post-publish verification

After tagging and publishing `vX.Y.Z`, verify `.github/workflows/release.yml`
attestation passed and run exact-tag install smoke against the public ref (see
[evals/studies/install-smoke/README.md](../evals/studies/install-smoke/README.md)).

Record the host version, resolved revision, fresh-session skill activity
and removal result separately from manifest checks. Try both
[no-checkout tasks](../README.md#try-it-without-a-checkout) with synthetic
inputs. For each optional integration advertised as tested, verify a scoped
preview, apply, restart, observed event, undo and restart in an isolated
profile. Publish gaps explicitly. Don't infer live coverage from `doctor`.
