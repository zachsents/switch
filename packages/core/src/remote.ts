// Another machine, as the core runs agent turns there: each process started by that machine's host
// over its link, its stdio relayed. When the link drops the host stops them, and here they end.
import type { Guard, Machine, Proc } from "@switch/agent"
import { Effect, Redacted } from "effect"

import { linkTime, pulledAt, QUIET_MS } from "./link.ts"
import type { Link, SpawnWrite, ToCore } from "./link.ts"
import type { SpawnDelay } from "./stalls.ts"

const encoder = new TextEncoder()

/**
 * A process's output, as its host sends it. A reader may let go before the process ends (a probe
 * that read what it needed cancels it): what comes after goes nowhere, since putting it in a
 * cancelled stream throws, in the loop that serves the whole link, and ends it.
 */
const relayed = () => {
  let to: ReadableStreamDefaultController<Uint8Array> | null = null
  let open = true
  const stream = new ReadableStream<Uint8Array>({
    start: (c) => {
      to = c
    },
    cancel: () => {
      open = false
    },
  })
  return {
    stream,
    put: (data: string) => {
      if (open) {
        to?.enqueue(encoder.encode(data))
      }
    },
    end: () => {
      if (open) {
        open = false
        to?.close()
      }
    },
  }
}

interface Child {
  readonly out: ReturnType<typeof relayed>
  readonly err: ReturnType<typeof relayed>
  readonly done: (code: number) => void
}

export interface Remote {
  readonly machine: Machine
  /** A message from its host about a process: whether it was one. */
  readonly route: (m: ToCore) => boolean
  /** The link is gone: every process here has ended. */
  readonly close: () => void
}

const FS_MS = 20_000
/** A file ask this slow is logged with the host's share of it. */
const SLOW_ASK_MS = 1000
const secs = (ms: number) => (ms / 1000).toFixed(1)
/** A file stored from there crosses the tailnet: a model or a video takes a while. */
const BLOB_MS = 10 * 60_000

export const remoteMachine = (
  link: Link,
  about: {
    readonly id: string
    readonly home: string
    readonly resolveOnSpawn?: boolean
    readonly dir?: string
    readonly provides: readonly string[]
    readonly env: Readonly<Record<string, string>>
    readonly guard?: Guard
    readonly hooks?: number
    /** How long a file ask waits for its answer (FS_MS; shorter in tests). */
    readonly fsMs?: number
    /** A file ask this slow is logged with the host's share (SLOW_ASK_MS; shorter in tests). */
    readonly slowAskMs?: number
    readonly delayed?: (delay: SpawnDelay) => void
  },
): Remote => {
  const children = new Map<string, Child>()
  const asks = new Map<string, (value: string | boolean | null, held?: number) => void>()
  const started = new Map<string, (m: Extract<ToCore, { t: "started" }>) => void>()
  // When an ask last went unanswered: a Mac back asleep after a dark wake (its link fresh, so
  // heard) answers none, and each turn placed there waited out FS_MS twice (Dec 8, 40 s each).
  let closed = false
  let unanswered = 0

  const ask = (
    op: "write" | "exists" | "realpath" | "blob",
    file: string,
    text?: string,
    secret?: boolean,
  ) =>
    Effect.callback<string | boolean | null>((resume) => {
      if (closed) {
        resume(Effect.succeed(null))
        return Effect.void
      }
      const id = crypto.randomUUID()
      const timer = setTimeout(
        () => {
          asks.delete(id)
          unanswered = Date.now()
          resume(Effect.succeed(null))
        },
        op === "blob" ? BLOB_MS : (about.fsMs ?? FS_MS),
      )
      const sent = performance.now()
      asks.set(id, (value, held) => {
        clearTimeout(timer)
        asks.delete(id)
        const took = performance.now() - sent
        if (took >= (about.slowAskMs ?? SLOW_ASK_MS)) {
          // Which side it waited on: the host (its disk, its queue) or the wire and this thread.
          console.warn(
            `slow ask: ${op} on ${about.id} ${secs(took)} s, held by the host ${held === undefined ? "?" : secs(held)} s`,
          )
        }
        resume(Effect.succeed(value))
      })
      link.send({
        t: "fs",
        id,
        op,
        file,
        ...(text === undefined ? {} : { text }),
        ...(secret === true && { secret }),
      })
      return Effect.sync(() => {
        clearTimeout(timer)
        asks.delete(id)
      })
    })

  const spawn: Machine["spawn"] = (argv, options) =>
    Effect.sync(() => {
      const id = crypto.randomUUID()
      const out = relayed()
      const err = relayed()
      const { promise: exited, resolve: done } = Promise.withResolvers<number>()
      let pid = 0
      let { cwd } = options
      children.set(id, {
        out,
        err,
        done: (code) => {
          if (children.delete(id)) {
            out.end()
            err.end()
            done(code)
          }
        },
      })
      const sent = linkTime()
      const trace: SpawnWrite = {}
      if (!closed) {
        link.send(
          {
            t: "spawn",
            id,
            argv: [...argv],
            cwd: options.cwd,
            ...(options.resolveCwd === true && { resolveCwd: true }),
            env: { ...options.env },
            ...(options.secret && { secret: Redacted.value(options.secret) }),
            ...(options.urgent === true && { urgent: true }),
          },
          trace,
        )
      }
      const p: Proc = {
        get cwd() {
          return cwd
        },
        get pid() {
          return pid
        },
        write: (line) => {
          link.send({ t: "stdin", id, data: line })
        },
        end: () => {
          link.send({ t: "eof", id })
        },
        stdout: out.stream,
        stderr: err.stream,
        exited,
        kill: (signal) => {
          link.send({ t: "signal", id, signal: signal ?? "SIGTERM" })
        },
      }
      // Host selection and spawn straddle asynchronous folder and context reads.
      if (closed) {
        children.get(id)?.done(-1)
        return p
      }
      // spawn returns as soon as the request is sent. The first RPC includes this wait.
      started.set(id, (m) => {
        cwd = m.cwd ?? options.cwd
        const now = linkTime()
        const ms = now - sent
        if (ms >= SLOW_ASK_MS) {
          const corePulled = pulledAt.get(m)
          const h = m.timing
          const { queued, writing, written } = trace
          if (
            corePulled !== undefined &&
            h?.writing !== undefined &&
            queued !== undefined &&
            writing !== undefined
          ) {
            const delay = {
              request: id,
              sent,
              ms,
              corePulled,
              hostPulled: h.pulled,
              hostWriting: h.writing,
              serializeMs: queued - sent,
              sendQueueMs: writing - queued,
              writeMs: written === undefined ? null : written - writing,
              hostDecodeMs: h.received - h.pulled,
              hostQueueMs: h.running - h.received,
              spawnMs: h.ready - h.running,
              ackQueueMs: h.writing - h.ready,
              dispatchMs: now - corePulled,
              // Inclusive of writeMs. Never subtract timestamps from different machines.
              transitMs: corePulled - writing - (h.writing - h.pulled),
            }
            console.warn(`slow spawn acknowledgement: pid ${m.pid} ${JSON.stringify(delay)}`)
            if (ms >= 3000) {
              about.delayed?.(delay)
            }
          } else {
            console.warn(
              `slow spawn acknowledgement: ${id} pid ${m.pid} ${ms} ms, host ${m.held ?? "?"} ms`,
            )
          }
        }
        ;({ pid } = m)
      })
      return p
    })

  const route = (m: ToCore) => {
    if (m.t === "started") {
      started.get(m.id)?.(m)
      started.delete(m.id)
    } else if (m.t === "out") {
      const c = children.get(m.id)
      const to = m.fd === 1 ? c?.out : c?.err
      to?.put(m.data)
    } else if (m.t === "exit") {
      started.delete(m.id)
      children.get(m.id)?.done(m.code)
    } else if (m.t === "fsDone") {
      asks.get(m.id)?.(m.value, m.held)
    } else {
      return false
    }
    return true
  }

  const machine: Machine = {
    id: about.id,
    home: about.home,
    ...(about.resolveOnSpawn === true && { resolveOnSpawn: true }),
    ...(about.dir !== undefined && { dir: about.dir }),
    provides: about.provides,
    env: about.env,
    ...(about.guard && { guard: about.guard }),
    ...(about.hooks !== undefined && { hooks: about.hooks }),
    spawn,
    writeFile: (file, text, secret) => Effect.asVoid(ask("write", file, text, secret)),
    exists: (file) => Effect.map(ask("exists", file), (v) => v === true),
    realpath: (dir) => Effect.map(ask("realpath", dir), (v) => (typeof v === "string" ? v : null)),
    blob: (file) => Effect.map(ask("blob", file), (v) => (typeof v === "string" ? v : null)),
    // Its host stops what it ran for a core that's gone.
    reap: Effect.succeed(0),
    // Not once quiet, nor once an ask went unanswered with nothing heard since: it's heard again
    // by its next beat or answer.
    reachable: () =>
      !closed &&
      (link.heard === undefined ||
        (Date.now() - link.heard() < QUIET_MS && unanswered <= link.heard())),
    awake: (on) => {
      link.send({ t: "awake", on })
    },
  }

  return {
    machine,
    route,
    close: () => {
      closed = true
      started.clear()
      for (const c of children.values()) {
        c.done(-1)
      }
      for (const resolve of asks.values()) {
        resolve(null)
      }
    },
  }
}
