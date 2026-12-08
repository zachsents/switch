#!/bin/sh
# Starts the server with matplotlib (comps' chart), which lives in a venv of its own in the extension's home: made the
# first time, and made again when it stops importing. uv makes it where it's found (it needs no python3-venv or pip,
# which a bare Linux like Debian's lacks); else python3's own venv; else (no uv, no venv, and no root to add them) uv is
# fetched into the extension's home, once, and used. If none works the server still starts, without the chart (comps says
# so). Each says what it does on stderr, the log; stdout stays MCP's.
cd "$(dirname "$0")"
H="${SB_HOME:-$PWD/home}"
V="$H/venv"
DEPS='matplotlib>=3.8,<4'
with_uv() {
  "$1" venv --quiet --clear --python "$(command -v python3)" "$V" 1>&2 &&
    "$1" pip install --quiet --python "$V/bin/python" "$DEPS" 1>&2
}
if ! "$V/bin/python" -c 'import matplotlib' >/dev/null 2>&1; then
  UV="$(command -v uv || true)"
  for p in "$HOME/.local/bin/uv" /opt/homebrew/bin/uv /usr/local/bin/uv "$H/uv/uv"; do
    [ -z "$UV" ] && [ -x "$p" ] && UV="$p"
  done
  if [ -n "$UV" ]; then
    with_uv "$UV"
  elif python3 -m venv --clear "$V" 1>&2 && "$V/bin/pip" install --quiet --disable-pip-version-check "$DEPS" 1>&2; then
    :
  else
    echo "run.sh: no uv and python3 -m venv failed; fetching uv into $H/uv" 1>&2
    rm -rf "$V"
    mkdir -p "$H/uv" &&
      { curl -fsSL https://astral.sh/uv/install.sh || wget -qO- https://astral.sh/uv/install.sh; } 2>/dev/null |
      env UV_INSTALL_DIR="$H/uv" UV_NO_MODIFY_PATH=1 INSTALLER_NO_MODIFY_PATH=1 sh 1>&2 &&
      with_uv "$H/uv/uv" ||
      echo "run.sh: matplotlib could not be installed; starting without the chart" 1>&2
  fi
fi
[ -x "$V/bin/python" ] && exec "$V/bin/python" -u main.py
exec python3 -u main.py
