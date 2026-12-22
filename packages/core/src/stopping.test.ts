// The core stops at once when a deploy swaps it, whatever is open, and what it was given is saved
// (stopping.ts). Dec 22: a request waiting for a hosted build's end held a stop past the 30 s
// systemd gives it, and the core was killed.
import { Database } from "bun:sqlite"
import { afterAll, expect, spyOn, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { BunHttpServer } from "@effect/platform-bun"
import { Brain, ConnectionAdded, connectionsConfig, EventId } from "@switch/brain"
import { Effect, Layer } from "effect"
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http"

import { authLayer } from "./auth.ts"
import { CoreConfig } from "./config.ts"
import type { CoreConfigShape } from "./config.ts"
import { connectionStore, importConnections, keyPath } from "./connection-store.ts"
import { Connections } from "./connections.ts"
import { credentialsConfig } from "./credentials.ts"
import { Stopping } from "./stopping.ts"

const dir = mkdtempSync(path.join(tmpdir(), "stopping-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** A port nothing listens on now. */
const freePort = async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
  const { port } = server
  await server.stop(true)
  return String(port)
}

/** A core of its own, listening: its own home, folder, brain and port, as a deploy's canary has. */
const startCore = async () => {
  const port = await freePort()
  const core = Bun.spawn([process.execPath, path.join(import.meta.dir, "main.ts")], {
    cwd: dir,
    env: {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      HOME: dir,
      SWITCH_DIR: dir,
      SWITCH_PORT: port,
      SWITCH_MACHINE: "core-box",
      SWITCH_CANARY: "true",
    },
    stdout: "pipe",
    stderr: "inherit",
  })
  const listening = Promise.withResolvers<boolean>()
  const reading = async () => {
    let said = ""
    for await (const text of core.stdout.pipeThrough(new TextDecoderStream())) {
      said += text
      if (said.includes("Listening on")) {
        listening.resolve(true)
      }
    }
    listening.resolve(false)
    return said
  }
  const said = reading()
  if (!(await listening.promise)) {
    throw new Error(`The core didn't start: ${await said}`)
  }
  return { at: `http://127.0.0.1:${port}`, core, said }
}

test("a core stops with a request waiting on it, and a write under way is stored", async () => {
  const { at, core, said } = await startCore()
  try {
    // Held until GitHub says the run ended: up to 10 min (runs.ts).
    const waiting = fetch(`${at}/runs/ended?run=1`).catch(() => null)
    // The brain's file is held here, so the write the core is asked for is under way as it stops.
    const brain = new Database(path.join(dir, "brain.db"))
    brain.run("PRAGMA busy_timeout = 5000")
    brain.run("BEGIN IMMEDIATE")
    const asked = fetch(`${at}/app-published`, {
      method: "POST",
      body: JSON.stringify({ release: "0123456", version: "1.2.3" }),
    }).catch(() => null)
    await Bun.sleep(500)
    core.kill("SIGTERM")
    await Bun.sleep(500)
    expect(core.exitCode).toBeNull()
    brain.run("COMMIT")
    expect(await Promise.race([core.exited, Bun.sleep(5000)])).toBe(130)
    expect(await said).toContain("core stopped")
    expect(
      brain.query("SELECT count(*) AS n FROM events WHERE type = 'deploy.app_published'").get(),
    ).toEqual({ n: 1 })
    brain.close()
    await Promise.all([waiting, asked])
  } finally {
    core.kill("SIGKILL")
  }
}, 60_000)

const config: CoreConfigShape = {
  host: "127.0.0.1",
  port: 0,
  dir,
  brain: path.join(dir, "own.db"),
  blobs: { dir: path.join(dir, "blobs") },
  cwd: dir,
  profile: "test",
  apps: [],
  extensionOptions: {},
  logins: [],
  readOnly: false,
  canary: false,
  machine: "core-box",
  provides: [],
  core: null,
  local: "",
  pagesUrl: "",
  pagesPort: null,
  hooksUrl: null,
}

/** `routes` behind the core's gate, stopping once `ask` is done: how long that took, in ms. */
const stopsIn = async (
  routes: Layer.Layer<never, never, HttpRouter.HttpRouter>,
  ask: (at: string) => Promise<void>,
) => {
  const core = Stopping.first.pipe(
    Layer.provideMerge(
      HttpRouter.serve(Layer.mergeAll(authLayer, routes), {
        disableListenLog: true,
        disableLogger: true,
      }),
    ),
    Layer.provideMerge(
      BunHttpServer.layer({ hostname: "127.0.0.1", port: 0, gracefulShutdownTimeout: 0 }),
    ),
    Layer.provide(
      Layer.mergeAll(
        Stopping.layer,
        Layer.succeed(CoreConfig, config),
        Brain.layer({ path: ":memory:", ...credentialsConfig }),
      ),
    ),
  )
  return await Effect.runPromise(
    Effect.gen(function* serving() {
      const at = HttpServer.formatAddress((yield* HttpServer.HttpServer).address)
      yield* Effect.promise(async () => {
        await ask(at)
      })
      return performance.now()
    }).pipe(
      Effect.provide(core),
      Effect.map((from) => performance.now() - from),
    ),
  )
}

test("a handler outlives its client, not the core, but for what's done whole", async () => {
  const done: string[] = []
  const does = (what: string) =>
    Effect.sleep(200).pipe(
      Effect.andThen(
        Effect.sync(() => {
          done.push(what)
          return HttpServerResponse.empty()
        }),
      ),
    )
  const routes = Layer.mergeAll(
    HttpRouter.add("GET", "/runs/ended", Effect.never),
    HttpRouter.add("POST", "/left", does("left")),
    HttpRouter.add("POST", "/partway", does("partway")),
    HttpRouter.add("POST", "/whole", Effect.uninterruptible(does("whole"))),
  )
  const took = await stopsIn(routes, async (at) => {
    await fetch(`${at}/left`, { method: "POST", signal: AbortSignal.timeout(50) }).catch(() => null)
    await Bun.sleep(300)
    expect(done).toEqual(["left"])
    for (const [method, route] of [
      ["GET", "/runs/ended"],
      ["POST", "/partway"],
      ["POST", "/whole"],
    ] as const) {
      void fetch(`${at}${route}`, { method }).catch(() => null)
    }
    await Bun.sleep(50)
  })
  expect(took).toBeLessThan(1000)
  expect(done).toEqual(["left", "whole"])
})

test("a connection's refresh under way is saved: its provider has replaced the token", async () => {
  const key = randomBytes(32)
  mkdirSync(path.dirname(keyPath(dir)), { recursive: true, mode: 0o700 })
  writeFileSync(keyPath(dir), key, { mode: 0o600 })
  writeFileSync(`${keyPath(dir)}.wrapped`, "", { mode: 0o600 })
  const before = new Database(config.brain)
  importConnections(
    before,
    "switch-connections",
    key,
    new Map([
      ["client:spotify", JSON.stringify({ client_id: "client" })],
      ["spotify:me", JSON.stringify({ client: "spotify", refresh_token: "first" })],
    ]),
  )
  before.close()
  const answering = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        await Bun.sleep(200)
        return Response.json({ access_token: "access", refresh_token: "second" })
      },
      { preconnect: fetch.preconnect },
    ),
  )
  const core = Connections.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Stopping.layer,
        Layer.succeed(CoreConfig, config),
        Brain.layer({ path: config.brain, ...connectionsConfig }),
      ),
    ),
  )
  try {
    await Effect.runPromise(
      Effect.gen(function* refreshing() {
        const brain = yield* Brain
        yield* brain.ingest([
          {
            id: EventId.make("added"),
            type: ConnectionAdded.type,
            source: "connections",
            payload: { id: "spotify:me", provider: "spotify", account: "me", scopes: [] },
          },
        ])
        const connections = yield* Connections
        yield* Effect.forkDetach(connections.token("spotify:me"))
        yield* Effect.sleep(50)
      }).pipe(Effect.provide(core)),
    )
  } finally {
    answering.mockRestore()
  }
  const after = new Database(config.brain)
  expect(connectionStore(after, "switch-connections", key).read("spotify:me")).toContain("second")
  after.close()
})
