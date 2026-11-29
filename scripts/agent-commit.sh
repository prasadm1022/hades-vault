#!/usr/bin/env bash
# Serialized, path-scoped commit helper for several agents sharing one working tree.
# Usage: scripts/agent-commit.sh "short message" <path>...
# Commits only the given paths, so parallel workers do not sweep up each other's files.
# Needs flock (Linux). Appends the contents of $HV_TRAILER_FILE (default ~/.hv-trailer) if present.
set -euo pipefail
if [ "$#" -lt 2 ]; then
  echo 'usage: scripts/agent-commit.sh "message" <path>...' >&2
  exit 2
fi
msg="$1"
shift
root="$(git rev-parse --show-toplevel)"
cd "$root"
exec 9>"${TMPDIR:-/tmp}/hades-vault-git.lock"
flock 9
git add -- "$@"
if git diff --cached --quiet -- "$@"; then
  echo "nothing to commit"
  exit 0
fi
trailer_file="${HV_TRAILER_FILE:-$HOME/.hv-trailer}"
if [ -f "$trailer_file" ]; then
  git commit -q -m "$msg" -m "$(cat "$trailer_file")" -- "$@"
else
  git commit -q -m "$msg" -- "$@"
fi
git log --format='%h %s' -1
