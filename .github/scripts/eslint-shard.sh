#!/usr/bin/env bash
# Lint one shard of the repository with ESLint (type-aware, as `npm run lint:typed`).
#
# Usage: .github/scripts/eslint-shard.sh <index> <total>   (index is 1-based)
#
# Type-aware linting parses every .svelte file against a TypeScript program,
# which is most of the lint time, so CI splits the files across runners.
# Files are dealt round-robin from the sorted list of tracked sources, which
# spreads the .svelte files evenly. ESLint still applies its own ignores to
# the files named here; --no-warn-ignored keeps those silent.
set -euo pipefail

index="${1:?shard index required}"
total="${2:?shard total required}"

mapfile -t files < <(
	git ls-files -- '*.js' '*.mjs' '*.cjs' '*.ts' '*.mts' '*.cts' '*.svelte' |
		LC_ALL=C sort |
		awk -v i="$index" -v n="$total" '(NR - 1) % n == i - 1'
)

echo "Linting ${#files[@]} file(s) in shard ${index}/${total}"

# xargs keeps the command line under the OS limit: one ESLint run on Linux,
# a few on Windows (32K limit) when run locally.
# No --concurrency: each lint thread builds its own TypeScript programs, so two
# threads went past 7.5 GB on one shard while saving no time on Linux.
export LINT_TYPED=1 NODE_OPTIONS=--max-old-space-size=8192
printf '%s\0' "${files[@]}" |
	xargs -0 node node_modules/eslint/bin/eslint.js --no-warn-ignored
