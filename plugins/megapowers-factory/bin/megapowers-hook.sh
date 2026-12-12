#!/bin/sh
# Graceful hook wrapper for megapowers-factory.
# Prefers ~/.config/megapowers/bin/megapowers (absolute path, immune to GUI PATH
# stripping), then PATH lookups, and exits 0 cleanly if no binary is installed.
set -eu

if [ -n "${MEGAPOWERS_BIN:-}" ] && [ -x "${MEGAPOWERS_BIN}" ]; then
  exec "${MEGAPOWERS_BIN}" enforce "$@"
fi

LOCAL_BIN="${HOME:-}/.config/megapowers/bin/megapowers"
if [ -n "${HOME:-}" ] && [ -x "${LOCAL_BIN}" ]; then
  exec "${LOCAL_BIN}" enforce "$@"
fi

if PATH_BIN=$(command -v megapowers 2>/dev/null) && [ -x "${PATH_BIN}" ]; then
  exec "${PATH_BIN}" enforce "$@"
fi

if ENFORCE_BIN=$(command -v megapowers-enforce 2>/dev/null) && [ -x "${ENFORCE_BIN}" ]; then
  exec "${ENFORCE_BIN}" "$@"
fi

# Binary not installed yet: never brick the session with exit 127.
# Emit one concise setup hint on SessionStart only.
is_session_start=0
prev=""
for arg in "$@"; do
  if [ "${prev}" = "--mode" ] && [ "${arg}" = "session-start" ]; then
    is_session_start=1
    break
  fi
  if [ "${arg}" = "--mode=session-start" ]; then
    is_session_start=1
    break
  fi
  prev="${arg}"
done

if [ "${is_session_start}" -eq 1 ]; then
  printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"megapowers-factory: binary not found. Checks are skipped. From a trusted megapowers checkout root with Go 1.25+, preview: go run ./cmd/megapowers init --binary-only --dry-run. With approval, rerun without --dry-run and restart Claude Code."}}'
fi
exit 0
