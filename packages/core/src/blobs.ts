// Files over HTTP: PUT /blobs stores the body and says its hash, GET /blobs/:hash serves it, by range
// for video, and GET /blobs/:hash/light a model as a viewer draws it (light-mesh.ts), GET
// /blobs/:hash/small?side= a picture as a phone's chat does. One that may be cut off on its way up
// goes on from there (uploads.ts). A body sent
// with `Content-Encoding: gzip` is stored as it unzips, and a binary STL's gzip kept as its light
// copy (light-size.ts's LIGHT_GZ). Any page may
// read and write them, as the tailnet guards the port. `PUT /blobs?replaceable=1` stores one its
// storer drops with DELETE /blobs/:hash once a newer one replaces it (a web page's picture); DELETE
// leaves any other, and one anything else has (brain's blobs.ts).
import { existsSync } from "node:fs"
import { rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { gunzip } from "node:zlib"
import { yielding } from "@switch/agent"
import { Blobs, BLOB_MAX, hashOf, safeName } from "@switch/brain"
import type { BlobHash, BlobsShape } from "@switch/brain"
import { Effect, Layer, Option, Schema } from "effect"
import { HttpRouter } from "effect/http"

import { isUsdz, LIGHT, LIGHT_GZ, stlTriangles } from "./light-size.ts"
import { paced, web } from "./web.ts"
import { self } from "./self.ts"
import { uploads } from "./uploads.ts"
import type { Kept, Said } from "./uploads.ts"

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, PUT, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Content-Encoding, Range",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range",
}

type Uploads = ReturnType<typeof uploads>

const preflight = async () =>
  await Promise.resolve(new Response(null, { status: 204, headers: CORS }))

const unzip = promisify(gunzip)

/** What a zipped body may unzip to. */
const UNZIPPED_MAX = 256 * 1024 ** 2

/** A gzipped body's unzipped bytes, off the core's thread; null when it isn't gzip or unzips past
 * UNZIPPED_MAX. */
const unzipped = async (gz: Uint8Array) => {
  try {
    return new Uint8Array(await unzip(gz, { maxOutputLength: UNZIPPED_MAX }))
  } catch {
    return null
  }
}

/** A gzipped upload's gzip, beside its data as its light copy, when it's a binary STL. */
const keepLight = async (at: string, plain: Uint8Array, gz: Uint8Array) => {
  const kept = path.join(path.dirname(at), ".light.stl.gz")
  if (existsSync(kept) || stlTriangles(plain.byteLength, plain.subarray(0, 84)) === null) {
    return
  }
  const part = `${kept}.${crypto.randomUUID()}`
  await writeFile(part, gz)
  await rename(part, kept)
}

const put = (blobs: BlobsShape, sent: Uploads) => async (request: Request) => {
  const length = Number(request.headers.get("content-length") ?? "0")
  if (length > BLOB_MAX || request.body === null) {
    return Response.json({ error: "Too big" }, { status: 413, headers: CORS })
  }
  const asked = new URL(request.url).searchParams
  const upload = Option.getOrNull(uploadArgs(Object.fromEntries(asked)))
  if (upload !== null) {
    return progressed(await sent.put(upload.upload, upload.at, upload.of, request.body))
  }
  const replaceable = asked.get("replaceable") === "1"
  if ((request.headers.get("content-encoding") ?? "").toLowerCase() === "gzip") {
    return await putZipped(blobs, request, replaceable)
  }
  return await stored(blobs, request.body, replaceable)
}

const store = async (blobs: BlobsShape, body: ReadableStream<Uint8Array>, replaceable = false) =>
  await Effect.runPromise(
    blobs.put(body, { replaceable }).pipe(Effect.catch((error) => Effect.succeed(error))),
  )

/** What's said of a body: what it's stored as, or why it isn't. */
const answer = (kept: Kept) =>
  typeof kept === "string"
    ? Response.json({ error: kept }, { status: kept === "Disk full" ? 507 : 400, headers: CORS })
    : Response.json({ hash: kept.hash, bytes: kept.size }, { headers: CORS })

/** The body stored, and what's said of it. */
const stored = async (
  blobs: BlobsShape,
  body: ReadableStream<Uint8Array>,
  replaceable: boolean,
  then?: (hash: BlobHash) => Promise<void>,
) => {
  const kept = await store(blobs, body, replaceable)
  if (typeof kept !== "string") {
    await then?.(kept.hash)
  }
  return answer(kept)
}

const uploadArgs = Schema.decodeUnknownOption(
  Schema.Struct({
    upload: Schema.NonEmptyString,
    at: Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
    of: Schema.NumberFromString.check(
      Schema.isInt(),
      Schema.isBetween({ minimum: 1, maximum: BLOB_MAX }),
    ),
  }),
)

/** Of one sent in pieces (uploads.ts): how far it's got (`at`), or what a whole one's told. */
const progressed = (of: Said) =>
  "kept" in of ? answer(of.kept) : Response.json(of, { status: 409, headers: CORS })

const progress = (sent: Uploads) => async (request: Request) => {
  const id = new URL(request.url).searchParams.get("upload")
  if (id === null) {
    return Response.json({ error: "Which upload?" }, { status: 400, headers: CORS })
  }
  return progressed(await sent.asked(id))
}

/** A gzipped body, held whole (at most LIGHT_GZ): stored unzipped, its gzip kept as its light copy. */
const putZipped = async (blobs: BlobsShape, request: Request, replaceable: boolean) => {
  const gz = new Uint8Array(await request.arrayBuffer())
  if (gz.byteLength > LIGHT_GZ) {
    return Response.json({ error: "Too big zipped" }, { status: 413, headers: CORS })
  }
  const plain = await unzipped(gz)
  if (plain === null) {
    return Response.json({ error: "Not gzip" }, { status: 400, headers: CORS })
  }
  return await stored(blobs, new Blob([plain]).stream(), replaceable, async (hash) => {
    const at = await Effect.runPromise(blobs.path(hash))
    if (at !== null) {
      await keepLight(at, plain, gz)
    }
  })
}

/** Drops a replaceable one nothing else has; says whether it went. */
const drop = (blobs: BlobsShape) => async (request: Request) => {
  const hash = hashOf(new URL(request.url).pathname.split("/").at(-1) ?? "")
  if (hash === null) {
    return Response.json({ error: "No such blob" }, { status: 400, headers: CORS })
  }
  const dropped = await Effect.runPromise(blobs.drop(hash))
  return Response.json({ dropped }, { headers: CORS })
}

const RANGE = /^bytes=(?<from>\d*)-(?<to>\d*)$/u

const get = (blobs: BlobsShape) => async (request: Request) => {
  const url = new URL(request.url)
  const hash = hashOf(url.pathname.split("/").at(-1) ?? "")
  const name = url.searchParams.get("name")
  const at = hash === null ? null : await Effect.runPromise(blobs.path(hash))
  if (at === null) {
    return new Response("Gone", { status: 404, headers: CORS })
  }
  const file = Bun.file(at)
  const headers: Record<string, string> = {
    ...CORS,
    "Content-Type": url.searchParams.get("type") ?? "application/octet-stream",
    "Cache-Control": "private, max-age=31536000, immutable",
    "Accept-Ranges": "bytes",
    ETag: `"${hash}"`,
  }
  if (name !== null) {
    const disposition = url.searchParams.get("download") === null ? "inline" : "attachment"
    headers["Content-Disposition"] =
      `${disposition}; filename*=UTF-8''${encodeURIComponent(safeName(name))}`
  }
  const range = RANGE.exec(request.headers.get("range") ?? "")
  if (range === null) {
    return new Response(paced(at, 0, file.size), {
      headers: { ...headers, "Content-Length": String(file.size) },
    })
  }
  const { size } = file
  const from = range.groups?.from ?? ""
  const to = range.groups?.to ?? ""
  const start = from === "" ? Math.max(0, size - Number(to)) : Number(from)
  const end = from === "" || to === "" ? size - 1 : Math.min(Number(to), size - 1)
  if (start > end || start >= size) {
    return new Response(null, {
      status: 416,
      headers: { ...headers, "Content-Range": `bytes */${size}` },
    })
  }
  return new Response(paced(at, start, end + 1), {
    status: 206,
    headers: {
      ...headers,
      "Content-Range": `bytes ${start}-${end}/${size}`,
      "Content-Length": String(end - start + 1),
    },
  })
}

/** Models past this aren't read to be drawn: their corners alone would take several GB. */
const LIGHT_MAX = 1024 ** 3

const lightening = new Map<string, Promise<string | null>>()

/** This build run again: the compiled `switch`, else bun on its main.ts. */

/**
 * A model's light copy, kept gzipped beside its data (a dot file, so no name it's given meets it),
 * made once however many ask at a time: a binary STL, or a USDZ's as a GLB; null when the model is
 * light already or is neither.
 */
const lightOf = async (data: string) => {
  const file = Bun.file(data)
  const head = new Uint8Array(await file.slice(0, 1024).arrayBuffer())
  const usdz = isUsdz(head)
  const kept = path.join(path.dirname(data), usdz ? ".light.glb.gz" : ".light.stl.gz")
  if (existsSync(kept)) {
    return kept
  }
  // A binary STL light already, as its size says: itself, without a child to read it (a part
  // rebuilt as its slider moves asks for each new one at once).
  const triangles = stlTriangles(file.size, head.subarray(0, 84))
  if (!usdz && triangles !== null && triangles <= LIGHT) {
    return null
  }
  const making = lightening.get(kept)
  if (making !== undefined) {
    return await making
  }
  const made = (async () => {
    const part = `${kept}.${crypto.randomUUID()}`
    // Made by a child that gives way to the core (light-mesh.ts): seconds of work, never on its thread.
    const child = Bun.spawn(yielding([...self, "light", data, part]), {
      stdout: "ignore",
      stderr: "pipe",
    })
    const said = await new Response(child.stderr).text()
    if ((await child.exited) !== 0) {
      throw new Error(`Light copy failed: ${said.trim().split("\n").at(-1) ?? ""}`)
    }
    if (!existsSync(part)) {
      return null
    }
    await rename(part, kept)
    return kept
  })().finally(() => {
    lightening.delete(kept)
  })
  lightening.set(kept, made)
  return await made
}

/** A model as a viewer draws it: its light copy, else the model itself. */
const light = (blobs: BlobsShape) => async (request: Request) => {
  const url = new URL(request.url)
  const hash = hashOf(url.pathname.split("/").at(-2) ?? "")
  const at = hash === null ? null : await Effect.runPromise(blobs.path(hash))
  if (at === null) {
    return new Response("Gone", { status: 404, headers: CORS })
  }
  const kept = Bun.file(at).size > LIGHT_MAX ? null : await lightOf(at)
  if (kept === null) {
    return await get(blobs)(new Request(new URL(`/blobs/${hash}${url.search}`, url).toString()))
  }
  const headers: Record<string, string> = {
    ...CORS,
    "Content-Type": kept.endsWith(".glb.gz") ? "model/gltf-binary" : "model/stl",
    "Cache-Control": "private, max-age=31536000, immutable",
    ETag: `"${hash}-light"`,
  }
  const gz = Bun.file(kept)
  if ((request.headers.get("accept-encoding") ?? "").includes("gzip")) {
    return new Response(paced(kept, 0, gz.size), {
      headers: { ...headers, "Content-Encoding": "gzip", "Content-Length": String(gz.size) },
    })
  }
  return new Response(Bun.gunzipSync(new Uint8Array(await gz.arrayBuffer())), { headers })
}

/**
 * A picture's small copies, by their longest side in pixels: one in a chat, one a phone's width. A
 * screenshot is a tenth of itself, some 10 s sooner on one bar of LTE.
 */
const SMALL = [800, 1400] as const
/** A picture this size is as quick itself; one past either of the others isn't read, itself or unpacked. */
const SMALL_ALREADY = 48 * 1024
const PICTURE_MAX = 64 * 1024 ** 2
const PIXELS_MAX = 64_000_000

/** Small copies are made one at a time: a chat opened asks for all of its pictures' at once. */
let last: Promise<unknown> = Promise.resolve()
const inTurn = async <T>(make: () => Promise<T>) => {
  const before = last
  const own = (async () => {
    await before
    return await make()
  })()
  last = own.catch(() => null)
  return await own
}

/** A picture's bytes made small, none when it isn't one read here (HEIC, too big, or not a picture). */
const shrunk = async (data: string, side: number) => {
  try {
    return await new Bun.Image(data, { maxPixels: PIXELS_MAX })
      .resize(side, side, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 75 })
      .bytes()
  } catch (error) {
    if (error instanceof Error && "code" in error && String(error.code).startsWith("ERR_IMAGE_")) {
      return new Uint8Array()
    }
    throw error
  }
}

/**
 * A picture's small copy, kept beside its data (a dot file, so no name it's given meets it), made
 * once however many ask at a time. Null when it's no smaller than the picture, or there's none to
 * make: kept as an empty file, so that's known. Null too where it can't be kept, as on a full disk.
 */
const smallOf = async (data: string, side: number) => {
  const kept = path.join(path.dirname(data), `.small-${side}.webp`)
  if (!existsSync(kept)) {
    const made =
      lightening.get(kept) ??
      inTurn(async () => {
        const bytes = await shrunk(data, side)
        const part = `${kept}.${crypto.randomUUID()}`
        try {
          await writeFile(part, bytes.byteLength < Bun.file(data).size ? bytes : new Uint8Array())
          await rename(part, kept)
        } catch {
          await rm(part, { force: true })
        }
        return kept
      }).finally(() => {
        lightening.delete(kept)
      })
    lightening.set(kept, made)
    await made
  }
  return Bun.file(kept).size === 0 ? null : kept
}

/** A picture at least `side` pixels long when it's as big, else itself. */
const small = (blobs: BlobsShape) => async (request: Request) => {
  const url = new URL(request.url)
  const hash = hashOf(url.pathname.split("/").at(-2) ?? "")
  const at = hash === null ? null : await Effect.runPromise(blobs.path(hash))
  if (at === null) {
    return new Response("Gone", { status: 404, headers: CORS })
  }
  const { size } = Bun.file(at)
  const asked = Number(url.searchParams.get("side"))
  const side = SMALL.find((s) => s >= asked)
  const kept =
    side === undefined || size <= SMALL_ALREADY || size > PICTURE_MAX
      ? null
      : await smallOf(at, side)
  if (kept === null) {
    return await get(blobs)(new Request(new URL(`/blobs/${hash}${url.search}`, url).toString()))
  }
  const copy = Bun.file(kept)
  return new Response(paced(kept, 0, copy.size), {
    headers: {
      ...CORS,
      "Content-Type": "image/webp",
      "Cache-Control": "private, max-age=31536000, immutable",
      ETag: `"${hash}-small-${side}"`,
      "Content-Length": String(copy.size),
    },
  })
}

export const blobsRoute = Layer.unwrap(
  Blobs.pipe(
    Effect.map((blobs) => {
      const sent = uploads(async (body) => await store(blobs, body))
      return Layer.mergeAll(
        HttpRouter.add("PUT", "/blobs", web(put(blobs, sent))),
        HttpRouter.add("POST", "/blobs", web(put(blobs, sent))),
        HttpRouter.add("GET", "/blobs", web(progress(sent))),
        HttpRouter.add("OPTIONS", "/blobs", web(preflight)),
        HttpRouter.add("GET", "/blobs/:hash", web(get(blobs))),
        HttpRouter.add("DELETE", "/blobs/:hash", web(drop(blobs))),
        HttpRouter.add("GET", "/blobs/:hash/light", web(light(blobs))),
        HttpRouter.add("OPTIONS", "/blobs/:hash/light", web(preflight)),
        HttpRouter.add("GET", "/blobs/:hash/small", web(small(blobs))),
        HttpRouter.add("OPTIONS", "/blobs/:hash", web(preflight)),
      )
    }),
  ),
)
