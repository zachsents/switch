#!/bin/sh
# Starts the server with matplotlib (comps' chart), which lives in a venv of its own in the extension's home: made the
# first time, and made again when it stops importing. uv makes it where it's found (it needs no python3-venv or pip,
# which a bare Linux like Debian's lacks), else python3's own venv. Either says what it does on stderr, the log;
# stdout stays MCP's.
cd "$(dirname "$0")"
V="${SB_HOME:-$PWD/home}/venv"
if ! "$V/bin/python" -c 'import matplotlib' >/dev/null 2>&1; then
  UV="$(command -v uv || true)"
  for p in "$HOME/.local/bin/uv" /opt/homebrew/bin/uv /usr/local/bin/uv; do
    [ -z "$UV" ] && [ -x "$p" ] && UV="$p"
  done
  if [ -n "$UV" ]; then
    "$UV" venv --quiet --clear --python "$(command -v python3)" "$V" 1>&2 &&
      "$UV" pip install --quiet --python "$V/bin/python" 'matplotlib>=3.8,<4' 1>&2
  else
    python3 -m venv --clear "$V" 1>&2 && "$V/bin/pip" install --quiet --disable-pip-version-check 'matplotlib>=3.8,<4' 1>&2
  fi
fi
[ -x "$V/bin/python" ] && exec "$V/bin/python" -u main.py
exec python3 -u main.py
