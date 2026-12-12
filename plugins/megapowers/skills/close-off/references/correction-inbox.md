# Local correction inbox

Only where local retention is authorized, use the inbox when a complex
session or an explicit user correction ("remember
this", repeated friction) taught a lesson and the project designates no
learning surface such as `lessons.jsonl`, a lessons section, or native memory.
An ordinary shared instruction file is not a learning surface unless the
project says so. The inbox holds candidates for the owner to review. It is not
an instruction source.

## Location

Use the first path that applies:

1. A path that the user's local setup names for corrections.
2. `<repo>/.local/ai-corrections.jsonl`, only when
   `git check-ignore -q .local/ai-corrections.jsonl` succeeds in the repository.
3. `$XDG_STATE_HOME/megapowers/corrections.jsonl` when `XDG_STATE_HOME` is set.
4. `~/.local/state/megapowers/corrections.jsonl`.

Before every write, finish all of these checks before you create a file or
directory, change a mode, or write:

- the path as given, without following its last component, is not a symbolic
  link; an existing file is a regular file with one hard link, owned by the
  current user;
- the parent directory, or its nearest existing ancestor when the parent is
  missing, is owned by the current user and is not writable by others;
- if the canonical planned path is inside a Git working tree,
  `git check-ignore -q` succeeds for it and `git ls-files --error-unmatch`
  fails for it.

When every check passes, create missing directories with mode `0700` and a
missing file with mode `0600` (owner-only), and set an existing file to `0600`
if its mode is wider. If a check fails, write no entry and tell the user why.
Never change tracking or ignore rules to make a path pass, and never stage or
commit the inbox.

## Entry

Write one line per mistake class: one JSON object, no line breaks inside it.

```json
{"ts":"2026-12-11T10:00:00Z","repo":"example-service","class":"stale-generated-index","trigger":"Edited a skill without regenerating the index; CI failed.","correction":"Run the index generator after every skill file change.","evidence":"CI index check failed: index is stale","promote":"check"}
```

- `repo`: the `origin` remote as `host/owner/name` without credentials, else
  `local:` and the first 12 hex digits of the SHA-256 of the canonical
  repository top-level path; never the path itself.
- `class`: a short kebab-case name for the mistake class. Skip the entry when
  an unexpired entry already has the same `repo` and `class`.
- `evidence`: a command and its result, `file:line`, or the user's words.
- `promote`: `preference` or `check`, the proposed promotion path.

## Redaction

Before writing, replace with `[REDACTED]` all secrets, tokens, API keys,
passwords, cookies, session IDs, authorization headers, private keys, OAuth
callback URLs, and any other URL whose query carries a code, state, token, or
key. Drop personal data the lesson does not need. If the lesson cannot be
stated without a secret, write no entry and tell the user.

## Limits

Add entries only at the end and never change a kept entry. Remove entries only
in three cases: expiry, the size cap, and promotion. Before appending, remove
entries older than 30 days, then drop the oldest until at most 29 remain, so
the file holds at most 30 entries after the append. Treat an entry older than
30 days as expired even before a later write removes it.

The inbox is never auto-loaded. Do not import it from instruction files,
memory, hooks, or session-start context. Run deduplication, pruning, and the
append as one local command that prints only whether it appended and how many
entries it removed, never stored fields. Show stored entries only when the
owner asks to review the inbox.

## Promotion

The owner reviews entries and promotes each one, then removes it from the
inbox:

- **Preference:** a small personal preference, at most 20 lines, in the
  owner's personal instruction file or memory, not in a shared tracked file.
- **Check:** a pull request with a deterministic check or fix and a regression
  test that fails without it. Prefer this path when the mistake can recur for
  other people (see `writing-agent-instructions`).

After the promotion lands, replay the original trigger once and record whether
the mistake recurred. Entries the owner does not promote expire after 30 days.
