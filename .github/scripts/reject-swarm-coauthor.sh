#!/usr/bin/env bash
# Fails when a commit in <base>..HEAD carries the Graphview Swarm co-author trailer.
set -euo pipefail
base="${1:?usage: reject-swarm-coauthor.sh <base-sha>}"

# Fail closed: without the base commit the range cannot be checked.
if ! git rev-parse --verify --quiet "${base}^{commit}" >/dev/null; then
  echo "::error::Base commit $base is not available; cannot check for the Graphview Swarm co-author trailer" >&2
  exit 2
fi

log="$(git log "$base..HEAD" --format=%B)" || {
  echo "::error::git log $base..HEAD failed; cannot check for the Graphview Swarm co-author trailer" >&2
  exit 2
}

# Exact email only: <swarm@users.noreply.github.com>, not 12345+swarm@...
if grep -iE '^co-authored-by:.*<swarm@users\.noreply\.github\.com>[[:space:]]*$' <<<"$log"; then
  echo "::error::A commit carries the Graphview Swarm co-author trailer"
  exit 1
fi
