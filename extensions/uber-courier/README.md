# uber-courier

Uber couriers in the user's own browser: `quote`, `stage`, `confirm`, `track`, `wait`, `discard` and `status`. A [Switch](https://switch.ax) extension: a Python MCP server (`sbmcp.py`) that Switch runs through [switch-ext-kit](../../packages/kit)'s shim. It drives the user's browser through [switch-ext-browser](../browser)'s tools (`browser.py`), which must be installed.

`confirm` books and speaks for the user; `stage` answers the approval to put up. Its `uber_courier` events are what a
shop's orders follow. It notifies the user on their phone of a courier's driver.

## Setup

A `session` connection to Uber, in the browser. `config.json` in the extension's home:

```json
{"uber": {"pickup": {"address": "1 Main St, Springfield, CO 80000", "unit": "", "phone": "555-555-0100"},
           "note": "", "zone": "America/Denver", "near": [39.7, -105.0]}}
```

The pickup every courier leaves from, the first words of each drop-off `note`, the time `zone`, and `near` [lat, lng]
to bias address search.

`"related": {"tool": "<app>_<tool>"}` names a shop's order lookup (it takes `{code}` and answers `{found, related:
[{code, customer, status, why}]}`). When a courier's ref names an order code, `stage` asks it for that customer's other
open orders and puts them on the same courier (`orders`, with `orders_added` and why); the approval lists them, and
`exclude` leaves one off. Without it, only the `orders` the caller names ride along.

## Install

Ask Switch's agent to install `github:zachsents/switch` with path `extensions/uber-courier`.
