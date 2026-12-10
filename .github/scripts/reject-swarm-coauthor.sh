#!/usr/bin/env bash
# Fails when a commit in <base>..HEAD carries the Graphview Swarm co-author trailer.
set -euo pipefail
base="${1:?usage: reject-swarm-coauthor.sh <base-sha>}"
if git log "$base..HEAD" --format=%B | grep -iE '^co-authored-by:.*swarm@users\.noreply\.github\.com'; then
  echo "::error::A commit carries the Graphview Swarm co-author trailer"
  exit 1
fi
