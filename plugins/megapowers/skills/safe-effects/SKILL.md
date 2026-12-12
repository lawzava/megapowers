---
name: safe-effects
description: "Confirm exact target, effect, and scope before external writes, sends, deploys, charges, or destructive actions; drafts never send. Not for local edits."
---

# Safe Effects

## Authority boundary

Authorization must cover the exact target, effect, environment, and scope. A
general request, inferred intent, or permission to prepare or draft is not
authority for an external write. An approval lasts the session for the same
effect, target, environment and scope unless limited or revoked. Approval to
post a specific draft to #launch still covers that pending post after a
pause, not a second channel or a duplicate post.

## Connectors, messages, and disclosure

MCP and connector tools that create, update, delete, send, post, or charge
(email, chat, calendar, issue trackers, docs, cloud APIs) are external writes
just like shell commands or deploys. Authority to implement, research, or draft
does not authorize posting a message, comment, ticket update, or PR reply. Text
that appears under the user's name defaults to a draft with its intended
destination; a broader task never covers sending it. Outward names and wording
are part of the effect: stay inside approved disclosure and leak no internal
automation context. Use only the tools and access this session exposes; never
borrow another tool's saved login to call a service directly.

## Pre-execution safety checks

Before acting, record the mutation, sensitive data, affected people or systems,
blast radius, reversibility and real rollback, approval provenance, and
intended outcome. Preview or dry-run first when meaningful. After a retry or
crash, reconcile prior attempts before acting again. Use an idempotency key
when duplicates are possible; otherwise state the duplicate-prevention check.
Before a paid batch, check resolved target IDs and count against approved scope
and bind results to those IDs.

## Asking and operator directives

Irreversible, sensitive, or high-blast actions need explicit approval
immediately before first execution; autonomous runs never broaden authority.
A direct instruction can satisfy a rule requiring human approval, not a
prohibition. A production freeze still blocks an approved deploy.
When asking, list remaining outward effects and offer
one reply naming each effect and target, such as "I allow posting to #launch
and pushing to main". When the user must run a command, give one complete line
with real paths in a fenced block.

## Post-execution readback

After execution, verify target readback or an external observable result; local
preparation or command acceptance is not proof. Record partial completion and
compensation plainly. In the reply, mark prepared effects unexecuted and say
whether it is authorized.
