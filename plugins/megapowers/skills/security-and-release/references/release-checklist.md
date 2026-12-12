# Release gate and rollback checklist

## Pre-release checklist

Apply the project's requirements and the checks relevant to this artifact.
Never mark an unavailable required check as inapplicable.

- [ ] Clean commit on release target; all manifests and changelog versions match
- [ ] Exact-head CI, security scan, and dependency audit pass
- [ ] Independent review cleared for security, auth, billing, or release diffs
- [ ] Explicit rollback path recorded (prior tag/image, reversible migration)
- [ ] Explicit operator approval for exact target, environment, and tag

## Canonical release-readback example

```text
Release: v1.4.2 (commit a1b2c3d) -> production
Gates: CI #812 pass, secret-scan clean, independent review clear
Rollback: redeploy v1.4.1 image sha256:9f8e... (additive schema only)
Readback: /healthz 200 (version=1.4.2), smoke install passed, 0 new 5xx in 10m
```
