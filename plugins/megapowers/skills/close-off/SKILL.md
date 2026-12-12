---
name: close-off
description: "Use only when the user explicitly asks to close off, close out, or wrap up a session: verify completion, record learnings, and clean up session artifacts."
---

# Close Off

Report readiness only. Never archive, delete, or close the current session.

## 1. Confirm the task is complete

Check the requested outcome. For changed artifacts use `verify-and-finish`.
Skipped, deferred or overlooked work remains in scope unless the user agrees
otherwise. Recheck its premise with one command, then complete it and verify
again or ask the user (question tool, else the reply). Never report ready
while it is open. If blocked, report the exact blocker and what it needs,
then skip steps 2 to 4.

## 2. Record the learnings

A close-off request authorizes only the lesson entries below, not committing,
pushing or independent memory rewrites. Respect permissions and no-retention
rules. Skip retention if declined, unauthorized or unnecessary. Otherwise write
durable lessons into the learning surface the project designates (such
as `lessons.jsonl`, a lessons section, or native memory), using the narrowest
target and direct observations (`writing-agent-instructions` evidence rules).
Revalidate changeable facts.

Without such a surface, after a complex session or a user correction
("remember this", repeated friction), append one redacted entry per mistake
class to the [correction inbox](references/correction-inbox.md), which is never
auto-loaded. Edit other shared tracked instruction files only on request,
never silently.

Report only the topic and destination of retained lessons.

## 3. Clean up what this session created

Remove only items this session created and recorded at creation (PID, ID, or
path). Before signalling a PID, confirm it is still this session's process. Targets:

- background processes, shells, local servers, and daemons;
- subagents, orchestrator sessions, and agent workspaces it started;
- temporary worktrees that are clean, whose commits are reachable from a
  branch, that are not the current directory, and that no live session,
  subagent, or process uses as its working directory; never their branches;
- scratch files under `$TMPDIR` (skip when it is unset).

If you cannot establish that no one uses a worktree as a working directory,
leave it and say why. Read back each removal, and read session and workspace
state back from the harness. Report an item as removed only after readback
confirms it; a failed or missing readback means left, not removed. Never stop or delete anything this session did not create, anything holding
uncommitted work, or anything instructions say to ask about first. List each
with its reason.

## 4. Close

Report: completion evidence, lessons written and where (or skipped), inbox
entries added, items removed, and items left with reasons. End
with the standalone line `It's ready for archiving.` unless the user's harness
rules set another closing phrase.
