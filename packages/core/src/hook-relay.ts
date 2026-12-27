// Claude Code's HTTP hooks on a machine besides the core's. It refuses a hook whose address resolves
// to a private one, the tailnet's among them ("HTTP hook blocked: … (private/link-local address).
// Loopback (127.0.0.1, ::1) is allowed for local dev."), so with the core on another
// machine none ran (77,000 refused, Nov 30 to Dec 26): no memory before a call, no subagent's step.
// Its host takes them on loopback and passes them to the core, which checks each one's token as it
// does any: the relay holds no credential, and passes nothing but these two paths.

import { Effect } from "effect"

const PATHS = new Set(["/hooks/pre-tool", "/hooks/stop"])

/** How long the core has to answer: past its own bound (autonomy hooks.ts `LOOK`), with the wire. */
const WAIT_MS = 2500
/** After a core that let one go unanswered, how long the next are let through without asking. */
const QUIET_MS = 15_000

const away = () => new Response(null, { status: 503 })

export interface HookRelay {
  readonly port: number
  readonly stop: () => Promise<void>
}

/**
 * Serves the hooks on 127.0.0.1, on a port of its own, for `core`. A core that's away or slow is
 * answered for with a 503, which Claude Code lets the call through on; one that took `waitMs` isn't
 * asked again for `quietMs`, so a stalled core costs a turn one wait, never one a call.
 */
export const hookRelay = (core: string, waitMs = WAIT_MS, quietMs = QUIET_MS): HookRelay => {
  let quietUntil = 0
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const { pathname, search } = new URL(request.url)
      if (request.method !== "POST" || !PATHS.has(pathname)) {
        return new Response(null, { status: 404 })
      }
      if (performance.now() < quietUntil) {
        return away()
      }
      const signal = AbortSignal.timeout(waitMs)
      try {
        const res = await fetch(new URL(`${pathname}${search}`, core), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: await request.text(),
          redirect: "error",
          signal,
        })
        const said = await res.text()
        return new Response(said, {
          status: res.status,
          headers: { "content-type": "application/json" },
        })
      } catch {
        if (signal.aborted) {
          quietUntil = performance.now() + quietMs
          console.warn(
            `The core left a hook unanswered for ${waitMs} ms: none asked for ${quietMs}`,
          )
        }
        return away()
      }
    },
  })
  return {
    port: server.port ?? 0,
    stop: async () => {
      await server.stop(true)
    },
  }
}

/**
 * What a host that takes turns says of its hooks (link.ts `hooks`): the port it relays them on while
 * it runs, or nothing when it couldn't, or takes none.
 */
export const relayedHooks = (options: { readonly core: string; readonly turns?: unknown }) =>
  options.turns === undefined
    ? Effect.succeed({})
    : Effect.acquireRelease(
        Effect.try(() => hookRelay(options.core)),
        (relay) => Effect.promise(relay.stop),
      ).pipe(
        Effect.map((relay) => ({ hooks: relay.port })),
        Effect.catchCause((cause) =>
          Effect.logWarning(
            "The hooks' relay didn't start: turns here run without them",
            cause,
          ).pipe(Effect.as({})),
        ),
      )
