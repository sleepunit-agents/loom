#!/usr/bin/env bash
# DCO sign-off check (CONTRIBUTING.md, "Before you start").
#
#   scripts/check-signoff.sh --range BASE HEAD   every commit in BASE..HEAD (CI)
#   scripts/check-signoff.sh --range --stdin HEAD  exclude ^COMMIT revisions, one per input line
#   scripts/check-signoff.sh --message FILE      one commit message (.githooks/commit-msg)
#
# A message passes when it carries a trailer `Signed-off-by: Name <email>`.
# Merge commits are checked too, except merges GitHub commits (committer
# GitHub <noreply@github.com>: the "Update branch" button, web conflict
# resolution), which nobody can sign. Anyone can set that committer email to
# slip a merge past this; accepted, because anyone can also type a sign-off.
# The check catches a forgotten sign-off; it does not stop a false one.
# It checks the PR's commits, not what lands on main: a squash merge copies
# their messages into one body, where the sign-offs need not be trailers.
# Exit 0 pass, 1 fail, 2 usage; any git error fails the check (exit 128),
# never passes it. Tests: scripts/check-signoff.test.ts.
set -euo pipefail

fix_hint='Sign off with `git commit -s` (`git merge --signoff` / `git pull --signoff` for a merge; `git commit --amend -s --no-edit` to fix the last commit; `git rebase --signoff BASE` for a branch without merges).'

# stdin: a commit message. Succeeds when it has a well-formed sign-off trailer.
#
# --no-divider: without it, a bare "---" line is read as the format-patch
# divider between message and diff, and everything after it — including a
# real trailer — is discarded. Dependabot's commits have exactly that shape
# (body, then "---", then a YAML metadata block, then the sign-off), so the
# default would drop a sign-off it actually carries.
signed_off() {
  git interpret-trailers --parse --no-divider | grep -qE '^Signed-off-by: [^<>]*[^<> ] <[^<>@ ]+@[^<> ]+>$'
}

case "${1:-}" in
  --message)
    [ $# -eq 2 ] || { echo "usage: $0 --message FILE" >&2; exit 2; }
    if signed_off < "$2"; then
      exit 0
    fi
    echo "commit message has no 'Signed-off-by: Name <email>' trailer. $fix_hint" >&2
    exit 1
    ;;
  --range)
    [ $# -eq 3 ] || { echo "usage: $0 --range BASE HEAD" >&2; exit 2; }
    # Not inline in the for: a failing substitution there (a SHA the clone
    # lacks) would check zero commits and pass.
    if [[ "$2" == --stdin ]]; then
      # The build push supplies published commits as negative revisions.
      shas=$(git rev-list "$3" --stdin)
    else
      shas=$(git rev-list "$2..$3")
    fi
    missing=0
    for sha in $shas; do
      if [ "$(git log -1 --format='%p' "$sha" | wc -w)" -gt 1 ] &&
         [ "$(git log -1 --format='%ce' "$sha")" = "noreply@github.com" ]; then
        continue
      fi
      msg=$(git log -1 --format='%B' "$sha")
      if ! signed_off <<< "$msg"; then
        echo "missing 'Signed-off-by: Name <email>': $(git log -1 --format='%h %s' "$sha")" >&2
        missing=1
      fi
    done
    if [ "$missing" -eq 1 ]; then
      echo "$fix_hint" >&2
    fi
    exit "$missing"
    ;;
  *)
    echo "usage: $0 --range BASE HEAD | --message FILE" >&2
    exit 2
    ;;
esac
