// The hosts extension as a stdio MCP server, on every machine: its tools, and the watch on its jobs.
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio"
import { BunRuntime } from "@effect/platform-bun"
import { AppEvents, Models, OUTBOX_FILE, serve } from "switch-ext-kit"
import { Effect, Layer } from "effect"

import { hostsApp, watch } from "./app.ts"

BunRuntime.runMain(
  Effect.scoped(
    Effect.gen(function* serving() {
      const done = yield* serve(hostsApp, new StdioServerTransport())
      yield* Effect.forkScoped(watch)
      yield* done
    }),
  ).pipe(
    Effect.provide(Layer.merge(AppEvents.layer(hostsApp, OUTBOX_FILE), Models.layer)),
    // Its host has gone, and waits for this process to end: what waits for a job it follows would hold it.
    Effect.andThen(
      Effect.sync(() => {
        process.exit(0)
      }),
    ),
  ),
)
