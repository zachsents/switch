// A file sent in pieces (uploads.ts), as a phone's is over a link that drops.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { BunHttpServer } from "@effect/platform-bun"
import { Blobs } from "@switch/brain"
import { Effect, Layer, ManagedRuntime } from "effect"
import { HttpRouter } from "effect/http"

import { blobsRoute } from "./blobs.ts"
import { uploads } from "./uploads.ts"

const dir = mkdtempSync(path.join(tmpdir(), "uploads-"))

const freePort = async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
  const { port } = server
  await server.stop(true)
  return port ?? 0
}

const port = await freePort()
const at = `http://127.0.0.1:${port}/blobs`
const served = ManagedRuntime.make(
  HttpRouter.serve(blobsRoute, { disableLogger: true }).pipe(
    Layer.provide(Blobs.layer({ dir })),
    Layer.provide(BunHttpServer.layer({ hostname: "127.0.0.1", port, gracefulShutdownTimeout: 0 })),
  ),
)
beforeAll(async () => {
  await served.runPromise(Effect.void)
})
afterAll(async () => {
  await served.dispose()
  rmSync(dir, { recursive: true, force: true })
})

const file = crypto.getRandomValues(new Uint8Array(60_000))
const whole = {
  hash: new Bun.CryptoHasher("sha256").update(file).digest("hex"),
  bytes: file.byteLength,
}

/** `sent` bytes of it brought by a request that says it has the rest from `from`, on a socket of its own. */
const partly = async (id: string, from: number, sent: number) => {
  const socket = await Bun.connect({
    hostname: "127.0.0.1",
    port,
    socket: {
      data: (s) => {
        s.flush()
      },
    },
  })
  socket.write(
    `PUT /blobs?upload=${id}&at=${from}&of=${file.byteLength} HTTP/1.1\r\nHost: core\r\nContent-Length: ${file.byteLength - from}\r\n\r\n`,
  )
  socket.write(file.subarray(from, from + sent))
  await Bun.sleep(50)
  return socket
}

const asked = async (id: string) => {
  const response = await fetch(`${at}?upload=${id}`)
  return { status: response.status, body: await response.json() }
}

const rest = async (id: string, from: number) => {
  const response = await fetch(`${at}?upload=${id}&at=${from}&of=${file.byteLength}`, {
    method: "PUT",
    body: file.subarray(from),
  })
  return { status: response.status, body: await response.json() }
}

test("one whose link drops goes on from what came, and is told what it's stored as again", async () => {
  expect(await asked("a")).toEqual({ status: 409, body: { at: 0 } })
  const socket = await partly("a", 0, 20_000)
  socket.end()
  await Bun.sleep(50)
  expect(await asked("a")).toEqual({ status: 409, body: { at: 20_000 } })
  const again = await partly("a", 20_000, 15_000)
  again.end()
  await Bun.sleep(50)
  expect(await rest("a", 35_000)).toEqual({ status: 200, body: whole })
  expect(await asked("a")).toEqual({ status: 200, body: whole })
})

test("one whose link hangs is taken over, and takes nothing more from it", async () => {
  const hung = await partly("b", 0, 20_000)
  expect(await asked("b")).toEqual({ status: 409, body: { at: 20_000 } })
  hung.write(file.subarray(20_000, 30_000))
  await Bun.sleep(50)
  expect(await rest("b", 20_000)).toEqual({ status: 200, body: whole })
  hung.end()
})

test("one taken over from a link that still brings it, then cut, goes on from what both brought", async () => {
  const slow = await partly("e", 0, 20_000)
  expect(await asked("e")).toEqual({ status: 409, body: { at: 20_000 } })
  slow.write(file.subarray(20_000, 25_000))
  const next = await partly("e", 20_000, 15_000)
  slow.write(file.subarray(25_000, 30_000))
  slow.end()
  await Bun.sleep(50)
  next.write(file.subarray(35_000, 40_000))
  await Bun.sleep(50)
  next.end()
  await Bun.sleep(50)
  expect(await asked("e")).toEqual({ status: 409, body: { at: 40_000 } })
  expect(await rest("e", 40_000)).toEqual({ status: 200, body: whole })
})

test("one sent from elsewhere than it's got to is told where that is", async () => {
  const socket = await partly("c", 0, 20_000)
  expect(await rest("c", 30_000)).toEqual({ status: 409, body: { at: 20_000 } })
  expect(await rest("c", 20_000)).toEqual({ status: 200, body: whole })
  socket.end()
})

test("one the store refuses before it reads any is told why, each time it's sent", async () => {
  const full = uploads(async () => await Promise.resolve("Disk full"))
  const send = async () => await full.put("d", 0, file.byteLength, new Blob([file]).stream())
  expect(await send()).toEqual({ kept: "Disk full" })
  expect(await send()).toEqual({ kept: "Disk full" })
})
