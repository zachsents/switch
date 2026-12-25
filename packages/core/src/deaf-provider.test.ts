// A provider's program that stops answering holds up nothing but itself. Dec 25: a Codex process
// lost its output and never answered a steer; for 93 minutes its thread's wakes, steers and its
// cancel all waited on it (each call for its full 10 minutes), until someone killed the process.
import { Database } from "bun:sqlite"
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { CUT_OFF, Hosts, Sessions, STOPPED, ThreadOpened } from "@switch/agent"
import type { Host, Machine, Patience, Proc, SessionsShape } from "@switch/agent"
import { Brain, EventId, ThreadId } from "@switch/brain"
import type { EventDef, Incoming } from "@switch/brain"
import { Effect, Layer, ManagedRuntime, Result } from "effect"

import { brainParts } from "./server.ts"

const dir = mkdtempSync(path.join(tmpdir(), "deaf-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const EVENTS = brainParts.flatMap((p) => p.events)
const SPACE = ThreadId.make("space:home")
const ASTRA = "codex:gpt-6.3-astra"
const encoder = new TextEncoder()

type Json = Record<string, unknown>
const isJson = (v: unknown): v is Json => typeof v === "object" && v !== null
const at = (v: unknown, ...keys: readonly string[]) => {
  let o = v
  for (const k of keys) {
    o = isJson(o) ? o[k] : undefined
  }
  return o
}
const parse = (s: string): unknown => JSON.parse(s)

interface Fake {
  readonly sent: unknown[]
  readonly signals: string[]
  /** A message on its stdout. */
  readonly say: (m: object) => void
  /** A line on its stderr. */
  readonly log: (line: string) => void
}

/** A program that answers each line as `answer` says (null: it never does), and heeds only SIGKILL. */
const program = (fakes: Fake[], answer: (m: unknown) => object | null): Proc => {
  const exited = Promise.withResolvers<number>()
  const out = new TransformStream<Uint8Array, Uint8Array>()
  const err = new TransformStream<Uint8Array, Uint8Array>()
  const stdout = out.writable.getWriter()
  const stderr = err.writable.getWriter()
  const fake: Fake = {
    sent: [],
    signals: [],
    say: (m) => {
      stdout.write(encoder.encode(`${JSON.stringify(m)}\n`)).catch(() => null)
    },
    log: (line) => {
      stderr.write(encoder.encode(`${line}\n`)).catch(() => null)
    },
  }
  fakes.push(fake)
  return {
    pid: fakes.length,
    write: (line) => {
      const m = parse(line)
      fake.sent.push(m)
      const reply = answer(m)
      if (reply !== null) {
        fake.say(reply)
      }
    },
    end: () => {},
    stdout: out.readable,
    stderr: err.readable,
    exited: exited.promise,
    kill: (signal = "SIGTERM") => {
      fake.signals.push(signal)
      if (signal === "SIGKILL") {
        for (const w of [stdout, stderr]) {
          w.close().catch(() => null)
        }
        exited.resolve(137)
      }
    },
  }
}

/** A Codex app-server that answers all but `deaf`. */
const codex = (deaf: readonly string[]) => (m: unknown) => {
  const method = at(m, "method")
  if (at(m, "id") === undefined || typeof method !== "string" || deaf.includes(method)) {
    return null
  }
  const results: Record<string, unknown> = {
    "thread/start": { thread: { id: "session" } },
    "thread/resume": { thread: { id: "session" } },
    "turn/start": { turn: { id: "turn" } },
  }
  return { id: at(m, "id"), result: results[method] ?? {} }
}

/** A Claude Code at work on something long: it says nothing, and answers when asked if it's there. */
const atWork = (m: unknown) =>
  at(m, "type") === "control_request"
    ? {
        type: "control_response",
        response: { subtype: "success", request_id: at(m, "request_id"), response: {} },
      }
    : null

const machine = (fakes: Fake[], next: (n: number) => (m: unknown) => object | null): Machine => ({
  id: "box",
  home: dir,
  provides: ["always-on"],
  env: {},
  spawn: () => Effect.sync(() => program(fakes, next(fakes.length))),
  writeFile: () => Effect.void,
  exists: () => Effect.succeed(false),
  realpath: () => Effect.succeed(dir),
  reap: Effect.succeed(0),
})

const opened = (model: string): Incoming => ({
  id: EventId.make(`open:${SPACE}`),
  type: ThreadOpened.type,
  source: "agent",
  payload: {
    thread: SPACE,
    parent: null,
    title: "Space",
    cwd: dir,
    model,
    permissions: { tools: ["Bash"], mode: "bypassPermissions", delegate: true },
  },
})

const run = async (
  file: string,
  host: Host,
  model: string,
  patience: Partial<Patience>,
  body: (sessions: SessionsShape) => Promise<void>,
  events: readonly EventDef[] = EVENTS,
) => {
  const brain = Brain.layer({
    path: file,
    events,
    projections: brainParts.flatMap((p) => p.projections),
    commands: brainParts.flatMap((p) => p.commands),
  })
  const sessions = Sessions.layer({
    system: Effect.succeed(""),
    delegateUrl: () => "http://delegate",
    cwd: dir,
    patience,
  }).pipe(Layer.provideMerge(Layer.mergeAll(brain, Hosts.layer([host]))))
  const runtime = ManagedRuntime.make(sessions)
  try {
    const live = await runtime.runPromise(
      Effect.gen(function* opening() {
        yield* Effect.orDie((yield* Brain).ingest([opened(model)]))
        return yield* Sessions
      }),
    )
    await body(live)
  } finally {
    await runtime.dispose()
  }
}

const rows = <T>(file: string, sql: string) => {
  const db = new Database(file, { readonly: true })
  try {
    return db.query<T, []>(sql).all()
  } finally {
    db.close()
  }
}

/** How each turn ended, in order. */
const ends = (file: string) =>
  rows<{ status: string; result: string }>(
    file,
    `SELECT json_extract(payload, '$.status') AS status, json_extract(payload, '$.result') AS result
     FROM events WHERE type = 'turn.ended' ORDER BY seq`,
  )

const until = async (done: () => boolean, tries = 200): Promise<void> => {
  if (!done() && tries > 0) {
    await Bun.sleep(50)
    await until(done, tries - 1)
  }
}

/** Calls a delegation tool as the space, with the token its own session was started with. */
const caller = (sessions: SessionsShape, space: Fake) => async (name: string, args: Json) => {
  const start = space.sent.find((m) => at(m, "method") === "thread/start")
  const token = at(start, "params", "config", "mcp_servers", "switch", "http_headers")
  const t0 = performance.now()
  const res = await sessions.delegation(
    new Request("http://delegate", {
      method: "POST",
      headers: { authorization: String(at(token, "Authorization")) },
      body: JSON.stringify({ id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
  )
  const said: unknown = await res.json()
  return {
    text: String(at(said, "result", "content", "0", "text")),
    failed: at(said, "result", "isError") === true,
    ms: performance.now() - t0,
  }
}

const methods = (fake: Fake | undefined) => (fake?.sent ?? []).map((m) => at(m, "method"))

test("a program that never answers a steer holds no wake, steer or cancel, and cancel ends it", async () => {
  const file = path.join(dir, "steer.db")
  const fakes: Fake[] = []
  const host: Host = {
    id: "box:codex",
    provider: "codex",
    machine: machine(fakes, (n) => codex(n === 1 ? ["turn/steer"] : [])),
  }
  await run(file, host, ASTRA, { kickMs: 500, lockMs: 500 }, async (sessions) => {
    await Effect.runPromise(Effect.orDie(sessions.send(SPACE, "film it")))
    const [space] = fakes
    if (space === undefined) {
      throw new Error("The space never started")
    }
    const call = caller(sessions, space)
    const given = await call("delegate_task", { task: "Walk it", model: ASTRA })
    const task = String(at(parse(given.text), "taskId"))
    await until(() => methods(fakes[1]).includes("turn/start"))

    const first = await call("task_steer", { taskId: task, text: "go left" })
    expect(first.failed).toBe(true)
    expect(first.text).toContain("doesn't answer")
    expect(first.ms).toBeLessThan(3000)
    const second = await call("task_steer", { taskId: task, text: "go right" })
    expect(second.failed).toBe(true)
    expect(second.ms).toBeLessThan(3000)
    const t0 = performance.now()
    await Effect.runPromise(Effect.orDie(sessions.wake(ThreadId.make(task), "it landed")))
    expect(performance.now() - t0).toBeLessThan(3000)
    // Another thread's goes through meanwhile.
    await Effect.runPromise(Effect.orDie(sessions.wake(SPACE, "it landed")))
    expect(methods(space)).toContain("turn/steer")

    const cancelled = await call("task_cancel", { taskId: task, why: "stuck" })
    expect(cancelled.failed).toBe(false)
    expect(cancelled.ms).toBeLessThan(5000)
    expect(fakes[1]?.signals).toContain("SIGKILL")
    // Nothing of it starts again, not what waited behind the steer either.
    await Effect.runPromise(sessions.kick(ThreadId.make(task)))
    await Bun.sleep(1000)
    expect(fakes).toHaveLength(2)
    expect(rows(file, `SELECT status, result FROM threads WHERE thread = '${task}'`)).toEqual([
      { status: "interrupted", result: STOPPED },
    ])
    expect(rows(file, "SELECT * FROM thread_waiting")).toEqual([])
  })
}, 40_000)

test("a program that never finishes starting is ended by its cancel", async () => {
  const file = path.join(dir, "start.db")
  const fakes: Fake[] = []
  const host: Host = {
    id: "box:codex",
    provider: "codex",
    machine: machine(fakes, (n) => codex(n === 1 ? ["initialize"] : [])),
  }
  const patience = { sendMs: 500, kickMs: 500, lockMs: 500 }
  await run(file, host, ASTRA, patience, async (sessions) => {
    await Effect.runPromise(Effect.orDie(sessions.send(SPACE, "film it")))
    const [space] = fakes
    if (space === undefined) {
      throw new Error("The space never started")
    }
    const call = caller(sessions, space)
    const given = await call("delegate_task", { task: "Walk it", model: ASTRA })
    expect(given.ms).toBeLessThan(3000)
    const cancelled = await call("task_cancel", {
      taskId: at(parse(given.text), "taskId"),
      why: "stuck",
    })
    expect(cancelled.ms).toBeLessThan(5000)
    expect(fakes[1]?.signals).toContain("SIGKILL")
    await Bun.sleep(1000)
    expect(fakes).toHaveLength(2)
  })
}, 40_000)

test("one that goes deaf mid-turn is replaced and its turn carries on; one at work is left alone", async () => {
  const file = path.join(dir, "deaf.db")
  const fakes: Fake[] = []
  const host: Host = {
    id: "box:claude",
    machine: machine(fakes, (n) => (n === 0 ? () => null : atWork)),
  }
  await run(file, host, "heavy", { quietMs: 300, answerMs: 300 }, async (sessions) => {
    await Effect.runPromise(Effect.orDie(sessions.send(SPACE, "film the walkthrough")))
    await until(() => (fakes[1]?.sent.length ?? 0) > 0, 400)
    expect(fakes[0]?.signals).toEqual(["SIGKILL"])
    expect(JSON.stringify(fakes[1]?.sent)).toContain("film the walkthrough")
    expect(ends(file)).toEqual([{ status: "interrupted", result: CUT_OFF }])
    // The next one is asked again and again as it works, and goes on.
    await Bun.sleep(3000)
    const asks = (fakes[1]?.sent ?? []).filter((m) => at(m, "type") === "control_request")
    expect(asks.length).toBeGreaterThan(2)
    expect(fakes[1]?.signals).toEqual([])
    expect(fakes).toHaveLength(2)
  })
}, 60_000)

// As Codex 0.177.1 logs it, colors and all.
const FAILED_WRITE =
  "\u001B[2m2026-12-25T19:00:08.991690Z\u001B[0m \u001B[31mERROR\u001B[0m \u001B[2mcodex_app_server_transport::transport::stdio\u001B[0m\u001B[2m:\u001B[0m Failed to write to stdout: No buffer space available (os error 55)"

test("a Codex whose stdout fails partway through a turn is ended at once, and its session carries on with what waited", async () => {
  const file = path.join(dir, "stdout.db")
  const fakes: Fake[] = []
  // From its failed write on, the first one hears everything and says nothing.
  let failed = false
  const host: Host = {
    id: "box:codex",
    provider: "codex",
    machine: machine(fakes, (n) => (m) => (n === 0 && failed ? null : codex([])(m))),
  }
  await run(file, host, ASTRA, {}, async (sessions) => {
    await Effect.runPromise(Effect.orDie(sessions.send(SPACE, "film the walkthrough")))
    failed = true
    fakes[0]?.log(FAILED_WRITE)
    const t0 = performance.now()
    await Effect.runPromise(Effect.orDie(sessions.wake(SPACE, "the render landed")))
    await until(() => methods(fakes[1]).includes("turn/start"), 400)
    expect(performance.now() - t0).toBeLessThan(15_000)
    expect(fakes[0]?.signals).toEqual(["SIGKILL"])
    const sent = fakes[1]?.sent ?? []
    const resumed = sent.find((m) => at(m, "method") === "thread/resume")
    expect(at(resumed, "params", "threadId")).toBe("session")
    const carried = JSON.stringify(sent.find((m) => at(m, "method") === "turn/start"))
    expect(carried).toContain("film the walkthrough")
    expect(carried).toContain("the render landed")
    expect(ends(file)).toEqual([{ status: "interrupted", result: CUT_OFF }])
    // One that quotes the line and still answers is at work: it's left alone.
    fakes[1]?.log(FAILED_WRITE)
    await Bun.sleep(6000)
    expect(methods(fakes[1]).at(-1)).toBe("thread/loaded/list")
    expect(fakes[1]?.signals).toEqual([])
  })
}, 60_000)

test("a Codex that goes deaf with no word of it is asked, and ended; one at work answers", async () => {
  const file = path.join(dir, "asked.db")
  const fakes: Fake[] = []
  const host: Host = {
    id: "box:codex",
    provider: "codex",
    machine: machine(fakes, (n) => codex(n === 0 ? ["thread/loaded/list"] : [])),
  }
  await run(file, host, ASTRA, { quietMs: 300, answerMs: 300 }, async (sessions) => {
    await Effect.runPromise(Effect.orDie(sessions.send(SPACE, "film the walkthrough")))
    await until(() => methods(fakes[1]).includes("turn/start"), 400)
    expect(fakes[0]?.signals).toEqual(["SIGKILL"])
    await Bun.sleep(2000)
    expect(methods(fakes[1]).filter((m) => m === "thread/loaded/list").length).toBeGreaterThan(2)
    expect(fakes[1]?.signals).toEqual([])
    expect(fakes).toHaveLength(2)
  })
}, 60_000)

// Dec 13: an event the brain refused ended the reading of eight tasks' programs, not the tasks.
const COMPLETED = {
  method: "turn/completed",
  params: { turn: { id: "turn", status: "completed" } },
}
for (const [type, said] of [
  ["turn.delta", { method: "item/agentMessage/delta", params: { delta: "Filmed. " } }],
  ["turn.ended", COMPLETED],
] as const) {
  test(`a turn whose ${type} can't be written is ended, and carries on in a new process`, async () => {
    const file = path.join(dir, `${type}.db`)
    const fakes: Fake[] = []
    const host: Host = {
      id: "box:codex",
      provider: "codex",
      machine: machine(fakes, () => codex([])),
    }
    // The next event of this type is refused, once.
    let refused = ""
    const events = EVENTS.map((def): EventDef => ({
      ...def,
      check: (payload) => {
        if (def.type !== refused) {
          return def.check(payload)
        }
        refused = ""
        return Result.fail("refused")
      },
    }))
    const body = async (sessions: SessionsShape) => {
      await Effect.runPromise(Effect.orDie(sessions.send(SPACE, "film the walkthrough")))
      // A chat's turn that ends with no choice made goes back once, so its next end is its last.
      fakes[0]?.say(COMPLETED)
      await until(() => methods(fakes[0]).filter((m) => m === "turn/start").length === 2)
      refused = type
      fakes[0]?.say(said)
      await until(() => methods(fakes[1]).includes("turn/start"), 400)
      expect(fakes[0]?.signals).toEqual(["SIGKILL"])
      const carried = fakes[1]?.sent.find((m) => at(m, "method") === "turn/start")
      expect(JSON.stringify(carried)).toContain("film the walkthrough")
      expect(ends(file)).toEqual([{ status: "interrupted", result: CUT_OFF }])
    }
    await run(file, host, ASTRA, {}, body, events)
  }, 60_000)
}
