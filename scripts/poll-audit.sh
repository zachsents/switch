#!/bin/sh
# Every clock loop in the extensions installed on each machine, as they run there (not as the repo
# has them): one table per machine of extension, file:line, what loops, its kind (gap-filler,
# periodic, timer, or UNMARKED) and the reason its comment gives. Read-only on the machines: their
# installed packages are copied here once each, read with no-poll --table, and the copies removed.
#
#   sh scripts/poll-audit.sh [ssh-host…]   (default: this machine; name the others
#                                           by their ssh hosts)
# Run from a checkout of Switch (it uses packages/kit/bin/no-poll.ts).
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
lint="$here/packages/kit/bin/no-poll.ts"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
[ $# -gt 0 ] || set -- local
for host in "$@"; do
  dir="$work/$host"
  mkdir -p "$dir"
  # Each extension's own package (pkg/node_modules/<its package>), without its dependencies.
  list='for e in "$HOME"/.switch/extensions/*/; do n=$(basename "$e"); d=$(sed -n "s/^ *\"\\([^\"]*\\)\": \".*/\\1/p" "$e"pkg/package.json 2>/dev/null | grep -v "^dependencies$" | head -1); [ -n "$d" ] && [ -d "$e"pkg/node_modules/$d ] && printf "%s\t%s\n" "$n" "$e"pkg/node_modules/$d; done'
  if [ "$host" = local ]; then pairs=$(sh -c "$list"); else pairs=$(ssh -o BatchMode=yes "$host" "$list"); fi
  printf '%s\n' "$pairs" | while IFS="$(printf '\t')" read -r name pkg; do
    [ -n "$name" ] || continue
    mkdir -p "$dir/$name"
    if [ "$host" = local ]; then
      tar -C "$pkg" --exclude node_modules --exclude .venv -cf - . | tar -C "$dir/$name" -xf -
    else
      ssh -n -o BatchMode=yes "$host" "tar -C '$pkg' --exclude node_modules --exclude .venv -cf - ." | tar -C "$dir/$name" -xf -
    fi
  done
  echo "## $host"
  printf 'extension\tfile:line\twhat\tkind\treason\n'
  (cd "$dir" && bun "$lint" --table .) | awk -F '\t' 'BEGIN { OFS = "\t" } { split($1, p, "/"); ext = p[1]; sub(/^[^\/]*\//, "", $1); print ext, $1 ":" $2, $3, $4, $5 }' | sort
  echo
done
