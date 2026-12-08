// The printers extension as a stdio MCP server. Printers come from ~/.config/bambu (or
// $PRINTERS_CONFIG) and from add_printer (printers.json in its folder); PRINTERS_SIM=on runs
// simulated ones instead. A print shows on the iPhone as a Live Activity through the core
// ($SWITCH_URL, else this machine's, as $SWITCH_TOKEN).
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio"
import { Effect, Layer } from "effect"
import { AppEvents, Models, OUTBOX_FILE, serve } from "switch-ext-kit"

import { Printers, printersApp } from "./app.ts"
import { coreActivities } from "./live.ts"

await Effect.runPromise(
  Effect.scoped(Effect.flatten(serve(printersApp, new StdioServerTransport()))).pipe(
    Effect.provide(
      Layer.provideMerge(
        Printers.layer({
          activities: coreActivities(
            process.env.SWITCH_URL ?? "http://127.0.0.1:4871",
            process.env.SWITCH_TOKEN,
          ),
        }),
        Layer.provideMerge(Models.layer, AppEvents.layer(printersApp, OUTBOX_FILE)),
      ),
    ),
  ),
)
process.exit(0)
