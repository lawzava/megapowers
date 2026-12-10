#!/bin/sh
# Build cross-OS CLI archives, npm platform packages, SHA256SUMS, and rendered
# Homebrew formula for a tagged release.
set -eu

exec go run ./scripts/cmd/ci build-cli-release "$@"
