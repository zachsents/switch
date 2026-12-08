// Contacts as a stdio MCP server: `bun src/main.ts`. With a word, a one-off that needs no models:
//   push [apple|google] [--account <a>] [--dry]  send what changed (backs a book up first)
//   backup                       every address book to <dir>/contacts-backup/<date>/
//   undo <batch>
// Importing decides with the host's models: the `import` tool.
import { Models, serveStdio } from "switch-ext-kit"
import { Effect, Layer } from "effect"

import { contactsApp } from "./app.ts"
import { APPLE, backup, push, pushGoogle } from "./push.ts"
import { background } from "./run.ts"
import { batchId, logLayer, moveLegacy } from "./store.ts"
import { undo } from "./undo.ts"

const services = Layer.mergeAll(logLayer(), Models.layer)

const say = (x: unknown) =>
  Effect.sync(() => {
    process.stdout.write(`${JSON.stringify(x, null, 1)}\n`)
  })

const cli = (word: string, args: readonly string[]) =>
  Effect.gen(function* running() {
    if (word === "backup") {
      yield* say(yield* backup)
    } else if (word === "push") {
      const dry = args.includes("--dry")
      const only = args.find((a) => a === "apple" || a === "google")
      const at = args.indexOf("--account")
      const account = at === -1 ? undefined : args[at + 1]
      if (only !== "google" && account === undefined) {
        yield* say(yield* push(APPLE, batchId("push-apple"), undefined, dry))
      }
      if (only !== "apple") {
        for (const report of yield* pushGoogle(account, dry)) {
          yield* say(report)
        }
      }
    } else if (word === "undo") {
      yield* say(yield* undo(args[0] ?? ""))
    } else {
      yield* Effect.fail(new Error(`Unknown command ${word}`))
    }
  })

moveLegacy()
const word = process.argv.at(2)
if (word === undefined) {
  await serveStdio(contactsApp, Layer.provideMerge(background, services))
} else {
  await Effect.runPromise(
    cli(word, process.argv.slice(3)).pipe(Effect.provide(logLayer()), Effect.scoped),
  )
  process.exit(0)
}
