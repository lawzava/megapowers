# Skill authoring

Contents:
- [Define the boundary](#define-the-boundary)
- [Write the entrypoint](#write-the-entrypoint)
- [Validate behavior](#validate-behavior)
- [Sources](#sources-reviewed-2026-10-21)

Use a skill when the model needs reusable task judgment, domain context, or a
workflow that should load only for relevant requests. Keep repository-wide
facts in repository instructions and hard enforcement in deterministic
tooling.

## Define the boundary

Start with representative requests. Include direct requests, indirect wording,
and near misses that share terms with the skill but need a different workflow.
Name the decision or capability the skill adds. If the model can already do the
task reliably from the repository and ordinary tools, do not add a skill.

The frontmatter `description` carries the actual trigger for Codex and is the
primary discovery text in the Agent Skills standard. Put what the skill does,
when it applies, and the narrowest useful boundary there. Front-load the main
use case and primary boundary within the first 250 characters because clients
may shorten catalog entries. Use plain-text `name` and `description` (at most
1024 characters) for portable cross-client discovery; add client-specific
frontmatter fields only when the target harness and distribution channel
accept them. Fold trigger phrases into `description`. Keep implicit invocation
enabled unless the user explicitly requests an invocation-only workflow.

For an explicit-only workflow, configure each supported harness separately:

- For ChatGPT and Codex, set `policy.allow_implicit_invocation: false` in
  `agents/openai.yaml`. Keep the skill available for explicit invocation.
- For Claude Code, use `disable-model-invocation: true` where supported, or
  begin the description with an explicit-user-request condition when targeting
  portable or directory-restricted distributions (description text is model
  guidance, not enforcement).

Codex's policy does not configure the other harnesses. Verify explicit invocation
and implicit non-selection separately in each supported client.

## Write the entrypoint

State decisions and constraints that materially change task execution. Prefer
outcomes and decision criteria over a fixed sequence when more than one method
can work. Preserve the user's chosen scope and current authority. A skill may
prepare an external action; it does not grant permission for that action.

Keep shared guidance in `SKILL.md`. Move substantial mode-specific procedures,
schemas, or examples into focused references, and link each reference at the
point where it becomes relevant. Avoid reference chains and cross-skill
relative paths that break standalone skill installation. Separate deterministic
helpers from passive guidance when targeting code-free plugin distributions;
use normal agent tools for manual procedures. Do not add another scripting
runtime for instruction validation.

Do not add a README, changelog, installation guide, sample directory, UI
metadata, or compatibility field unless the distribution format or requested
workflow needs it.

Claude Code adds a loaded skill to the conversation once and does not re-read
it, so word a rule to hold for the whole task ("run the tests after every
edit", not "run the tests"). After compaction it re-attaches a bounded prefix
of each invoked skill within a shared context budget, so put the rules
that must survive first. State the behavior you want, not only what to avoid.
Give a reference longer than about 100 lines a table of contents.

## Validate behavior

Check format and discovery separately from usefulness. A valid file can still
trigger poorly or produce a worse result.

Use realistic cases with concrete paths, project context, incomplete evidence,
and competing instructions:

- Positive cases cover direct and indirect requests where the skill should
  materially improve the result.
- Negative cases are close alternatives where activation would distract or
  expand scope.
- Pressure cases test whether the skill preserves user intent, repository
  authority, existing edits, and effect boundaries when the prompt is long or
  urgent.

For a new skill or a material change to its trigger, scope, or workflow, run the
same cases against the prior version or a no-skill baseline. Inspect whether the
skill activated and whether the final artifact or decision met the case oracle.
Keep the cases blind: nothing the tested model sees names the evaluation, judge,
rubric, or variant, and each prompt reads as an ordinary user request. Grade
skill use from the files the transcript shows the model read, not from its own
account. A judge scores both variants in one pass without knowing which is which.
Repeat model-based trigger tests because activation varies between runs. Revise
from patterns across cases, not one failed phrase. For typo, punctuation, link,
or quoting corrections that do not change behavior, use the relevant format,
link, and discovery checks without a baseline model run. Move stable,
machine-checkable requirements into a validator or test instead of adding more
prose.

Before trusting a difference between variants:

- Preflight one probe session and confirm it can run the task. Nested
  sessions can fail on expired authentication or a permission classifier;
  get approval for spawning probe sessions before building a harness.
- Confirm every trial actually ran the task. A harness, authentication,
  broker, or plugin-loading failure can produce a clean-looking zero.
- Run at least three trials per variant and report the count. One run per
  arm cannot separate a change from run-to-run variation.
- Compare complete outcomes, such as the full diff and test results, not one
  visible difference. A gap smaller than the spread between runs is no
  difference.

On Claude Code, `/doctor prompt-audit` flags instruction text written for
older models, such as fixed multi-step procedures and verify-twice rules.
Treat its findings as candidates and validate each removal as above.

## Sources reviewed 2026-10-21

- [Anthropic, Extend Claude with skills](https://code.claude.com/docs/en/skills):
  loaded skills are not re-read; compaction retains bounded per-skill prefixes
  within a shared context budget; each description is capped at 1024 characters.

## Sources reviewed 2026-10-08

- [Anthropic, Hooks](https://code.claude.com/docs/en/hooks): write injected
  context as factual statements, not imperative system instructions.
- [OpenAI, Build skills for plugins](https://developers.openai.com/plugins/build/skills):
  state that explicit user instructions take precedence over skill guidance.
- [OpenAI, Using GPT-6](https://developers.openai.com/api/docs/guides/latest-model):
  do not write tests for reversible, low-impact changes that mirror the
  implementation.

## Sources reviewed 2026-09-05

- [OpenAI, Build skills](https://developers.openai.com/codex/skills): skill
  discovery, implicit activation, `agents/openai.yaml` invocation policy,
  focused authoring, and trigger testing.
- [Anthropic, Extend Claude with skills](https://code.claude.com/docs/en/skills):
  `disable-model-invocation`, supporting files, and baseline outcome evaluation.
- [Agent Skills specification](https://agentskills.io/specification): required
  frontmatter, resource layout, relative references, and progressive disclosure.
- [Agent Skills, Optimizing skill descriptions](https://agentskills.io/skill-creation/optimizing-descriptions):
  intent-focused descriptions and positive, near-miss negative, repeated trigger
  evaluation.
These links are evidence for current client behavior and format constraints.
Recheck them when authoring for a newer client release.
