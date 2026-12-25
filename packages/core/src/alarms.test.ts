// Dec 23 and 25: a laptop's own startup work rang the load alarm each time it booted, over readings
// that came once it linked, and what was heaviest there couldn't be read: its tools weren't listed yet.
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Sessions } from "@switch/agent"
import { seedAlarms } from "@switch/autonomy"
import { Brain, defineEvent, defineRead, EventId, MachineReported } from "@switch/brain"
import { Gateway } from "@switch/gateway"
import { Models } from "@switch/models"
import { Effect, Layer, Schema } from "effect"

import { alarmsWorker } from "./alarms.ts"
import { brainParts } from "./server.ts"

const T0 = 1_800_000_000_000
const Vitals = defineEvent("macos.vitals", 1, Schema.Record(Schema.String, Schema.Unknown))

/** A reading `s` seconds in, at `load5` over five minutes. */
interface Read {
  readonly s: number
  readonly load5: number
  readonly diskFreeGb?: number
  readonly swapGrowthGbPerHour?: number
  readonly pressure?: string
}
// The same burst as the readings had it, each time.
const DEC_23: readonly Read[] = [
  { s: 0, load5: 39.1 },
  { s: 60, load5: 40.4 },
  { s: 120, load5: 34.3 },
  { s: 180, load5: 28.5 },
  { s: 371, load5: 17.9 },
]
const DEC_25: readonly Read[] = [
  { s: 0, load5: 33.6 },
  { s: 180, load5: 26.9 },
  { s: 300, load5: 19.4 },
  { s: 600, load5: 8.8 },
]
const LOW_DISK = 4

const none = () => []
const nothing = async () => await Promise.resolve(null)
const failed = async () => await Promise.resolve({ content: [], isError: true })
/** The rest of a gateway, which alarms don't call. */
const UNUSED = {
  tools: none,
  sources: [],
  widgets: none,
  needs: none,
  pictureReaders: none,
  able: () => "",
  callApproved: failed,
  callAs: failed,
  linked: async () => await Promise.resolve(true),
  toolAt: () => null,
  view: nothing,
  jot: nothing,
}

const raisedRead = defineRead("test/alarms/raised", (db) =>
  db
    .query<{ payload: string }, []>(
      "SELECT payload FROM events WHERE type = 'surprise.raised' ORDER BY seq",
    )
    .all()
    .map((r) => r.payload),
)

/**
 * The alarms rung over `reads`, all come at once, then a reading low on disk, which rings at once:
 * readings are taken in turn, so by then the ones before are done.
 */
const rungOver = async (reads: readonly Read[]) => {
  const dir = mkdtempSync(path.join(tmpdir(), "alarms-"))
  let listed = false
  const layers = alarmsWorker.pipe(
    Layer.provide([
      Layer.mock(Sessions, {
        woken: () => false,
        answering: () => false,
        delegation: async () => await Promise.resolve(new Response()),
        kick: () => Effect.void,
      }),
      // As one just linked: its readings are in before its tools are listed.
      Layer.mock(Gateway, {
        ...UNUSED,
        reach: async () => {
          listed = true
          await Promise.resolve()
        },
        call: async (name) => {
          const owners = [
            {
              owner: "indexer",
              cpuPct: 88,
              memoryMb: 100,
              processes: 1,
              heaviest: { pid: 7, command: `indexer of ${name}` },
            },
          ]
          return await Promise.resolve(
            listed
              ? { content: [], structuredContent: { owners } }
              : { content: [{ type: "text", text: "No app" }], isError: true },
          )
        },
      }),
    ]),
    Layer.provideMerge(Layer.mock(Models, { keyed: Effect.succeed(false) })),
    Layer.provideMerge(
      Brain.layer({
        path: path.join(dir, "brain.db"),
        events: [...brainParts.flatMap((p) => p.events), Vitals],
        projections: brainParts.flatMap((p) => p.projections),
        commands: brainParts.flatMap((p) => p.commands),
      }),
    ),
  )
  const last = (reads.at(-1)?.s ?? 0) + 60
  try {
    return await Effect.runPromise(
      Effect.gen(function* reading() {
        const brain = yield* Brain
        yield* seedAlarms
        yield* brain.ingest([
          {
            id: EventId.make("machine"),
            type: MachineReported.type,
            source: "test",
            payload: { machine: "laptop", os: "macos", provides: ["macos"] },
          },
        ])
        // It reads on from where the log stands as it starts.
        yield* Effect.sleep(300)
        yield* brain.ingest(
          [...reads, { s: last, load5: 1, diskFreeGb: LOW_DISK }].map(({ s, ...r }) => ({
            id: EventId.make(`vitals:${String(s)}`),
            type: Vitals.type,
            source: "macos-laptop",
            time: T0 + s * 1000,
            payload: { machine: "laptop", cores: 10, pressure: "normal", diskFreeGb: 60, ...r },
          })),
        )
        for (;;) {
          const raised = yield* brain.read(raisedRead)
          if (raised.some((r) => r.includes("wake-rule-low-disk"))) {
            return raised
          }
          yield* Effect.sleep(20)
        }
      }).pipe(Effect.provide(layers), Effect.scoped),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const loads = (raised: readonly string[]) =>
  raised.filter((r) => r.includes("wake-rule-load-over-cores")).length

test("a machine's startup burst rings no load alarm, and low disk rings on its first reading", async () => {
  for (const raised of await Promise.all([DEC_23, DEC_25].map(rungOver))) {
    expect(loads(raised)).toBe(0)
    expect(raised).toHaveLength(1)
    expect(raised.join("")).toContain("indexer of macos-laptop_load")
  }
})

test("a load that stays past its line for five minutes rings, once", async () => {
  const raised = await rungOver([0, 300, 600, 900].map((s) => ({ s, load5: 40 })))
  expect(loads(raised)).toBe(1)
})

test("a dip under the line, or hours asleep, starts the five minutes over", async () => {
  const dipped = [
    { s: 0, load5: 40 },
    { s: 240, load5: 29 },
    { s: 300, load5: 40 },
  ]
  expect(loads(await rungOver(dipped))).toBe(0)
  const slept = [
    { s: 0, load5: 40 },
    { s: 7200, load5: 40 },
  ]
  expect(loads(await rungOver(slept))).toBe(0)
})

test("swap and memory pressure ring on their first reading", async () => {
  const raised = await rungOver([
    { s: 0, load5: 1, swapGrowthGbPerHour: 16 },
    { s: 60, load5: 1, pressure: "critical" },
  ])
  expect(raised.join("")).toContain("wake-rule-swap-storm")
  expect(raised.join("")).toContain("wake-rule-memory-critical")
})
