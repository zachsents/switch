# solidcraft

[SolidCraft](https://solidcraft.io), the open-source parametric CAD app, as a Switch extension. It runs
SolidCraft's own MCP server (`solidcraft-cli mcp --headless --all-tools`) as a child and serves its
tools under their own names and schemas, so a turn can sketch, model, measure, export and save
`.sc` designs a person opens in the SolidCraft app.

- **Where:** a machine that's always on (`needs: always-on`), with SolidCraft installed
  (`brew install --cask solidcraft`), `solidcraft-cli` on `PATH`, `uvx` (it runs `uvx solidcraft`),
  or `SOLIDCRAFT_CLI` set.
- **Files:** only in the folders `solidcraft_folders` lists (`folders.json` here; `~/SolidCraft` by
  default). Changing them starts a new session, closing the open design.
- **Session:** one headless design session, shared by every turn. It starts again on the next call
  if it stops.
- **Heartbeat:** every 5 minutes, SolidCraft's version, or what's wrong.
