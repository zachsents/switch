// The core's reader threads: each a Worker with its own read-only connection to the brain's file,
// running the reads it's asked for by name (reads.ts), one at a time, while the core's event loop
// goes on. WAL lets them read beside the one writer: each read sees every commit made before it
// was asked. A read of cold pages holds its reader, never the core.
import { Database } from "bun:sqlite"

import { cost } from "./cost.ts"
import { readNames, runAsked } from "./reads.ts"
import type { Read } from "./reads.ts"

/** How often reads that waited in a queue are said: the worst of them, with a count. */
const ANSWER_EVERY_MS = 5000

/** A read that takes this long is logged, by name, wherever it ran. */
export const SLOW_READ_MS = Number(process.env.SWITCH_SLOW_READ_MS ?? 1000)

type Ask =
  | { readonly kind: "open"; readonly path: string }
  | {
      readonly kind: "read"
      readonly id: number
      readonly name: string
      readonly args: readonly unknown[]
    }

/** A read's answer, with the name of the read that made it. */
interface Done {
  readonly runMs: number
  readonly kind: "done"
  readonly id: number
  readonly name: string
  readonly value: unknown
}

interface DoneOf<A> extends Done {
  readonly value: A
}

type Answer =
  | { readonly kind: "ready"; readonly names: readonly string[] }
  | Done
  | {
      readonly kind: "failed"
      readonly id: number
      readonly message: string
      readonly stack: string | undefined
    }

/** Whether `done` is `read`'s answer: only `read.run` makes an answer under its name. */
const isDoneOf = <Args extends readonly unknown[], A>(
  read: Read<Args, A>,
  done: Done,
): done is DoneOf<A> => done.name === read.name

/** `name`'s answer from `run`, logged when slow. */
export const timedRead = <A>(name: string, run: () => A) => {
  const t0 = performance.now()
  const out = run()
  const ms = performance.now() - t0
  if (ms >= SLOW_READ_MS) {
    console.warn(`slow brain read: ${Math.round(ms)} ms: ${name}`)
  }
  return out
}

/** A read-only connection as a reader holds it. */
export const openReading = (path: string) => {
  const db = new Database(path, { readonly: true, strict: true })
  // A checkpoint's moment on the file is waited out, as the writer waits.
  db.run("PRAGMA busy_timeout = 5000")
  return db
}

/** A reader thread's answer, to the core that started it. */
const answer = (a: Answer) => {
  postMessage(a)
}

/** What a reader answers `ask` with, from `db`: the value, under its read's name, or why not. */
const answered = (db: Database | null, ask: Extract<Ask, { kind: "read" }>): Answer => {
  try {
    if (db === null) {
      throw new Error("The reader has no brain open")
    }
    // Inside one transaction, so a read of several statements sees one moment of the brain.
    const started = performance.now()
    const ran = timedRead(ask.name, () => db.transaction(() => runAsked(db, ask))())
    const runMs = performance.now() - started
    if (ran === undefined) {
      throw new Error(`No read ${ask.name} in this reader`)
    }
    return { kind: "done", runMs, id: ask.id, name: ask.name, value: ran.value }
  } catch (error) {
    return {
      kind: "failed",
      id: ask.id,
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    }
  }
}

/**
 * A reader thread's loop (its entry calls it once every module with reads is loaded): opens the
 * brain when told, says which reads it knows, then answers each read with its value or its error.
 */
export const serveReads = () => {
  let db: Database | null = null
  globalThis.addEventListener("message", (event: MessageEvent<Ask>) => {
    const ask = event.data
    if (ask.kind === "open") {
      db = openReading(ask.path)
      answer({ kind: "ready", names: readNames() })
      return
    }
    answer(answered(db, ask))
  })
}

interface Pending {
  sent: number
  readonly ask: Extract<Ask, { kind: "read" }>
  readonly eligible: readonly Thread[]
  readonly settle: (done: Done) => void
  readonly reject: (error: Error) => void
  readonly name: string
}

interface Thread {
  worker: Worker
  active: Pending | null
}

export interface Readers {
  readonly run: <Args extends readonly unknown[], A>(read: Read<Args, A>, args: Args) => Promise<A>
  /** Resolves once every reader has opened the brain and knows the same reads as this thread. */
  readonly ready: Promise<readonly null[]>
  readonly close: () => void
}

/** Why a reader's reads differ from this thread's, or null when they're the same. */
const mismatch = (expected: readonly string[], names: readonly string[]) => {
  const missing = expected.filter((n) => !names.includes(n))
  const extra = names.filter((n) => !expected.includes(n))
  return missing.length === 0 && extra.length === 0
    ? null
    : `A reader knows other reads than the core: missing ${missing.join(", ") || "none"}; extra ${extra.join(", ") || "none"}`
}

/** Post only to an idle reader. A worker cannot hand queued work back while it runs SQL. */
const send = (thread: Thread, pending: Pending) => {
  try {
    pending.sent = performance.now()
    thread.active = pending
    thread.worker.postMessage(pending.ask)
  } catch (error) {
    thread.active = null
    pending.reject(error instanceof Error ? error : new Error(String(error)))
  }
}

/** What a reader's answer does to the read waiting on it. */
const deliver = (own: Thread, a: Exclude<Answer, { kind: "ready" }>) => {
  const p = own.active
  if (p === null || p.ask.id !== a.id) {
    return
  }
  own.active = null
  if (a.kind === "done") {
    p.settle(a)
    return
  }
  const error = new Error(`${p.name}: ${a.message}`)
  if (a.stack !== undefined) {
    error.stack = a.stack
  }
  p.reject(error)
}

/**
 * `size` reader threads, each from `start` (the caller's Worker on its entry, which loads every
 * read and serves them) and opening `path`, and `kept` more that only urgent reads use. A reader
 * that dies fails its reads in flight and is started again; one that knows other reads than this
 * thread fails `ready`.
 *
 * Kept readers: a core's first seconds after a swap bring bulk reads (each client's snapshot, the
 * resolver's catch-up, usage) of 1-5 s each, and a turn starting then waited behind them for a
 * one-row read (Dec 10 11:40: its thread 1.8 s, three slow starts inside 14 s). An urgent read
 * takes the first free reader, a kept one first; the rest never take a kept one. With
 * two kept or more, a heavy urgent read never takes the first.
 */
export const makeReaders = (path: string, start: () => Worker, size: number, kept = 0): Readers => {
  let next = 0
  let closed = false
  const expected = readNames()
  const threads: Thread[] = []
  const readies: Promise<null>[] = []

  // A single FIFO, not a backlog pinned to each worker. Keep the oldest request
  // this reader can serve, leaving the reserved readers out of background work.
  const waiting: Pending[] = []
  const fill = (own: Thread) => {
    if (closed) {
      return
    }
    while (own.active === null && waiting.length > 0) {
      const at = waiting.findIndex((p) => p.eligible.includes(own))
      if (at === -1) {
        return
      }
      const [pending] = waiting.splice(at, 1)
      if (pending !== undefined) {
        send(own, pending)
      }
    }
  }

  const launch = (thread: Thread | null) => {
    const worker = start()
    const own: Thread = thread ?? { worker, active: null }
    own.worker = worker
    const ready = Promise.withResolvers<null>()
    worker.addEventListener("message", (event: MessageEvent<Answer>) => {
      const a = event.data
      if (a.kind !== "ready") {
        deliver(own, a)
        fill(own)
        return
      }
      const why = mismatch(expected, a.names)
      if (why === null) {
        ready.resolve(null)
        fill(own)
      } else {
        ready.reject(new Error(why))
      }
    })
    worker.addEventListener("error", (event: ErrorEvent) => {
      ready.reject(new Error(`A reader failed to start: ${event.message}`))
    })
    worker.addEventListener("close", () => {
      const p = own.active
      if (p !== null) {
        p.reject(new Error(`${p.name}: its reader stopped`))
      }
      own.active = null
      if (!closed) {
        console.warn("a brain reader stopped; starting it again")
        launch(own)
      }
    })
    worker.postMessage({ kind: "open", path } satisfies Ask)
    return { own, ready: ready.promise }
  }

  for (let i = 0; i < kept + size; i += 1) {
    const { own, ready } = launch(null)
    threads.push(own)
    readies.push(ready)
  }
  const shared = threads.slice(kept)
  // With two kept or more, the first is the one-row reads' alone: a heavy one (a history, a delta,
  // 3.5 s each in a swap's first seconds) held the one kept reader, and a default effort's
  // one-row read waited 3.6 s behind it (Dec 10 17:44).
  const notQuick = kept >= 2 ? threads.slice(1) : threads
  const pool = (urgent: Read<readonly unknown[], unknown>["urgent"]) => {
    if (urgent === true) {
      return threads
    }
    return urgent === "heavy" ? notQuick : shared
  }
  // Reads that waited behind others, said at most once each ANSWER_EVERY_MS: the worst, and how
  // many more (a swap's first seconds queued 69 in 20 s, a line each).
  let worst: { ms: number; behind: number; name: string } | null = null
  let more = 0
  let said = 0
  const queued = (ms: number, behind: number, name: string) => {
    if (worst === null || ms > worst.ms) {
      worst = { ms, behind, name }
    }
    more += 1
    const now = performance.now()
    if (now - said < ANSWER_EVERY_MS) {
      return
    }
    said = now
    const w = worst
    const others = more - 1
    worst = null
    more = 0
    console.warn(
      `slow brain answer: ${Math.round(w.ms)} ms, asked behind ${w.behind}: ${w.name}${others > 0 ? ` (and ${others} more queued)` : ""}`,
    )
  }

  const run = async <Args extends readonly unknown[], A>(read: Read<Args, A>, args: Args) => {
    if (closed) {
      throw new Error("The readers are closed")
    }
    const eligible = pool(read.urgent)
    if (eligible.length === 0) {
      throw new Error("No reader threads")
    }
    const thread = eligible.find((t) => t.active === null)
    const behind = thread === undefined ? waiting.length + 1 : 0
    const t0 = performance.now()
    const asked = Promise.withResolvers<A>()
    next += 1
    const id = next
    const pending: Pending = {
      sent: t0,
      eligible,
      ask: {
        kind: "read",
        id,
        name: read.name,
        // Preserve the arguments as of the call, as postMessage does on immediate dispatch.
        args: thread === undefined ? structuredClone(args) : args,
      },
      settle: (done) => {
        if (isDoneOf(read, done)) {
          cost(read.name, behind === 0 ? 0 : pending.sent - t0, done.runMs, performance.now() - t0)
          asked.resolve(done.value)
        } else {
          asked.reject(new Error(`${read.name}: answered as ${done.name}`))
        }
      },
      reject: asked.reject,
      name: read.name,
    }
    if (thread === undefined) {
      waiting.push(pending)
    } else {
      send(thread, pending)
    }
    const value = await asked.promise
    // Its run is logged where it ran when slow; here, a wait for the reader (or this thread).
    const ms = performance.now() - t0
    if (ms >= SLOW_READ_MS && behind > 0) {
      queued(ms, behind, read.name)
    }
    return value
  }

  return {
    ready: Promise.all(readies),
    run,
    close: () => {
      closed = true
      for (const p of waiting.splice(0)) {
        p.reject(new Error(`${p.name}: its reader stopped`))
      }
      for (const t of threads) {
        t.worker.terminate()
      }
    },
  }
}
