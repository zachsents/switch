// A turn's `turn.begun` is its program's own word that it took the turn up, before any output: what
// tells a session compacting in silence from a host that never started it (supervise.ts).
import { Database } from "bun:sqlite"
import { afterAll, expect, test } from "bun:test"
import { Effect, Layer, ManagedRuntime } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { Brain, ThreadId } from "@switch/brain"

import { agentConfig, Hosts, Sessions } from "@switch/agent"
import type { Machine, Proc } from "@switch/agent"

const dir = mkdtempSync(path.join(tmpdir(), "turn-begun-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** A Claude Code that says `lines` to each thing written to it, and nothing more. */
const saying = (lines: readonly unknown[]): Proc => {
  const exited = Promise.withResolvers<number>()
  const out = new TransformStream<Uint8Array, Uint8Array>()
  const err = new TransformStream<Uint8Array, Uint8Array>()
  const said = out.writable.getWriter()
  return {
    pid: 1,
    write: () => {
      for (const line of lines) {
        said.write(new TextEncoder().encode(`${JSON.stringify(line)}\n`)).catch(() => null)
      }
    },
    end: () => {},
    stdout: out.readable,
    stderr: err.readable,
    exited: exited.promise,
    kill: () => {
      for (const w of [said, err.writable.getWriter()]) {
        w.close().catch(() => null)
      }
      exited.resolve(137)
    },
  }
}

const eventsOf = async (file: string, lines: readonly unknown[]) => {
  const machine: Machine = {
    id: "box",
    home: dir,
    provides: ["always-on"],
    env: {},
    spawn: () => Effect.sync(() => saying(lines)),
    writeFile: () => Effect.void,
    exists: () => Effect.succeed(false),
    realpath: () => Effect.succeed(dir),
    reap: Effect.succeed(0),
  }
  const brain = Brain.layer({
    path: path.join(dir, file),
    events: agentConfig.events,
    projections: agentConfig.projections,
    commands: agentConfig.commands,
  })
  const runtime = ManagedRuntime.make(
    Sessions.layer({
      system: Effect.succeed(""),
      delegateUrl: () => "",
      cwd: dir,
      recover: false,
    }).pipe(Layer.provideMerge(Layer.mergeAll(brain, Hosts.layer([{ id: "box:a", machine }])))),
  )
  try {
    await runtime.runPromise(
      Effect.gen(function* sending() {
        yield* Effect.orDie(
          (yield* Sessions).send(ThreadId.make("space:test"), "go", {
            title: "Test",
            model: "heavy",
            permissions: { tools: [], mode: "dontAsk", delegate: false },
          }),
        )
        yield* Effect.sleep("300 millis")
      }),
    )
    const db = new Database(path.join(dir, file), { readonly: true })
    const types = db
      .query<{ type: string }, []>("SELECT type FROM events WHERE type LIKE 'turn.%' ORDER BY seq")
      .all()
      .map((r) => r.type)
    db.close()
    return types
  } finally {
    await runtime.dispose()
  }
}

test("a turn begins at its program's first word of it, once, with nothing said yet", async () => {
  const init = { type: "system", subtype: "init", model: "m-1" }
  const types = await eventsOf("init.db", [init, init])
  expect(types.filter((t) => t === "turn.begun")).toHaveLength(1)
  expect(types.indexOf("turn.begun")).toBeGreaterThan(types.indexOf("turn.started"))
  expect(types).not.toContain("turn.text")
}, 30_000)

test("a program that starts and never takes the turn up leaves it unbegun", async () => {
  const types = await eventsOf("quiet.db", [{ type: "system", subtype: "status" }])
  expect(types).toContain("turn.started")
  expect(types).not.toContain("turn.begun")
}, 30_000)
