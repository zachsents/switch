# mover-quotes

Live mover prices from [GoShare](https://goshare.co) and [Lugg](https://lugg.com) for a pickup and drop-off, side by side and cheapest first: `quote` and `status`. Read-only: nothing is booked, no account is used and no contact details are entered. A [Switch](https://switch.ax) extension: a Python MCP server (`sbmcp.py`) that Switch runs through [switch-ext-kit](../../packages/kit)'s shim.

- Lugg comes from Lugg's own GraphQL API, as its estimate page asks it (`lugg.py`). Lugg's price doesn't change by day: it's given at a set labor time (`labor_minutes`), else as Lugg's own low estimate, with the range most customers pay.
- GoShare runs its booking page's own pricing in a background tab of the user's browser (`goshare_page.js`, through [switch-ext-browser](../browser)'s tools, which must be installed), so its price is the upfront one its checkout shows for that date and time, for every vehicle it offers for the load, driver only and with a helper.

Once a day it prices a route of public places in Los Angeles on both (another in `config.json` in its home: `{"check": {"pickup", "dropoff", "items", "time"}}`), so a change on either site shows as `failing` in its heartbeat. One failed check is only `missed`: that service is checked again five minutes later and is `failing` if that fails too, then checked every two hours until it prices again. A real quote that prices it clears it at once.

## Install

Ask Switch's agent to install `github:zachsents/switch` with path `extensions/mover-quotes`.
