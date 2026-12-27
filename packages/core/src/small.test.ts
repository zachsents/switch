// A picture as a phone's chat draws it (blobs.ts), and JSON zipped (web.ts): on one bar of LTE a
// 943 KB screenshot was 15 s to draw 780 pixels of (Dec 26).
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { BunHttpServer } from "@effect/platform-bun"
import { Blobs } from "@switch/brain"
import { Effect, Layer, ManagedRuntime, Schema } from "effect"
import { HttpRouter } from "effect/http"

import { blobsRoute } from "./blobs.ts"
import { zipped } from "./web.ts"

const dir = mkdtempSync(path.join(tmpdir(), "small-"))

const freePort = async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
  const { port } = server
  await server.stop(true)
  return port ?? 0
}

const port = await freePort()
const at = `http://127.0.0.1:${port}`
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

/** A picture of coarse grain, `width` by `height`, as a PNG. */
const png = async (width: number, height: number) => {
  const out = new Uint8Array(54 + width * height * 4)
  const head = new DataView(out.buffer)
  out.set([66, 77])
  head.setUint32(2, out.length, true)
  head.setUint32(10, 54, true)
  head.setUint32(14, 40, true)
  head.setInt32(18, width, true)
  head.setInt32(22, -height, true)
  head.setUint16(26, 1, true)
  head.setUint16(28, 32, true)
  for (let i = 0; i < width * height; i += 1) {
    const grain = Math.imul(Math.floor(i / 3), 2_654_435_761)
    const v = 200 + (Math.abs(Math.trunc(grain / 2 ** 24)) % 32)
    out.set([v, v, 240, 255], 54 + i * 4)
  }
  return new Uint8Array(await new Bun.Image(out).png().bytes())
}

const hashIn = Schema.decodeUnknownSync(Schema.Struct({ hash: Schema.String }))
const store = async (body: Uint8Array<ArrayBuffer>) => {
  const put = await fetch(`${at}/blobs`, { method: "PUT", body })
  return hashIn(await put.json()).hash
}
const get = async (hash: string, side: number) => {
  const r = await fetch(`${at}/blobs/${hash}/small?side=${side}&type=image/png`)
  return { type: r.headers.get("content-type"), bytes: new Uint8Array(await r.arrayBuffer()) }
}

test("a picture is sent as small as it's drawn, made once however many ask", async () => {
  const picture = await png(1290, 2000)
  const hash = await store(picture)
  const [chat, again, wide] = await Promise.all([get(hash, 780), get(hash, 780), get(hash, 1320)])
  expect(chat.type).toBe("image/webp")
  expect(chat.bytes.length).toBeLessThan(picture.length / 4)
  expect(again.bytes).toEqual(chat.bytes)
  expect(await new Bun.Image(chat.bytes).metadata()).toMatchObject({ width: 516, height: 800 })
  expect(await new Bun.Image(wide.bytes).metadata()).toMatchObject({ height: 1400 })
  expect(readdirSync(path.join(dir, hash)).toSorted()).toEqual([
    ".small-1400.webp",
    ".small-800.webp",
    "data",
  ])
  // Larger than any copy is itself.
  expect(await get(hash, 4000)).toEqual({ type: "image/png", bytes: picture })
})

test("what's small already, or no picture read here, is itself", async () => {
  const icon = await png(24, 24)
  expect(await get(await store(icon), 780)).toEqual({ type: "image/png", bytes: icon })
  const other = new Uint8Array(100_000).fill(7)
  const hash = await store(other)
  expect(await get(hash, 780)).toEqual({ type: "image/png", bytes: other })
  // And known to be, not tried at each ask.
  expect(readdirSync(path.join(dir, hash)).toSorted()).toEqual([".small-800.webp", "data"])
})

const ask = async (headers: Record<string, string>, response: Response) =>
  await zipped(async () => await Promise.resolve(response))(new Request(at, { headers }))

test("JSON is zipped for a client that takes it, and nothing else is", async () => {
  const body = { words: "the same few words ".repeat(400) }
  const gzip = { "accept-encoding": "gzip, deflate" }
  const sent = await ask(gzip, Response.json(body))
  expect(sent.headers.get("content-encoding")).toBe("gzip")
  const bytes = new Uint8Array(await sent.arrayBuffer())
  expect(bytes.length).toBeLessThan(400)
  expect(JSON.parse(new TextDecoder().decode(Bun.gunzipSync(bytes)))).toEqual(body)
  const plain = await ask({}, Response.json(body, { status: 404 }))
  expect([plain.status, plain.headers.get("content-encoding")]).toEqual([404, null])
  const short = await ask(gzip, Response.json({ ok: true }))
  expect(short.headers.get("content-encoding")).toBe(null)
  expect(await short.json()).toEqual({ ok: true })
})
