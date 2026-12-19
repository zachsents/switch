// A Web fetch handler as a route.
import { Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"

/**
 * A Web Response as the route's, handed to Bun as it is. `HttpServerResponse.fromWeb` would read
 * its body into an Effect stream and back out to a ReadableStream, a few fibers per chunk on the
 * core's thread: serving a 2 GB blob that way held the event loop 42.5 s (Dec 19 10:28), as a
 * client that reads fast never lets the chain of pulls give way. As it is, Bun sends a file's body
 * itself, off the thread.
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
