#!/usr/bin/env bash
# Usage: sdk-sync-auth-server-merge.sh <base-sha> <auth-server-sha> <main-sha> <conflicts-file>
# Merges auth-server, then main, onto <base-sha> without touching the work tree, and prints the resulting commit.
# Conflicts only in regenerated files (SDK snapshots, API report) take auth-server's side; any other conflict
# writes the conflicted paths to <conflicts-file> and exits 1.
set -euo pipefail
base=$1 auth=$2 main=$3 conflicts=$4
regenerated='^library/js-sdk-toolchain/(test/snapshots/.*\.crdt|packages/@dcl/playground-assets/etc/playground-assets\.api\.md)$'
export GIT_AUTHOR_NAME="github-actions[bot]" GIT_AUTHOR_EMAIL="41898282+github-actions[bot]@users.noreply.github.com"
export GIT_COMMITTER_NAME=$GIT_AUTHOR_NAME GIT_COMMITTER_EMAIL=$GIT_AUTHOR_EMAIL
: > "$conflicts"
tip=$base
for step in "$auth theirs" "$main ours"; do
  read -r ref side <<< "$step"
  git merge-base --is-ancestor "$ref" "$tip" && continue
  if ! out=$(git merge-tree --write-tree --name-only "$tip" "$ref"); then
    if grep -vE "$regenerated" <<< "$(sed -n '2,/^$/p' <<< "$out" | sed '/^$/d')" > "$conflicts"; then
      exit 1
    fi
    if ! out=$(git merge-tree --write-tree --name-only -X "$side" "$tip" "$ref"); then
      sed -n '2,/^$/p' <<< "$out" | sed '/^$/d' > "$conflicts"
      exit 1
    fi
  fi
  tip=$(git commit-tree "$(head -1 <<< "$out")" -p "$tip" -p "$ref" -m "chore: merge $ref")
done
echo "$tip"
