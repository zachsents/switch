// A Web fetch handler as a route.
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
 */
export const paced = (file: Blob) => {
  let at = 0
  return new ReadableStream(
    {
      type: "bytes",
      async pull(controller) {
        if (at >= file.size) {
          controller.close()
          return
        }
        const piece = await file.slice(at, Math.min(at + PIECE, file.size)).bytes()
        at += piece.byteLength
        if (piece.byteLength === 0) {
          controller.close()
          return
        }
        controller.enqueue(piece)
      },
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

export const web =
  (fetch: (request: Request) => Promise<Response>) =>
  (request: HttpServerRequest.HttpServerRequest) =>
    HttpServerRequest.toWeb(request).pipe(
      Effect.flatMap((r) => Effect.promise(async () => await fetch(r))),
      Effect.map(passed),
      Effect.orElseSucceed(() => HttpServerResponse.text("Bad request", { status: 400 })),
    )
