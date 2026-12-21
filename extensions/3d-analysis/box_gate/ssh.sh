#!/bin/sh
# What sshd runs for each command that comes in with the extension's key (authorized_keys' command=): file transfers and
# the extension's own small calls go straight through, a login gets its shell, anything else goes through gate.py.
c=$SSH_ORIGINAL_COMMAND
case "$c" in
  "") exec /bin/bash -l ;;
  "BOXGATE=off "* | "rsync --server"* | "scp -"* | */sftp-server*) exec /bin/bash -c "$c" ;;
esac
command -v python3 >/dev/null && [ -r /opt/boxgate/gate.py ] || exec /bin/bash -c "$c"
exec python3 -I /opt/boxgate/gate.py ssh
