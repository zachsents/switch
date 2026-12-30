// What the AI gateway takes, so a run that eats its credits is trouble the day it starts, not a
// receipt weeks later. Only the gateway sees all of it: most is spent outside the core, by an eval,
// a replay or a project's own server on the same account (in Dec 2026, three quarters of it).
// - Its account's spend to date is read every EVERY_MS and kept as `gateway.spent` each KEEP_MS.
// - Past the `gateway.daily` dial in 24 hours, it's a surprise in the `trouble.space` dial's space
//   (trouble.ts), once until it's back under. It never stops a call: the gates and tags run on it.
import type { Database } from "bun:sqlite"
import {
  dialNumber,
  openSurprises,
  resolveSurprise,
  troubledWith,
  troubleSpace,
} from "@switch/autonomy"
import { Sessions } from "@switch/agent"
import { Brain, defineEvent, defineRead, EventId } from "@switch/brain"
import { gatewayCredits, Models } from "@switch/models"
import { Effect, Layer, Schema } from "effect"

import { threadOf } from "./context.ts"

const HOUR = 60 * 60_000
const DAY = 24 * HOUR
const EVERY_MS = 10 * 60_000
const KEEP_MS = HOUR
const SPEND = "gateway:spend"

/** The account's spend to date and what's left, in dollars. */
export const GatewaySpent = defineEvent(
  "gateway.spent",
  1,
  Schema.Struct({ used: Schema.Number, balance: Schema.Number }),
)

export const gatewaySpendConfig = { events: [GatewaySpent], projections: [], commands: [] }

interface Reading {
  readonly time: number
  readonly used: number
}

/** The readings of the last 24 hours, oldest first, with the line and whether it's past it already. */
const readingsRead = defineRead("core/gateway-spend/readings", (db: Database, now: number) => ({
  kept: db
    .query<Reading, [number]>(
      `SELECT time, json_extract(payload, '$.used') AS used FROM events INDEXED BY events_time_type
       WHERE time >= ? AND type = 'gateway.spent' ORDER BY time`,
    )
    .all(now - DAY),
  line: dialNumber(db, "gateway.daily"),
  open: openSurprises(db).some((s) => s.id === SPEND),
  space: troubleSpace(db),
}))

/** What was spent since the oldest of `kept`, and in the last hour or so. */
export const spentOf = (kept: readonly Reading[], used: number, now: number) => {
  const [first] = kept
  const lately = kept.findLast((r) => now - r.time >= HOUR) ?? first
  return {
    day: first === undefined ? 0 : Math.max(0, used - first.used),
    hour: lately === undefined ? 0 : Math.max(0, used - lately.used),
  }
}

const usd = (n: number) => `$${n.toFixed(2)}`

export const gatewaySpendWatch = Layer.effectDiscard(
  Effect.gen(function* watching() {
    const brain = yield* Brain
    const models = yield* Models
    const sessions = yield* Sessions

    const look = Effect.gen(function* looking() {
      if (!(yield* models.keyed)) {
        return
      }
      const { used, balance } = yield* gatewayCredits
      const now = Date.now()
      const { kept, line, open, space } = yield* brain.read(readingsRead, now)
      const last = kept.at(-1)
      if (last === undefined || now - last.time >= KEEP_MS) {
        yield* brain.ingest([
          {
            id: EventId.make(`gateway.spent:${crypto.randomUUID()}`),
            type: GatewaySpent.type,
            source: "core",
            payload: { used, balance },
          },
        ])
      }
      const { day, hour } = spentOf(kept, used, now)
      if (day < line) {
        if (open) {
          yield* resolveSurprise(SPEND)
        }
        return
      }
      if (!open) {
        yield* troubledWith(
          {
            id: SPEND,
            space,
            thread: null,
            kind: "other",
            text: `The AI gateway took ${usd(day)} in the last 24 hours (${usd(hour)} of it in the last hour or so), past the ${usd(line)} line; ${usd(balance)} is left. Find what's calling: \`vercel ai-gateway requests --since 24h --json\` has each call's model, key, project, time and cost. The core's own are the decision model's, embeddings and pictures; any other model is an eval, a replay or a project. Stop what no one needs, and move what a subscription can run onto it.`,
          },
          { threadOf, kick: sessions.kick },
        )
      }
    })

    yield* Effect.forkScoped(
      Effect.andThen(
        Effect.sleep("3 minutes"),
        // periodic: the gateway tells no one what it takes; its total is only there to be read
        Effect.forever(
          Effect.andThen(
            Effect.ignore(look, { log: "Warn", message: "The gateway's spend couldn't be read" }),
            Effect.sleep(`${EVERY_MS} millis`),
          ),
        ),
      ),
    )
  }),
)
