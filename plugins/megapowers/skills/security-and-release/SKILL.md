---
name: security-and-release
description: "Audit threat models, auth/secret/supply-chain risks, and rollback checklists before publishing a release. Not for routine tests or local code edits."
---

# Security and Release

Start with evidence from the actual diff, artifacts and checks. Challenge
assumptions with adversarial cases and report risks with supporting evidence.
Review authority does not permit preparing or publishing a release.
Never ship on assumptions or stale green runs.

## Security boundary audit

Before merging or releasing security-sensitive changes, verify:

- **Trust boundaries and authz:** enforce authentication, authorization, and
  tenant checks server-side on every entry point; fail closed on missing or
  malformed tokens, permissions, or config.
- **Input and injection safety:** parameterize queries, avoid shell string
  interpolation of untrusted data, validate file paths against traversal and
  symlinks, and enforce strict size/rate limits.
- **Secrets and disclosure:** confirm zero hardcoded tokens, keys, cookies,
  or private paths in code, diffs, logs, errors, or shipped artifacts.
- **Supply chain:** pin CI actions and build dependencies to immutable
  digests or lockfiles; verify provenance before bumping critical packages.

## Release readiness and rollback

Before tagging, publishing, or deploying (confirming exact target, environment,
and authority under `safe-effects`):

1. Verify clean HEAD and all project gates. Check applicable manifests,
   changelog, exact-head CI and security scans. Distinguish an irrelevant
   check from missing required evidence, which blocks release.
2. Document the concrete rollback procedure (previous artifact/tag, schema
   reversibility, feature-flag kill switch) before cutover.
3. Require `independent-review` on auth, billing, security, or release
   pipeline changes.
4. After release or deploy, verify live readback (health check, published
   package/tag install smoke, error-rate watch) rather than stopping at
   command exit 0 (see [release gate checklist](references/release-checklist.md)).
