// A machine that can't start the agent's program doesn't fail turns: Dec 7, a cleanup deleted the
// program from a Mac, and ~15 turns placed there failed "taskpolicy: posix_spawn: No such file or
// directory" one after another while another Mac was fine. Its turn carries on on another host, and
// the machine is held out until the program starts there again.
import { Database } from "bun:sqlite"
import { afterAll, expect, test } from "bun:test"
import { Effect, Layer, ManagedRuntime } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { Brain, EventId, ThreadId } from "@switch/brain"
import type { Incoming } from "@switch/brain"

import { agentConfig, Hosts, NOT_STARTED, Sessions, ThreadOpened } from "@switch/agent"
import type { Host, Machine, Proc } from "@switch/agent"

import { turnSpans } from "./view.ts"

const dir = mkdtempSync(path.join(tmpdir(), "cant-start-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const SPACE = ThreadId.make("space:test")

const opened: Incoming = {
  id: EventId.make(`open:${SPACE}`),
  type: ThreadOpened.type,
  source: "agent",
  payload: {
    thread: SPACE,
    parent: null,
    title: "Space",
    cwd: dir,
    model: "heavy",
    permissions: { tools: [], mode: "dontAsk", delegate: false },
  },
}

const encoder = new TextEncoder()

/** A process that writes `err` and exits with `code` before a word on stdout; or never answers. */
interface Exit {
  readonly code: number
  readonly err: string
  readonly out?: string
}

const proc = (sent: string[], exit: Exit | null): Proc => {
  const exited = Promise.withResolvers<number>()
  const out = new TransformStream<Uint8Array, Uint8Array>()
  const err = new TransformStream<Uint8Array, Uint8Array>()
  const outs = [out.writable.getWriter(), err.writable.getWriter()]
  const end = (code: number) => {
    for (const w of outs) {
      w.close().catch(() => null)
    }
    exited.resolve(code)
  }
  // As a program that isn't there: gone as soon as it's given anything, having said nothing.
  const fail = () => {
    if (exit !== null) {
      // Unawaited: no one may read it (a write waits for a reader).
      outs[0]?.write(encoder.encode(exit.out ?? "")).catch(() => null)
      outs[1]?.write(encoder.encode(exit.err)).catch(() => null)
      end(exit.code)
    }
  }
  return {
    pid: 1,
    write: (line) => {
      sent.push(line)
      fail()
    },
    end: fail,
    stdout: out.readable,
    stderr: err.readable,
    exited: exited.promise,
    kill: () => {
      end(137)
    },
  }
}

/** A machine whose every process is `exit` (null: a Claude Code that takes turns and never answers). */
const machine = (
  id: string,
  provides: readonly string[],
  sent: string[],
  exit: (argv: readonly string[]) => Exit | null,
): Machine => ({
  id,
  home: dir,
  provides,
  env: {},
  spawn: (argv) => Effect.sync(() => proc(sent, exit(argv))),
  writeFile: () => Effect.void,
  exists: () => Effect.succeed(false),
  realpath: () => Effect.succeed(dir),
  reap: Effect.succeed(0),
})

const GONE = { code: 1, err: "taskpolicy: posix_spawn: No such file or directory\n" }

test("a turn on a machine that can't start the program carries on on another, which is held out", async () => {
  const file = path.join(dir, "brain.db")
  const onMini: string[] = []
  const onAir: string[] = []
  // The always-on Mac is placed first; the laptop takes what it can't.
  const mini: Host = {
    id: "mini:claude",
    machine: machine("mini", ["always-on"], onMini, () => GONE),
  }
  const air: Host = { id: "air:claude", machine: machine("air", ["laptop"], onAir, () => null) }
  const brain = Brain.layer({
    path: file,
    events: agentConfig.events,
    projections: [...agentConfig.projections, turnSpans],
    commands: agentConfig.commands,
  })
  const sessions = Sessions.layer({
    system: Effect.succeed(""),
    delegateUrl: () => "",
    cwd: dir,
    recover: false,
  }).pipe(Layer.provideMerge(Layer.mergeAll(brain, Hosts.layer([mini, air]))))
  const runtime = ManagedRuntime.make(sessions)
  try {
    const states = await runtime.runPromise(
      Effect.gen(function* sending() {
        yield* Effect.orDie((yield* Brain).ingest([opened]))
        const live = yield* Sessions
        const hosts = yield* Hosts
        yield* Effect.orDie(live.send(SPACE, "is the mini back?"))
        // Once the mini's turn has ended, its carry-on goes where a host takes it (a drain's kick).
        for (let i = 0; i < 100 && onAir.length === 0; i += 1) {
          yield* Effect.sleep("100 millis")
          yield* Effect.ignore(live.kick(SPACE))
        }
        return yield* hosts.states
      }),
    )
    expect(onAir.length).toBeGreaterThan(0)
    const held = states.find((s) => s.host.id === mini.id)
    expect({ up: held?.up, problem: held?.problem }).toEqual({ up: false, problem: "Can't start" })
    expect(states.find((s) => s.host.id === air.id)?.up).toBe(true)
    const db = new Database(file, { readonly: true })
    const ends = db
      .query<{ status: string; result: string }, []>(
        `SELECT json_extract(payload, '$.status') AS status, json_extract(payload, '$.result') AS result
         FROM events WHERE type = 'turn.ended' ORDER BY seq`,
      )
      .all()
    const starts = db
      .query<{ host: string }, []>(
        `SELECT json_extract(payload, '$.host') AS host FROM events WHERE type = 'turn.started' ORDER BY seq`,
      )
      .all()
    db.close()
    // Its end isn't a failure: the work carries on.
    expect(ends[0]).toEqual({ status: "interrupted", result: NOT_STARTED })
    expect(starts.map((s) => s.host)).toEqual([mini.id, air.id])
  } finally {
    await runtime.dispose()
  }
}, 30_000)
