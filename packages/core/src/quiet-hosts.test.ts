// Work waiting for machines that aren't heard raises them once, for as long as any waits. Dec 30: a
// Mac's link was stuck for 16 minutes, and each completion the core's own server took said the Mac
// was back: the next look at the turns still waiting for it raised it anew, 12 times in 7 minutes.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Hosts, Sessions } from "@switch/agent"
import type { Machine, Proc } from "@switch/agent"
import { Brain, ThreadId } from "@switch/brain"
import { Effect, Layer, ManagedRuntime, Schema } from "effect"

import { brainParts } from "./server.ts"

const dir = mkdtempSync(path.join(tmpdir(), "quiet-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const SPACE = ThreadId.make("space:home")
const TASK = ThreadId.make("task-1")

const Told = Schema.Struct({
  type: Schema.String,
  request_id: Schema.optionalKey(Schema.String),
})
const parse = Schema.decodeUnknownSync(Schema.fromJsonString(Told))

/** A Claude Code that answers what it's asked as it starts, and works on until it's killed. */
const program = (): Proc => {
  const exited = Promise.withResolvers<number>()
  const out = new TransformStream<Uint8Array, Uint8Array>()
  const stdout = out.writable.getWriter()
  return {
    pid: 1,
    write: (line) => {
      const m = parse(line)
      if (m.type === "control_request") {
        const response = { subtype: "success", request_id: m.request_id, response: {} }
        const said = `${JSON.stringify({ type: "control_response", response })}\n`
        stdout.write(new TextEncoder().encode(said)).catch(() => null)
      }
    },
    end: () => {},
    stdout: out.readable,
    stderr: new Response("").body ?? new ReadableStream(),
    exited: exited.promise,
    kill: () => {
      stdout.close().catch(() => null)
      exited.resolve(137)
    },
  }
}

const machine = (id: string, provides: readonly string[], reachable = () => true): Machine => ({
  id,
  home: dir,
  provides,
  env: {},
  spawn: () => Effect.sync(program),
  writeFile: () => Effect.void,
  exists: () => Effect.succeed(false),
  realpath: () => Effect.succeed(dir),
  reap: Effect.succeed(0),
  reachable,
})

/** A core with a Mac that isn't heard, its own server, and what it has said of machines not heard. */
const quietMac = (name: string) => {
  const link = { heard: false }
  const mac = machine("mac", ["always-on"], () => link.heard)
  const said: string[] = []
  const layer = Sessions.layer({
    system: Effect.succeed(""),
    delegateUrl: () => "http://delegate",
    cwd: dir,
    unreachable: (machines) =>
      Effect.sync(() => {
        said.push(machines.join(" "))
      }),
  }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Brain.layer({
          path: path.join(dir, `${name}.db`),
          events: brainParts.flatMap((p) => p.events),
          projections: brainParts.flatMap((p) => p.projections),
          commands: brainParts.flatMap((p) => p.commands),
        }),
        Hosts.layer([
          { id: "mac:a", machine: mac },
          { id: "server:a", machine: machine("server", ["no-turns", "service-only"]) },
        ]),
      ),
    ),
  )
  return { link, mac, said, runtime: ManagedRuntime.make(layer) }
}

test("work waiting for a quiet machine raises it once, until none waits for it", async () => {
  const { link, said, runtime } = quietMac("once")
  await runtime.runPromise(
    Effect.gen(function* waiting() {
      const sessions = yield* Sessions
      const hosts = yield* Hosts
      for (const thread of [SPACE, TASK]) {
        expect((yield* Effect.result(sessions.send(thread, "go")))._tag).toBe("Failure")
      }
      expect(said).toEqual(["mac"])

      // The core's server takes a completion, and the work is looked at again.
      yield* sessions.send(ThreadId.make("run-1"), "sum it up", {
        once: true,
        onServer: true,
        eligibleAccounts: () => new Set(["server:a"]),
      })
      yield* sessions.kick(SPACE)
      expect(said).toEqual(["mac"])

      // One stopped waits for nothing, found as a machine links in; the other still does.
      yield* sessions.stop(TASK)
      yield* hosts.attach(machine("other", ["no-turns", "service-only"]), [])
      yield* sessions.kick(SPACE)
      expect(said).toEqual(["mac"])

      link.heard = true
      yield* sessions.kick(SPACE)
      expect(said).toEqual(["mac", ""])
    }),
  )
  await runtime.dispose()
}, 20_000)

test("a machine waited for is named until it's heard again, its link dropped or not", async () => {
  const { link, mac, said, runtime } = quietMac("heard")
  await runtime.runPromise(
    Effect.gen(function* waiting() {
      const sessions = yield* Sessions
      const hosts = yield* Hosts
      expect((yield* Effect.result(sessions.send(SPACE, "go")))._tag).toBe("Failure")

      // Its link is dropped, and the one other Mac is at its limit.
      const other = machine("other", [])
      yield* hosts.limit("other:a", Date.now() + 60_000)
      yield* hosts.detach(mac)
      yield* hosts.attach(other, [{ id: "other:a", machine: other }])
      yield* sessions.kick(SPACE).pipe(Effect.ignore)
      expect(said).toEqual(["mac"])

      // It's back, though its one login can't take the work.
      yield* hosts.limit("mac:a", Date.now() + 60_000, "Signed out")
      link.heard = true
      yield* hosts.attach(mac, [{ id: "mac:a", machine: mac }])
      yield* sessions.kick(SPACE).pipe(Effect.ignore)
      expect(said).toEqual(["mac", ""])
    }),
  )
  await runtime.dispose()
}, 20_000)
