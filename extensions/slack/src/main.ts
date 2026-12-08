// The Slack extension as a stdio MCP server, its watch beside it.
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio"
import { Effect, Layer } from "effect"
import { AppEvents, Models, OUTBOX_FILE, serve } from "switch-ext-kit"

import { slackApp } from "./app.ts"
import { Watch } from "./watch.ts"

await Effect.runPromise(
  Effect.scoped(Effect.flatten(serve(slackApp, new StdioServerTransport()))).pipe(
    Effect.provide(
      Layer.provideMerge(
        Watch.layer,
        Layer.provideMerge(Models.layer, AppEvents.layer(slackApp, OUTBOX_FILE)),
      ),
    ),
  ),
)
process.exit(0)
