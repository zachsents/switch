# ebay

What a model sold for on eBay, by condition, with a chart if asked (`comps`), and its cheapest live listings
(`listings`). Read-only. A [Switch](https://switch.ax) extension: a Python MCP server (`sbmcp.py`) that Switch runs through [switch-ext-kit](../../packages/kit)'s shim. It drives the user's browser through [switch-ext-browser](../browser)'s tools (`browser.py`), which must be installed.

`run.sh` makes a venv in the extension's home with matplotlib (for the chart) the first time it starts: with `uv` if it's
found (PATH, `~/.local/bin`, Homebrew), which needs no python3-venv or pip, else `python3 -m venv`. It runs on any
always-on machine, macOS or Linux; the browser it drives is reached through Switch, wherever that runs. Charts are kept in
the extension's `home/files/`. Human checks are never solved: the tool says so and a `need` asks the user.

## Install

Ask Switch's agent to install `github:zachsents/switch` with path `extensions/ebay`.
