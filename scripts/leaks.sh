#!/bin/sh
# What keeps the private out of this repository, which is public: gitleaks (.gitleaks.toml) and the
# denylist, over everything a commit puts out: the lines it adds, the names of its files, its
# message, its author and committer. The denylist is ~/.switch/denylist (or $SWITCH_DENYLIST), one
# case-insensitive extended regex per line, # for comments: data kept outside the repository (the
# GitHub check has it as the DENYLIST secret). Without one, only gitleaks runs, unless
# SWITCH_DENYLIST_REQUIRED is set (the GitHub check), when that is a failure.
#   leaks.sh staged           the pre-commit hook (scripts/git-hooks): what's staged
#   leaks.sh message <file>   the commit-msg hook: the message, and who the commit is by
#   leaks.sh range <a>..<b>   the GitHub check (.github/workflows/check.yml) and scripts/land.sh:
#                             every commit in the range, and the tree at <b>
set -eu
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
cd "$(git rev-parse --show-toplevel)"
command -v gitleaks >/dev/null || {
  echo "gitleaks isn't installed: brew install gitleaks, or its release binary in ~/.local/bin" >&2
  exit 1
}
list=${SWITCH_DENYLIST:-$HOME/.switch/denylist}
deny=$(mktemp)
trap 'rm -f "$deny"' EXIT
grep -v -e '^[[:space:]]*#' -e '^[[:space:]]*$' "$list" >"$deny" 2>/dev/null || true
if [ ! -s "$deny" ] && [ -n "${SWITCH_DENYLIST_REQUIRED:-}" ]; then
  echo "No denylist at $list" >&2
  exit 1
fi
leaks() { gitleaks "$@" --config .gitleaks.toml --no-banner --log-level error --redact; }
# stdin, matched against the denylist; what matches is said under <what>.
denied() {
  [ -s "$deny" ] || { cat >/dev/null; return 1; }
  if found=$(grep -n -i -E -f "$deny"); then
    printf 'Denylisted in %s (%s):\n%s\n' "$1" "$list" "$found" >&2
    return 0
  fi
  return 1
}
# A diff's added lines and its files' names; lockfiles are left out (hashes match by chance).
added() { grep -E '^(\+|rename to |copy to )' || true; }

case ${1:-} in
  staged)
    leaks git --pre-commit --staged . || { echo "gitleaks flagged what's staged" >&2; exit 1; }
    if git diff --cached --no-color -U0 -- . ':!*.lock' | added | denied "what's staged"; then exit 1; fi
    ;;
  message)
    msg=${2:?usage: leaks.sh message <file>}
    if { git var GIT_AUTHOR_IDENT; git var GIT_COMMITTER_IDENT; grep -v '^#' "$msg"; } | sed 's/ [0-9]* [-+][0-9]*$//' |
      denied "the commit's message or who it's by (user.name and user.email: commit as your GitHub noreply address)"; then
      exit 1
    fi
    ;;
  range)
    range=${2:?usage: leaks.sh range <a>..<b>}
    tip=${range#*..}
    [ -n "$(git rev-list "$range")" ] || exit 0
    leaks git --log-opts="$range" . || { echo "gitleaks flagged a commit in $range" >&2; exit 1; }
    tree=$(mktemp -d)
    trap 'rm -f "$deny"; rm -rf "$tree"' EXIT
    git archive "$tip" | tar -x -C "$tree"
    leaks dir "$tree" || { echo "gitleaks flagged the tree at $tip" >&2; exit 1; }
    bad=''
    git log -p --no-merges --no-color --format='commit %h' "$range" -- . ':!*.lock' | added | denied "a commit in $range" && bad=1
    git log --format='%h %an <%ae> | %cn <%ce>%n%B' "$range" | denied "the messages or authors of $range" && bad=1
    git grep -n -I -i -E -f "$deny" "$tip" -- ':!*.lock' 2>/dev/null | denied "the tree at $tip" && bad=1
    [ -z "$bad" ] || exit 1
    ;;
  *)
    echo "usage: leaks.sh staged | message <file> | range <a>..<b>" >&2
    exit 2
    ;;
esac
