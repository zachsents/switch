// A watch's wake carries the files its events name: a print's first-layer frame reaches the turn as an
// image it sees, with no call of its own. A job's milestones and progress ask no model where they go.
import { Database } from "bun:sqlite"
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { ThreadOpened } from "@switch/agent"
import { expectationWorker } from "@switch/autonomy"
import { Blobs, Brain, defineEvent, EventId, HOME, ThreadId } from "@switch/brain"
import type { Incoming, StoredEvent } from "@switch/brain"
import { Effect, Layer, Schema } from "effect"

import { attached } from "./attached.ts"
import { line } from "./context.ts"
import { brainParts } from "./server.ts"

const dir = mkdtempSync(path.join(tmpdir(), "wake-files-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const WORK = ThreadId.make("task-print")
const incoming = (id: string, type: string, payload: unknown): Incoming => ({
  id: EventId.make(id),
  type,
  source: type.startsWith("printers.") ? "printers" : "test",
  payload,
})
const milestone = (what: string, more: object = {}) =>
  incoming(`milestone:${what}`, "printers.milestone", {
    printer: "p1s",
    what,
    file: "plate",
    job: "p1s-1",
    ...more,
  })

const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
)

const match = (what: unknown) => [
  { field: "type", op: "==", value: "printers.milestone" },
  { field: "payload.printer", op: "==", value: "p1s" },
  { field: "payload.file", op: "==", value: "plate" },
  what,
]
const stored = (type: string): StoredEvent => ({
  seq: 1,
  id: EventId.make("e"),
  time: 0,
  v: 1,
  type,
  source: "printers",
  payload: { printer: "p1s", what: "finished" },
})
const decodeWait = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      note: Schema.String,
      images: Schema.optional(
        Schema.Array(Schema.Struct({ path: Schema.String, type: Schema.String })),
      ),
    }),
  ),
)

test("a first layer's frame rides its wake as an image, and the watch ends with the print", async () => {
  const file = path.join(dir, "brain.db")
  const layer = Layer.mergeAll(
    Brain.layer({
      path: file,
      events: [
        ...brainParts.flatMap((p) => p.events),
        defineEvent("printers.milestone", 1, Schema.Unknown),
        defineEvent("printers.job_progress", 1, Schema.Unknown),
      ],
      projections: brainParts.flatMap((p) => p.projections),
      commands: brainParts.flatMap((p) => p.commands),
    }),
    Blobs.layer({ dir: path.join(dir, "blobs") }),
  )
  const query = <T>(sql: string) => {
    const db = new Database(file, { readonly: true })
    try {
      return db.query<T, []>(sql).all()
    } finally {
      db.close()
    }
  }
  const waits = () =>
    query<{ payload: string }>(
      "SELECT payload FROM events WHERE type = 'thread.waiting' ORDER BY seq",
    ).map((r) => decodeWait(r.payload))
  const until = (done: () => boolean, tries = 120): Effect.Effect<void> =>
    Effect.suspend(() =>
      done() || tries === 0
        ? Effect.void
        : Effect.andThen(Effect.sleep(100), until(done, tries - 1)),
    )
  await Effect.runPromise(
    Effect.gen(function* working() {
      const brain = yield* Brain
      const blobs = yield* Blobs
      yield* Effect.forkScoped(
        expectationWorker({
          threadOf: () => WORK,
          kick: () => Effect.void,
          attached: (files) => attached(blobs, files),
        }),
      )
      yield* Effect.sleep(300)
      const shot = path.join(dir, "frame.png")
      writeFileSync(shot, PIXEL)
      const { hash } = yield* blobs.put(Bun.file(shot).stream())
      yield* brain.ingest([
        incoming("open", ThreadOpened.type, {
          thread: WORK,
          parent: null,
          title: "print",
          cwd: dir,
          model: "heavy",
          permissions: { tools: [], mode: "dontAsk", delegate: false },
        }),
        incoming("set", "expectation.set", {
          id: "print-p1s",
          space: HOME,
          thread: WORK,
          what: "Judge the first layer",
          otherwise: "",
          when: {
            from: "events",
            where: match({ field: "payload.what", op: "!=", value: "started" }),
          },
        }),
      ])
      yield* brain.ingest([milestone("started")])
      yield* brain.ingest([
        incoming("progress", "printers.job_progress", {
          printer: "p1s",
          file: "plate",
          percent: 5,
        }),
      ])
      yield* Effect.sleep(4000)
      expect(waits()).toEqual([])
      yield* brain.ingest([
        milestone("first_layer", {
          attachments: [
            { blob: `sha256:${hash}`, name: "p1s.png", type: "image/png", size: PIXEL.length },
            { blob: "not a blob", name: "x", type: "image/png", size: 1 },
          ],
        }),
      ])
      yield* until(() => waits().length > 0)
      const [wake] = waits()
      expect(wake?.note).toContain("Judge the first layer")
      expect(wake?.note).toContain("Attached:")
      expect(wake?.images).toHaveLength(1)
      // The same record again wakes nothing.
      yield* brain.ingest([milestone("first_layer")])
      yield* Effect.sleep(4000)
      expect(waits()).toHaveLength(1)
    }).pipe(Effect.provide(layer), Effect.scoped),
  )
}, 40_000)

test("a job's progress and milestones have no line, so nothing asks a model where they go", () => {
  expect(line(stored("printers.job_progress"))).toBeNull()
  expect(line(stored("printers.milestone"))).toBeNull()
  expect(line(stored("printers.job_finished"))).not.toBeNull()
})
