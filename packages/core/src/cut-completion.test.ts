// A completion (a one-off turn: triage, a judge) whose machine goes away mid-turn is cut, not
// stopped: from 8 to 11 December 2026, a Mac's host link dropping under triage's completion ended
// it "Stopped" like the user's Stop, and triage filed "Subscription interrupted: Stopped" as an
// error each time. Cut, its caller runs it again (againIfCut).
import { afterAll, expect, test } from "bun:test"
import { Effect, Layer, ManagedRuntime } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { Brain, completionThread } from "@switch/brain"

import { agentConfig, carriedOn, Hosts, Sessions } from "@switch/agent"
import type { Host, Machine, Proc } from "@switch/agent"

const dir = mkdtempSync(path.join(tmpdir(), "cut-completion-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** How each process spawned ends with `code`, as a signal from outside (a stray `pkill`) would. */
const enders: ((code: number) => void)[] = []

/** A Claude Code that takes the turn and never answers, until it's killed. */
const silent = (): Proc => {
  const exited = Promise.withResolvers<number>()
  const out = new TransformStream<Uint8Array, Uint8Array>()
  const err = new TransformStream<Uint8Array, Uint8Array>()
  const said = out.writable.getWriter()
  const end = (code: number) => {
    for (const w of [said, err.writable.getWriter()]) {
      w.close().catch(() => null)
    }
    exited.resolve(code)
  }
  enders.push(end)
  return {
    pid: 1,
    // It starts, as Claude Code does, and then says nothing more.
    write: () => {
      said
        .write(new TextEncoder().encode(`${JSON.stringify({ type: "system", subtype: "init" })}\n`))
        .catch(() => null)
    },
    end: () => {},
    stdout: out.readable,
    stderr: err.readable,
    exited: exited.promise,
    kill: () => {
      end(137)
    },
  }
}

const machine = (id: string): Machine => ({
  id,
  home: dir,
  provides: ["always-on"],
  env: {},
  // `claude --version` (whether the program starts there) answers at once; a turn's never does.
  spawn: (argv) =>
    Effect.sync(() => {
      const proc = silent()
      if (argv.includes("--version")) {
        enders.pop()?.(0)
      }
      return proc
    }),
  writeFile: () => Effect.void,
  exists: () => Effect.succeed(false),
  realpath: () => Effect.succeed(dir),
  reap: Effect.succeed(0),
})

test("a completion whose machine goes away ends cut off, to be run again, not stopped", async () => {
  const mini = machine("mini")
  const host: Host = { id: "mini:claude", machine: mini }
  const brain = Brain.layer({
    path: path.join(dir, "brain.db"),
    events: agentConfig.events,
    projections: agentConfig.projections,
    commands: agentConfig.commands,
  })
  const sessions = Sessions.layer({
    system: Effect.succeed(""),
    delegateUrl: () => "",
    cwd: dir,
    recover: false,
  }).pipe(Layer.provideMerge(Layer.mergeAll(brain, Hosts.layer([host]))))
  const runtime = ManagedRuntime.make(sessions)
  try {
    const end = await runtime.runPromise(
      Effect.gen(function* completing() {
        const live = yield* Sessions
        const hosts = yield* Hosts
        const turn = yield* Effect.orDie(
          live.send(completionThread(), "sort these", {
            title: "Completion",
            model: "heavy",
            permissions: { tools: [], mode: "dontAsk", delegate: false },
            once: true,
          }),
        )
        yield* Effect.sleep("100 millis")
        yield* hosts.detach(mini)
        return yield* live.ended(turn)
      }),
    )
    expect({ status: end.status, result: end.result }).toEqual({
      status: "interrupted",
      result: "Cut off by a restart",
    })
    expect(carriedOn(end)).toBe(true)
  } finally {
    await runtime.dispose()
  }
}, 30_000)

test("a completion SIGTERMed by something else on its machine ends cut off, not failed", async () => {
  const mini = machine("mini")
  const host: Host = { id: "mini:claude", machine: mini }
  const brain = Brain.layer({
    path: path.join(dir, "brain-term.db"),
    events: agentConfig.events,
    projections: agentConfig.projections,
    commands: agentConfig.commands,
  })
  const sessions = Sessions.layer({
    system: Effect.succeed(""),
    delegateUrl: () => "",
    cwd: dir,
    recover: false,
  }).pipe(Layer.provideMerge(Layer.mergeAll(brain, Hosts.layer([host]))))
  const runtime = ManagedRuntime.make(sessions)
  try {
    const end = await runtime.runPromise(
      Effect.gen(function* completing() {
        const live = yield* Sessions
        const before = enders.length
        const turn = yield* Effect.orDie(
          live.send(completionThread(), "sort these", {
            title: "Completion",
            model: "heavy",
            permissions: { tools: [], mode: "dontAsk", delegate: false },
            once: true,
          }),
        )
        yield* Effect.sleep("100 millis")
        // Dec 11: `pkill -f "cat" -U $USER -x` in another task's shell, on the same Mac.
        enders[before]?.(143)
        return yield* live.ended(turn)
      }),
    )
    expect({ status: end.status, result: end.result }).toEqual({
      status: "interrupted",
      result: "Cut off by a restart",
    })
    expect(carriedOn(end)).toBe(true)
  } finally {
    await runtime.dispose()
  }
}, 30_000)
