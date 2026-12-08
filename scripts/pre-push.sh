#!/bin/sh
# Git's pre-push hook for every checkout of Switch: a change lands on main in the repository deploys
# come from (`~/.switch/repo.git`, whose hook ships it), and the public repository receives only
# scripts/publish.sh's one commit of a live main. Any other push to the public one is refused (Dec 8:
# two tasks working in a clone of it pushed their change there, where nothing deploys it).
#   cp scripts/pre-push.sh "$(git rev-parse --git-common-dir)/hooks/pre-push"
[ "${SWITCH_PUBLISHING:-}" = 1 ] && exit 0
url=$2
script=$(git show HEAD:scripts/publish.sh 2>/dev/null || git show main:scripts/publish.sh 2>/dev/null)
public=${SWITCH_PUBLIC:-$(printf '%s\n' "$script" | sed -n 's/^public=\${SWITCH_PUBLIC:-\(.*\)}$/\1/p')}
[ -n "$public" ] || exit 0
plain() { printf '%s' "$1" | sed -E 's#^[a-z+]+://##; s#^[^@/]*@##; s#^([^/:]+):#\1/#; s#\.git/?$##; s#/$##'; }
[ "$(plain "$url")" = "$(plain "$public")" ] || exit 0
cat >&2 <<MSG
Refused: $url is Switch's public repository, which only scripts/publish.sh writes to.
Land the change on main in the repository deploys come from instead (~/.switch/repo.git, or a
checkout whose remote is it); its hook ships it, and publish.sh carries it here once it's live.
MSG
exit 1
