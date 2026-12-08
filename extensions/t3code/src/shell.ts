// T3 Code's own push: its server's websocket, subscribed to the orchestration shell (every project
// and thread, as each changes). Each change wakes a look, so nothing is asked on a clock while the
// socket is up. The socket speaks Effect RPC as JSON: one request, then chunks, each acknowledged
// before the next comes. T3 Code not running is waited out on its runtime file, which it writes as
// it starts; a socket that closes is opened again, a second later at first, then backing off to a
// minute.
import { watch } from "node:fs"
import path from "node:path"
import { Data, Effect, Schedule } from "effect"

import { RUNTIME_FILE } from "./t3.ts"
import type { T3 } from "./t3.ts"

/** The orchestration protocol the socket speaks; a server on another answers 426. */
const PROTOCOL = "2"
const SUBSCRIBE = "orchestration.subscribeShell"
/** The server writes something at least every 20 s; this long without a frame is a dead socket. */
const SILENT_MS = 65_000
/** Down this long while T3 Code runs is trouble, not a reconnect. */
const DOWN_MS = 2 * 60_000

class Closed extends Data.TaggedError("Closed")<{ readonly reason: string }> {}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/** The runtime file changed: T3 Code started, restarted or quit. */
const runtimeChanged = Effect.callback<null, Closed>((resume) => {
  const dir = path.dirname(RUNTIME_FILE)
  const name = path.basename(RUNTIME_FILE)
  try {
    const watcher = watch(dir, (_, file) => {
      if (file === name) {
        watcher.close()
        resume(Effect.succeed(null))
      }
    })
    return Effect.sync(() => {
      watcher.close()
    })
  } catch (error) {
    resume(Effect.fail(new Closed({ reason: `can't watch ${dir}: ${String(error)}` })))
    return Effect.void
  }
})

export interface Shell {
  /** Follows the shell for good; each change calls `wake`. */
  readonly follow: Effect.Effect<void>
  /** Whether the socket is up and caught up. */
  readonly live: () => boolean
  /** Why it's been down a while T3 Code runs; null when it's up or T3 Code is off. */
  readonly down: () => string | null
}

export const makeShell = (t3: T3, wake: () => void): Shell => {
  let live = false
  let downSince = Date.now()
  let lastError: string | null = null
  let failures = 0

  /**
   * One socket, from open to close: a close after it was live succeeds (so the next one starts
   * without the backoff), any other ends in `Closed`.
   */
  const session = (origin: string, token: string) =>
    Effect.callback<null, Closed>((resume) => {
      let socket: WebSocket
      try {
        const url = new URL("/ws", origin)
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
        url.searchParams.set("orchestrationProtocol", PROTOCOL)
        socket = new WebSocket(url.href, { headers: { authorization: `Bearer ${token}` } })
      } catch (error) {
        resume(Effect.fail(new Closed({ reason: String(error) })))
        return Effect.void
      }
      let silence: ReturnType<typeof setTimeout> | undefined
      const heard = () => {
        clearTimeout(silence)
        silence = setTimeout(() => {
          socket.close(4000, "silent")
        }, SILENT_MS)
      }
      let over = false
      const end = (reason: string) => {
        clearTimeout(silence)
        if (over) {
          return
        }
        over = true
        const was = live
        live = false
        lastError = reason
        if (was) {
          downSince = Date.now()
          resume(Effect.succeed(null))
        } else {
          resume(Effect.fail(new Closed({ reason })))
        }
      }
      socket.addEventListener("open", () => {
        heard()
        socket.send(
          JSON.stringify({ _tag: "Request", id: "1", tag: SUBSCRIBE, payload: {}, headers: [] }),
        )
      })
      socket.addEventListener("message", (m) => {
        heard()
        let msg: unknown
        try {
          msg = JSON.parse(String(m.data))
        } catch {
          return
        }
        if (!isRecord(msg)) {
          return
        }
        if (msg._tag === "Chunk" && Array.isArray(msg.values)) {
          socket.send(JSON.stringify({ _tag: "Ack", requestId: msg.requestId }))
          for (const v of msg.values) {
            const kind = isRecord(v) && typeof v.kind === "string" ? v.kind : ""
            if (kind === "synchronized" || kind === "snapshot") {
              live = true
              failures = 0
              lastError = null
            }
            if (kind === "snapshot" || kind.startsWith("thread.") || kind.startsWith("project.")) {
              wake()
            }
          }
        } else if (msg._tag === "Exit" || msg._tag === "Defect") {
          socket.close(1000, "ended")
          end(`the shell stream ended: ${JSON.stringify(msg).slice(0, 200)}`)
        }
      })
      socket.addEventListener("close", (e) => {
        end(`socket closed (${e.code}${e.reason === "" ? "" : ` ${e.reason}`})`)
      })
      return Effect.sync(() => {
        clearTimeout(silence)
        socket.close()
      })
    })

  /** A socket's life, then T3 Code's runtime file awaited when it's off. */
  const once = Effect.gen(function* oneSession() {
    if (!t3.running()) {
      live = false
      yield* runtimeChanged
      return
    }
    const auth = yield* Effect.tryPromise({
      try: async () => await t3.socketAuth(),
      catch: (e) => new Closed({ reason: String(e) }),
    })
    yield* session(auth.origin, auth.token).pipe(
      Effect.tapError((e) =>
        Effect.sync(() => {
          lastError = e.reason
          failures += 1
          // A credential the server stopped taking is minted again after a few refusals.
          if (failures % 3 === 0) {
            t3.renewSocket()
          }
        }),
      ),
    )
  })

  const follow = once.pipe(
    // A reconnect: a second after a close, doubling to a minute while it keeps failing.
    Effect.retry(Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("1 minute")])),
    Effect.ignore,
    Effect.forever,
  )

  return {
    follow,
    live: () => live,
    down: () =>
      !live && t3.running() && Date.now() - downSince > DOWN_MS
        ? `no push from T3 Code: ${lastError ?? "not connected"}`
        : null,
  }
}
