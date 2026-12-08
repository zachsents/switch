// Reflection's measures (autonomy's measures.ts) read in a child of the core: `switch measure
// <brain>` opens the brain read-only and prints them. A second or more of reading on a busy brain,
// which the core's thread can't give. `switch measure <brain> regressions` prints the speed that
// regressed and the work left unsaved on a machine past a day, as JSON, which the regressions watch
// raises as trouble, each starting a task to fix it.
import { Database } from "bun:sqlite"
import { yielding, Sessions } from "@switch/agent"
import { openSurprises, raise, resolveSurprise } from "@switch/autonomy"
import { measures, regressions, unsaved } from "@switch/autonomy/measures"
import type { Regression } from "@switch/autonomy/measures"
import { Brain, defineRead, HOME, ThreadId } from "@switch/brain"
import { Effect, Layer, Option, Schema } from "effect"
import { self } from "./self.ts"

/** This build run again: the compiled `switch`, else bun on its main.ts. */

/** `switch measure <brain> [regressions]`. */
export const measure = ([brain = "", what = ""]: readonly string[]) => {
  const db = new Database(brain, { readonly: true })
  process.stdout.write(
    what === "regressions"
      ? JSON.stringify([...regressions(db, Date.now()), ...unsaved(db, Date.now())])
      : measures(db, Date.now()),
  )
  db.close()
}

/** What `switch measure` printed, from a child that gives way to the core. */
const child = (args: readonly string[]) =>
  Effect.tryPromise(async () => {
    const proc = Bun.spawn(yielding([...self, "measure", ...args]), {
      stdout: "pipe",
      stderr: "pipe",
    })
    const [out, said] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    if ((await proc.exited) !== 0) {
      throw new Error(`Measures failed: ${said.trim().split("\n").at(-1) ?? ""}`)
    }
    return out
  })

/** The measures now. */
export const measured = (brain: string) => child([brain])

const decodeRegressions = Schema.decodeUnknownOption(
  Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, text: Schema.String })),
)
const parse: (json: string) => unknown = JSON.parse

/** What the watch raises: speed that regressed, and work left unsaved on a machine. */
const PREFIXES = ["regressed:", "unsaved:"]
/** How often it looks, the first a few minutes after start. */
const EVERY = "5 minutes"
const FIRST = "3 minutes"

const openRead = defineRead("core/measure/open", (db) =>
  openSurprises(db).filter((s) => PREFIXES.some((p) => s.id.startsWith(p))),
)

/**
 * A regression newly found: trouble in Switch (never dismissed, closed once it's fast again), and a
 * task of its own to fix it, which hears the surprise, never the user's chat or queue.
 */
const raised = (r: Regression) =>
  Effect.gen(function* raising() {
    const sessions = yield* Sessions
    const thread = ThreadId.make(`${r.id.replace(":", "-")}-${Date.now().toString(36)}`)
    const fresh = yield* raise({ id: r.id, space: HOME, thread, kind: "broken", text: r.text })
    if (fresh) {
      // No host now: it waits, and starts once one can.
      yield* sessions.send(thread, r.text, { title: r.title }).pipe(
        Effect.asVoid,
        Effect.catchTag("NoHost", () => Effect.void),
      )
    }
  })

/** Every few minutes: speed that regressed raised, and what's fast again resolved. */
export const regressionsWatch = (brainPath: string) =>
  Layer.effectDiscard(
    Effect.gen(function* watching() {
      const brain = yield* Brain
      const look = Effect.gen(function* looking() {
        const out = yield* child([brainPath, "regressions"])
        const found = yield* Effect.try(() => Option.getOrThrow(decodeRegressions(parse(out))))
        for (const r of found) {
          yield* raised(r)
        }
        const ids = new Set(found.map((r) => r.id))
        for (const s of yield* brain.read(openRead)) {
          if (!ids.has(s.id)) {
            yield* resolveSurprise(s.id)
          }
        }
      })
      yield* Effect.forkScoped(
        Effect.andThen(
          Effect.sleep(FIRST),
          // periodic: a sample over time windows (speed against its baseline, work unsaved past a
          // day), read in a child; what changes it is time as much as any event.
          Effect.forever(
            Effect.andThen(
              Effect.ignore(look, { log: "Warn", message: "Regressions couldn't be read" }),
              Effect.sleep(EVERY),
            ),
          ),
        ),
      )
    }),
  )
