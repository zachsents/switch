// A Web fetch handler as a route.
import { open } from "node:fs/promises"
import type { FileHandle } from "node:fs/promises"

import { Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"

/** A file's piece read at a time: a MiB, read by the runtime's file threads. */
const PIECE = 1024 * 1024

/**
 * A file as a response's body, a piece read off the thread for each the client takes. Bun sends a
 * file given as it is with sendfile on the core's thread, writing on while the socket takes more:
 * a reader as fast as the disk held the event loop the whole send (a 2 GB blob read on the NUC
 * itself, 4.4 s, Dec 19 12:40), and a stream of the file the same. Each piece here waits on its
 * read, so the thread has its turn between them.
 *
 * The file is opened once and read through that, so one replaced or deleted meanwhile is still sent
 * as it was: opened again for each piece, a release's zip replaced mid-download (Dec 25 20:39) ended
 * a host's download short. A file cut short under its reader fails the response, never ends it.
 */
export const paced = (file: string, from: number, to: number) => {
  let at = from
  let opened: Promise<FileHandle> | null = null
  const close = async () => {
    const handle = await opened?.catch(() => null)
    await handle?.close()
  }
  return new ReadableStream(
    {
      type: "bytes",
      async pull(controller) {
        if (at >= to) {
          await close()
          controller.close()
          return
        }
        try {
          opened ??= open(file)
          const handle = await opened
          const piece = new Uint8Array(Math.min(PIECE, to - at))
          const { bytesRead } = await handle.read(piece, 0, piece.byteLength, at)
          if (bytesRead === 0) {
            throw new Error(`${file} ended at ${at}, short of ${to}`)
          }
          at += bytesRead
          controller.enqueue(piece.subarray(0, bytesRead))
        } catch (error) {
          await close()
          throw error
        }
      },
      cancel: close,
    },
    { highWaterMark: 0 },
  )
}

/**
 * A Web Response as the route's, handed to Bun as it is. `HttpServerResponse.fromWeb` would read
 * its body into an Effect stream and back out to a ReadableStream, a few fibers per chunk on the
 * core's thread: serving a 2 GB blob that way held the event loop 42.5 s (Dec 19 10:28), as a
 * client that reads fast never lets the chain of pulls give way. A file's body goes as `paced`.
 */
export const passed = (response: Response) =>
  HttpServerResponse.raw(response, { status: response.status, statusText: response.statusText })

/** What a JSON answer this long is zipped for: less fits a packet or two as it is. */
const ZIPPED = 1024

/** `fetch`, its JSON zipped for a client that takes it: a widget's is mostly the same few words. */
export const zipped =
  (fetch: (request: Request) => Promise<Response>) =>
  async (request: Request): Promise<Response> => {
    const response = await fetch(request)
    const { headers } = response
    if (
      !(request.headers.get("accept-encoding") ?? "").includes("gzip") ||
      headers.get("content-type")?.startsWith("application/json") !== true ||
      headers.has("content-encoding")
    ) {
      return response
    }
    const body = new Uint8Array(await response.arrayBuffer())
    if (body.byteLength < ZIPPED) {
      return new Response(body, response)
    }
    const out = new Response(Bun.gzipSync(body), response)
    out.headers.set("content-encoding", "gzip")
    out.headers.delete("content-length")
    return out
  }

export const web =
  (fetch: (request: Request) => Promise<Response>) =>
  (request: HttpServerRequest.HttpServerRequest) =>
    HttpServerRequest.toWeb(request).pipe(
      Effect.flatMap((r) => Effect.promise(async () => await fetch(r))),
      Effect.map(passed),
      Effect.orElseSucceed(() => HttpServerResponse.text("Bad request", { status: 400 })),
    )
