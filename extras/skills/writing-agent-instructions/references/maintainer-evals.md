# Maintainer skill evaluation notes and client source archive

This repository-only reference preserves multi-trial eval protocol notes and
historical client documentation citations moved out of the shipped
`writing-agent-instructions/references/skills.md` reference.

## Before trusting a difference between variants

- Preflight one probe session and confirm it can run the task. Nested sessions
  can fail on expired authentication or a permission classifier; get approval
  for spawning probe sessions before building a harness.
- Confirm every trial actually ran the task. A harness, authentication, broker,
  or plugin-loading failure can produce a clean-looking zero.
- Run at least three trials per variant and report the count. One run per arm
  cannot separate a change from run-to-run variation.
- Compare complete outcomes, such as the full diff and test results, not one
  visible difference. A gap smaller than the spread between runs is no
  difference.

## Client sources reviewed (2026-09 to 2026-10)

- Anthropic, Extend Claude with skills (`code.claude.com/docs/en/skills`):
  loaded skills are not re-read; compaction retains bounded per-skill prefixes
  within a shared context budget; each description is capped at 1024 characters.
- Anthropic, Hooks (`code.claude.com/docs/en/hooks`): write injected context as
  factual statements, not imperative system instructions.
- OpenAI, Build skills (`developers.openai.com/codex/skills` and
  `developers.openai.com/plugins/build/skills`): explicit user instructions take
  precedence over skill guidance; `agents/openai.yaml` carries invocation policy.
- Agent Skills specification (`agentskills.io/specification` and
  `agentskills.io/skill-creation/optimizing-descriptions`): required frontmatter,
  relative references, progressive disclosure, and repeated trigger checks.
