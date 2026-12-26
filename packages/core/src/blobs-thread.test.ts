// A big blob moving through the core never holds its thread. Dec 19 10:28 a 2 GB blob served by
// GET /blobs went through an Effect stream, a few fibers per chunk, and the event loop was held
// 42.5 s; its upload before it was written by a writer on the thread. Each runs here with a ticker
// on the thread, its longest gap the measure.
import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Blobs } from "@switch/brain"
import type { BlobsShape } from "@switch/brain"
import { Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"

import { paced, passed, web } from "./web.ts"

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true })
  }
})

const folder = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "blobs-thread-"))
  dirs.push(dir)
  return dir
}

/** The longest the thread went without a turn while `work` ran, in ms. */
const longestGap = async (work: () => Promise<unknown>) => {
  let last = performance.now()
  let longest = 0
  const ticker = setInterval(() => {
    const now = performance.now()
    longest = Math.max(longest, now - last)
    last = now
  }, 1)
  try {
    await work()
  } finally {
    clearInterval(ticker)
  }
  return Math.max(longest, performance.now() - last)
}

/** What another process reading a URL got: its status and how many bytes. */
const curl = async (...args: string[]) => {
  const p = Bun.spawn([
    "curl",
    "-sS",
    "-o",
    "/dev/null",
    "-w",
    "%{http_code} %{size_download}",
    ...args,
  ])
  return await new Response(p.stdout).text()
}

const MiB = 1024 * 1024

test("a Web response goes to Bun as it is, its body never read through a stream on the thread", async () => {
  const dir = folder()
  const file = path.join(dir, "data")
  writeFileSync(file, "abc")
  const response = new Response(Bun.file(file), { status: 206, headers: { ETag: '"x"' } })
  const served = HttpServerResponse.toWeb(passed(response))
  // The same Response, so Bun sends the file itself.
  expect(served).toBe(response)
  const route = web(async () => await Promise.resolve(new Response(Bun.file(file))))
  const request = HttpServerRequest.fromWeb(new Request("http://core/blobs/x"))
  const answer = await Effect.runPromise(route(request))
  expect(answer.body._tag).toBe("Raw")
  expect(await HttpServerResponse.toWeb(answer).text()).toBe("abc")
})

test("a big file served this way comes whole, and a range as asked", async () => {
  const dir = folder()
  const file = path.join(dir, "big")
  writeFileSync(file, new Uint8Array(8 * MiB).fill(7))
  const answer = (request: Request) =>
    request.headers.has("range")
      ? new Response(Bun.file(file).slice(10, 20), {
          status: 206,
          headers: { "Content-Range": `bytes 10-19/${8 * MiB}` },
        })
      : new Response(Bun.file(file))
  const route = web(async (request) => await Promise.resolve(answer(request)))
  const server = Bun.serve({
    port: 0,
    fetch: async (request) =>
      HttpServerResponse.toWeb(await Effect.runPromise(route(HttpServerRequest.fromWeb(request)))),
  })
  try {
    // Read by another process, as a host or an extension reads one.
    expect(await curl(`${server.url.href}blobs/x`)).toBe(`200 ${8 * MiB}`)
    expect(await curl("-H", "Range: bytes=10-19", `${server.url.href}blobs/x`)).toBe("206 10")
  } finally {
    await server.stop(true)
  }
})

// Bun sends a file body with sendfile on the thread while the socket takes more; on Linux a reader
// as fast as the disk held the loop the whole send (1.7 to 4.9 s for 2 to 3 GB on the NUC).
test("a big file read as fast as the disk gives the thread its turns, every byte sent", async () => {
  const dir = folder()
  const file = path.join(dir, "big")
  writeFileSync(file, new Uint8Array(512 * MiB).fill(3))
  const blob = Bun.file(file)
  const server = Bun.serve({
    port: 0,
    fetch: (request) =>
      request.headers.has("range")
        ? new Response(paced(file, 5, 5 + 300 * MiB), {
            status: 206,
            headers: { "Content-Length": String(300 * MiB) },
          })
        : new Response(paced(file, 0, blob.size), {
            headers: { "Content-Length": String(blob.size) },
          }),
  })
  try {
    let whole = ""
    let range = ""
    const gap = await longestGap(async () => {
      whole = await curl(`${server.url.href}blobs/x`)
      range = await curl("-H", "Range: bytes=5-", `${server.url.href}blobs/x`)
    })
    expect(whole).toBe(`200 ${512 * MiB}`)
    expect(range).toBe(`206 ${300 * MiB}`)
    expect(gap).toBeLessThan(250)
  } finally {
    await server.stop(true)
  }
})

test("storing a big body gives the thread its turns, and keeps every byte", async () => {
  const blobs = await Effect.runPromise(
    Effect.gen(function* storing() {
      return yield* Blobs
    }).pipe(Effect.provide(Blobs.layer({ dir: folder() }))),
  )
  const bytes = new Uint8Array(160 * MiB)
  for (let i = 0; i < bytes.length; i += 4096) {
    bytes[i] = i % 251
  }
  // Every piece there at once, as a body that comes faster than the disk takes it.
  let stored: Awaited<ReturnType<typeof putOf>> | undefined
  const putOf = async (b: BlobsShape) => await Effect.runPromise(b.put(new Blob([bytes]).stream()))
  const gap = await longestGap(async () => {
    stored = await putOf(blobs)
  })
  expect(stored?.size).toBe(bytes.length)
  expect(String(stored?.hash)).toBe(new Bun.CryptoHasher("sha256").update(bytes).digest("hex"))
  expect(gap).toBeLessThan(250)
})
