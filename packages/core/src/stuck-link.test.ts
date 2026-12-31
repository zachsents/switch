// A host's link whose sends stop arriving is dropped and dialed again, whatever still comes the other
// way. Dec 30: a Mac's kernel stopped sending one socket's bytes. The core's frames still came in on
// it, and the bulk's socket beside it still sent, so each end took the link as alive for 16 minutes
// and every turn placed on that Mac waited on it. What the Mac says of its sockets meanwhile is kept,
// as nothing says why once they're gone.
import { expect, test } from "bun:test"
import { once } from "node:events"
import net from "node:net"
import { tmpdir } from "node:os"
import { BunHttpServer } from "@effect/platform-bun"
import { flushErrors, sendErrorsTo } from "@switch/brain"
import { Effect, Layer, Schedule, Stream } from "effect"
import { HttpRouter, HttpServer } from "effect/http"

import { CoreConfig } from "./config.ts"
import type { CoreConfigShape } from "./config.ts"
import { dial } from "./host.ts"
import type { HostShape } from "./host.ts"
import type { Link, ToCore } from "./link.ts"
import { bulkRoute, linkRoute, Runtime } from "./runtime.ts"

const BEAT_MS = 50
const SILENT_MS = 1500

/** A relay to `port` that can stop taking what the client sends on a path, and passes on the rest. */
const relayTo = async (port: number) => {
  const clients = new Map<string, net.Socket>()
  const server = net.createServer((client) => {
    const core = net.connect({ port, host: "127.0.0.1" })
    client.once("data", (d) => {
      clients.set(d.toString("latin1").split(/[ ?]/u)[1] ?? "", client)
    })
    client.on("data", (d) => {
      core.write(d)
    })
    core.on("data", (d) => {
      client.write(d)
    })
    client.on("close", () => {
      core.destroy()
    })
    core.on("close", () => {
      client.end()
    })
    for (const s of [client, core]) {
      s.on("error", () => {})
    }
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  return {
    port: typeof address === "object" ? address?.port : undefined,
    stall: (path: string) => clients.get(path)?.pause(),
    close: () => {
      for (const client of clients.values()) {
        client.destroy()
      }
      server.close()
    },
  }
}

const unused = Effect.die(new Error("Not here"))
const config: CoreConfigShape = {
  host: "127.0.0.1",
  port: 0,
  dir: tmpdir(),
  brain: "",
  blobs: { dir: tmpdir() },
  cwd: tmpdir(),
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

const often = Schedule.spaced(20)

/** A host with something to say on its bulk all the time. */
const host: HostShape = {
  connect: Effect.succeed({
    send: () => {},
    receive: Stream.concat(
      Stream.succeed<ToCore>({ t: "hello", machine: "mac", os: "macos", provides: [] }),
      Stream.never,
    ),
    split: () =>
      Stream.repeat(
        Stream.succeed<ToCore>({ t: "rpc", extension: "camera", run: 1, message: {} }),
        often,
      ),
  }),
  report: () => false,
  leave: () => {},
}

test.each(["/hosts", "/hosts/bulk"])(
  "a link that stops sending on %s is dialed again",
  async (path) => {
    const said: string[] = []
    sendErrorsTo(
      (reports) => {
        said.push(...reports.map((r) => r.stack))
        return true
      },
      { machine: "mac", version: "dev" },
    )
    // Each link as it comes, and how much of the bulk it has brought.
    const [first, again] = [
      Promise.withResolvers<{ bulk: number }>(),
      Promise.withResolvers<{ bulk: number }>(),
    ]
    let links = 0
    // A core with something to say on the link all the time.
    const serve = (link: Link) => {
      const mine = { bulk: 0 }
      const saying = Effect.repeat(
        Effect.sync(() => {
          link.send({ t: "beat" })
        }),
        often,
      )
      const hearing = link.receive.pipe(
        Stream.runForEach((m) =>
          Effect.sync(() => {
            if (m.t === "hello") {
              links += 1
              const linked = links === 1 ? first : again
              linked.resolve(mine)
            } else if (m.t === "rpc") {
              mine.bulk += 1
            }
          }),
        ),
      )
      return Effect.asVoid(Effect.raceFirst(hearing, saying))
    }
    const core = HttpRouter.serve(Layer.mergeAll(linkRoute(SILENT_MS), bulkRoute), {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(
      Layer.provideMerge(
        BunHttpServer.layer({ hostname: "127.0.0.1", port: 0, gracefulShutdownTimeout: 0 }),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(CoreConfig, config),
          Layer.succeed(Runtime, {
            serve,
            machines: unused,
            install: () => unused,
            update: () => unused,
            place: () => unused,
            remove: () => unused,
            dialed: () => unused,
            tail: () => unused,
            vet: () => unused,
            tell: () => unused,
            linked: unused,
            linking: Stream.empty,
          }),
        ),
      ),
    )
    await Effect.runPromise(
      Effect.gen(function* stalling() {
        const { port } = new URL(HttpServer.formatAddress((yield* HttpServer.HttpServer).address))
        const relay = yield* Effect.promise(async () => await relayTo(Number(port)))
        yield* Effect.forkScoped(
          dial(host, Effect.succeed(`ws://127.0.0.1:${relay.port}/hosts`), {
            beatMs: BEAT_MS,
            silentMs: SILENT_MS,
            look: async () => await Promise.resolve("130 KB unsent"),
          }),
        )
        const stuck = yield* Effect.promise(async () => await first.promise)
        const before = stuck.bulk
        relay.stall(path)
        yield* Effect.promise(async () => await again.promise)
        // The bulk came all along when it's the link's own socket that stopped.
        expect(stuck.bulk - before > 5).toBe(path === "/hosts")
        yield* Effect.promise(flushErrors)
        expect(said).toEqual(["130 KB unsent"])
        relay.close()
      }).pipe(Effect.scoped, Effect.provide(core)),
    )
  },
  20_000,
)
