// What a device is told of the credential it has (auth.ts).
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { BunHttpServer } from "@effect/platform-bun"
import { Brain } from "@switch/brain"
import { Effect, Layer } from "effect"
import { HttpRouter, HttpServer } from "effect/http"

import { authLayer, authRoutes } from "./auth.ts"
import { CoreConfig } from "./config.ts"
import { credentialsConfig } from "./credentials.ts"
import { Stopping } from "./stopping.ts"

const dir = mkdtempSync(path.join(tmpdir(), "auth-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** What `/auth/self` says, of a core that listens at `host`. */
const self = async (host: string) => {
  const config = Layer.succeed(CoreConfig, {
    host,
    port: 4871,
    dir,
    brain: ":memory:",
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
  })
  const core = HttpRouter.serve(Layer.mergeAll(authLayer, authRoutes), {
    disableListenLog: true,
    disableLogger: true,
  }).pipe(
    Layer.provideMerge(
      BunHttpServer.layer({ hostname: "127.0.0.1", port: 0, gracefulShutdownTimeout: 0 }),
    ),
    Layer.provide(
      Layer.mergeAll(
        Stopping.layer,
        config,
        Brain.layer({ path: ":memory:", ...credentialsConfig }),
      ),
    ),
  )
  return await Effect.runPromise(
    Effect.gen(function* asking() {
      const at = HttpServer.formatAddress((yield* HttpServer.HttpServer).address)
      return yield* Effect.promise(async (): Promise<unknown> => {
        const response = await fetch(`${at}/auth/self`)
        return await response.json()
      })
    }).pipe(Effect.provide(core)),
  )
}

test("a device is told where the core is reached itself, unless only its own machine can", async () => {
  const none = { id: "", kind: "none", scopes: [] }
  expect(await self("0.0.0.0")).toEqual({ ...none, core: "http://core-box:4871" })
  expect(await self("127.0.0.1")).toEqual(none)
})
