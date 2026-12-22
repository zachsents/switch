// The brain's one writer: its statements and commits, on the thread that holds the writing
// connection. In the core that's a thread of its own (`makeWriter`, `serveWrites`), so a write
// that waits on the disk holds that thread, not the core's event loop: Dec 19, 16:05, the core's
// thread sat 1.4 to 2.4 s in the kernel (D, folio_wait_bit_common, 66 to 118 of each stall's
// samples) inside one small insert, while another process wrote 191 MB/s to the same disk; 13:34
// to 13:54, 23 such stalls beside the deploy's swap backups. What a write decides stays on the
// core's thread as it was (`brain.ts`): its events are checked and redacted there, with the
// secrets it knows, before this thread stores them.
import { Database } from "bun:sqlite"
import { statSync } from "node:fs"

import { cost } from "./cost.ts"
import type { CommandDef, Draft, On, Projection, StoredEvent } from "./defs.ts"
import { writerPragmas } from "./file.ts"
import type { EventId } from "./ids.ts"
import { SLOW_READ_MS } from "./readers.ts"

/** An event checked and redacted, as it's stored. */
export interface Prepared {
  readonly id: EventId
  readonly time: number
  readonly type: string
  readonly v: number
  readonly source: string
  readonly encoded: unknown
  readonly json: string
}

/** A write's outcome: the events it stored (not those already in the log), and the head after. */
export interface Written {
  readonly stored: readonly StoredEvent[]
  readonly seq: number
}

/**
 * What a command decided, before its events are checked: a repeat's seq, why not, its drafts, or
 * `invalid`: a command there isn't, or a payload it can't read, which is Switch's code's to fix.
 */
export type Decided =
  | { readonly duplicate: number }
  | { readonly reject: string }
  | { readonly invalid: string }
  | { readonly events: readonly Draft[] }

/** The WAL's size now; 0 when it has none. */
const sizeOf = (path: string) => {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

/** A slow write's parts: its statements, then its commit (the WAL's write, and the sync of its
 * header when the WAL starts over), with what the process waited on meanwhile. */
const slowWriteParts = (
  at: {
    readonly t0: number
    readonly statementsDone: number
    readonly r0: NodeJS.ResourceUsage
    readonly wal: string
  },
  what: string,
) => {
  const ms = performance.now() - at.t0
  const statements = Math.max(0, at.statementsDone - at.t0)
  cost("writer/statements", 0, statements, statements)
  cost("writer/commit", 0, ms - statements, ms - statements)
  if (ms < SLOW_READ_MS) {
    return
  }
  const r = process.resourceUsage()
  console.warn(
    `slow brain write: ${Math.round(ms)} ms: ${what}: statements ${Math.round(statements)} ms, commit ${Math.round(ms - statements)} ms, ${r.majorPageFault - at.r0.majorPageFault} page faults, ${r.fsRead - at.r0.fsRead} reads, ${r.fsWrite - at.r0.fsWrite} writes, ${r.voluntaryContextSwitches - at.r0.voluntaryContextSwitches} waits, WAL ${sizeOf(at.wal)} bytes`,
  )
}

/** The writing connection's part of each write: a command's decision, and one transaction. */
export const writingOn = (
  db: Database,
  path: string,
  projections: readonly Projection[],
  commands: readonly CommandDef[],
) => {
  const handlers = new Map<string, On[]>()
  for (const o of projections.flatMap((p) => p.on)) {
    handlers.set(o.type, [...(handlers.get(o.type) ?? []), o])
  }
  const commandDefs = new Map(commands.map((c) => [c.type, c]))
  const insertEvent = db.query<{ seq: number }, [string, number, string, number, string, string]>(
    "INSERT INTO events (id, time, type, v, source, payload) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING RETURNING seq",
  )
  const headQuery = db.query<{ seq: number | null }, []>("SELECT max(seq) AS seq FROM events")
  const head = () => headQuery.get()?.seq ?? 0
  const findCommand = db.query<{ seq: number }, [string]>("SELECT seq FROM commands WHERE id = ?")
  const insertCommand = db.query("INSERT INTO commands (id, seq) VALUES (?, ?)")

  /** When the last write's statements were done, before its commit. */
  let statementsDone = 0
  // The one write: events (skipping ids already in the log), projections, receipt.
  const writing = db.transaction((events: readonly Prepared[], commandId: string | null) => {
    const stored: StoredEvent[] = []
    for (const e of events) {
      const row = insertEvent.get(e.id, e.time, e.type, e.v, e.source, e.json)
      if (row !== null) {
        const { id, time, type, v, source } = e
        const event: StoredEvent = { seq: row.seq, id, time, type, v, source, payload: e.encoded }
        for (const h of handlers.get(e.type) ?? []) {
          h.apply(db, event)
        }
        stored.push(event)
      }
    }
    const seq = stored.at(-1)?.seq ?? head()
    if (commandId !== null) {
      insertCommand.run(commandId, seq)
    }
    statementsDone = performance.now()
    return { stored, seq }
  })
  // One that holds its thread this long is logged, as a slow read is, with where its time went.
  const write = (events: readonly Prepared[], commandId: string | null): Written => {
    const r0 = process.resourceUsage()
    const t0 = performance.now()
    const out = writing(events, commandId)
    slowWriteParts(
      { t0, statementsDone, r0, wal: `${path}-wal` },
      `${events.length} events (${[...new Set(events.map((e) => e.type))].slice(0, 6).join(", ")})`,
    )
    return out
  }
  // Read in the writer's turn: nothing lands between it and the write of what it decided.
  const decide = (command: {
    readonly id: string
    readonly type: string
    readonly payload: unknown
  }): Decided => {
    const def = commandDefs.get(command.type)
    if (!def) {
      return { invalid: `Unknown command ${command.type}` }
    }
    const done = findCommand.get(command.id)
    if (done) {
      return { duplicate: done.seq }
    }
    return def.handle(db, command.payload)
  }
  return { write, decide }
}

type Ask =
  | { readonly kind: "open"; readonly path: string; readonly elsewhere: boolean }
  | {
      readonly kind: "write"
      readonly id: number
      readonly events: readonly Prepared[]
      readonly commandId: string | null
    }
  | {
      readonly kind: "decide"
      readonly id: number
      readonly command: { readonly id: string; readonly type: string; readonly payload: unknown }
    }

type Answer =
  | { readonly kind: "ready" }
  | { readonly kind: "done"; readonly id: number; readonly value: unknown }
  | { readonly kind: "failed"; readonly id: number; readonly message: string }

/** A writer thread's answer, to the core that started it. */
const answer = (a: Answer) => {
  postMessage(a)
}

/** Whether a writer's answer is a write's (`Written`). */
const isWritten = (v: unknown): v is Written =>
  typeof v === "object" && v !== null && "stored" in v && "seq" in v

/** Whether a writer's answer is a decision's (`Decided`). */
const isDecided = (v: unknown): v is Decided =>
  typeof v === "object" &&
  v !== null &&
  ("duplicate" in v || "reject" in v || "invalid" in v || "events" in v)

/**
 * The writer thread's loop (its entry calls it with every part of the brain, as the core has them):
 * opens the brain when told, then runs each write and decision it's asked for, one at a time.
 */
export const serveWrites = (parts: {
  readonly projections: readonly Projection[]
  readonly commands: readonly CommandDef[]
}) => {
  let writer: ReturnType<typeof writingOn> | null = null
  globalThis.addEventListener("message", (event: MessageEvent<Ask>) => {
    const ask = event.data
    if (ask.kind === "open") {
      const db = new Database(ask.path, { strict: true })
      writerPragmas(db, ask.elsewhere)
      writer = writingOn(db, ask.path, parts.projections, parts.commands)
      answer({ kind: "ready" })
      return
    }
    try {
      if (writer === null) {
        throw new Error("The writer has no brain open")
      }
      const value =
        ask.kind === "write" ? writer.write(ask.events, ask.commandId) : writer.decide(ask.command)
      answer({ kind: "done", id: ask.id, value })
    } catch (error) {
      answer({
        kind: "failed",
        id: ask.id,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  })
}

/** The core's side of its writer thread: each write and decision sent there, its answer awaited. */
export const makeWriter = (path: string, elsewhere: boolean, start: () => Worker) => {
  const pending = new Map<
    number,
    { readonly resolve: (v: unknown) => void; readonly reject: (e: Error) => void }
  >()
  let next = 0
  let closed = false
  let worker: Worker
  let ready: Promise<null>
  const launch = () => {
    const w = start()
    const opened = Promise.withResolvers<null>()
    w.addEventListener("message", (event: MessageEvent<Answer>) => {
      const a = event.data
      if (a.kind === "ready") {
        opened.resolve(null)
        return
      }
      const p = pending.get(a.id)
      pending.delete(a.id)
      if (a.kind === "done") {
        p?.resolve(a.value)
      } else {
        p?.reject(new Error(a.message))
      }
    })
    w.addEventListener("error", (event: ErrorEvent) => {
      opened.reject(new Error(`The brain's writer failed to start: ${event.message}`))
    })
    w.addEventListener("close", () => {
      // What it was asked and hadn't answered fails; its events' ids make a retry a no-op.
      for (const p of pending.values()) {
        p.reject(new Error("The brain's writer stopped"))
      }
      pending.clear()
      if (!closed) {
        console.warn("the brain's writer stopped; starting it again")
        launch()
      }
    })
    w.postMessage({ kind: "open", path, elsewhere } satisfies Ask)
    worker = w
    ready = opened.promise
  }
  launch()
  const ask = async <A>(make: (id: number) => Ask, is: (v: unknown) => v is A): Promise<A> => {
    if (closed) {
      throw new Error("The brain's writer is closed")
    }
    await ready
    next += 1
    const id = next
    const answered = Promise.withResolvers<unknown>()
    pending.set(id, answered)
    worker.postMessage(make(id))
    const value = await answered.promise
    if (!is(value)) {
      throw new Error("The brain's writer answered with something else")
    }
    return value
  }
  return {
    get ready() {
      return ready
    },
    write: async (events: readonly Prepared[], commandId: string | null) =>
      await ask((id) => ({ kind: "write", id, events, commandId }), isWritten),
    decide: async (command: {
      readonly id: string
      readonly type: string
      readonly payload: unknown
    }) => await ask((id) => ({ kind: "decide", id, command }), isDecided),
    close: () => {
      closed = true
      worker.terminate()
    },
  }
}
export type Writer = ReturnType<typeof makeWriter>
