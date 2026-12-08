// SolidCraft's MCP server, served as a Switch extension on stdio. Its folders are in folders.json here.
import { serveStdio } from "switch-ext-kit"

import { beating, serverArgs, solidcraftApp } from "./app.ts"
import { locate, Upstream } from "./upstream.ts"

const command = locate()
const MISSING =
  "SolidCraft isn't installed here: install the app (brew install --cask solidcraft) or uv, or set SOLIDCRAFT_CLI"

let upstream: Upstream | null = null
let failing = MISSING
if (command !== null) {
  const started = new Upstream(command, serverArgs)
  try {
    await started.ready()
    upstream = started
  } catch (error) {
    failing = `SolidCraft didn't start: ${error instanceof Error ? error.message : String(error)}`
  }
}

await serveStdio(solidcraftApp(upstream), beating(upstream, failing))
