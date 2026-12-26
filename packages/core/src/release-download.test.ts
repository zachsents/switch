// Dec 25 20:39: a Mac on a slow link was still fetching a release's zip when its notarized one took
// its place. Each piece was read by the file's path, so past the end of the new one, half written,
// the body ended there as if whole, and the host filed "The bundle didn't unpack" for a good build.
import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { download, UnreachedError } from "./release.ts"
import { paced } from "./web.ts"

const MiB = 1024 * 1024
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true })
  }
})

const folder = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "release-download-"))
  dirs.push(dir)
  return dir
}

const sha = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")

/** `file` read as it's served, `change` made to it once the first piece is out. */
const readWhile = async (file: string, size: number, change: () => void) => {
  const reader = paced(file, 0, size).getReader()
  const pieces: Uint8Array[] = []
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- each piece after the one before
    const { done, value } = await reader.read()
    if (done) {
      return Buffer.concat(pieces)
    }
    pieces.push(value)
    if (pieces.length === 1) {
      change()
    }
  }
}

test("a build replaced or deleted while it's read is sent whole, as it was", async () => {
  const file = path.join(folder(), "host.zip")
  const old = new Uint8Array(8 * MiB).fill(1)
  const replaced = (size: number) => () => {
    writeFileSync(`${file}.part`, new Uint8Array(size).fill(2))
    renameSync(`${file}.part`, file)
  }
  const changes = [
    replaced(3 * MiB),
    replaced(9 * MiB),
    () => {
      rmSync(file)
    },
  ]
  for (const change of changes) {
    writeFileSync(file, old)
    // oxlint-disable-next-line no-await-in-loop -- one file, changed in turn
    expect(sha(await readWhile(file, old.length, change))).toBe(sha(old))
  }
})

test("a file cut short under its reader fails the read, never ends it as if whole", async () => {
  const file = path.join(folder(), "host.zip")
  writeFileSync(file, new Uint8Array(8 * MiB))
  const read = readWhile(file, 8 * MiB, () => {
    truncateSync(file, 3 * MiB)
  })
  expect(await read.catch(String)).toContain("short of")
})

test("a download that ends short of the size the core said was dropped, not a bad build", async () => {
  const into = path.join(folder(), "bundle.zip")
  const body = new Uint8Array(1000).fill(1)
  let sent = 400
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(new Blob([body.subarray(0, sent)]).stream(), {
        headers: { "Switch-Size": String(body.length) },
      }),
  })
  const url = `ws://127.0.0.1:${server.port}/hosts?token=t`
  try {
    expect(await download(url, "r", into).catch((error: unknown) => error)).toBeInstanceOf(
      UnreachedError,
    )
    sent = body.length
    expect(await download(url, "r", into)).toBe(sha(body))
  } finally {
    await server.stop(true)
  }
})
