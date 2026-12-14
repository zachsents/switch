// One app's own MCP server (`<app> mcp`) as a child on stdio: requests to it under ids of its own,
// its answers back as promises, everything else it says to `heard`.
import { isJson } from "switch-ext-kit"
import type { Json } from "switch-ext-kit"

export const parse = (line: string): Json | null => {
  try {
    const m: unknown = JSON.parse(line)
    return isJson(m) ? m : null
  } catch {
    return null
  }
}

export const lines = async (stream: ReadableStream<Uint8Array>, each: (line: string) => void) => {
  const decoder = new TextDecoder()
  let rest = ""
  for await (const chunk of stream) {
    rest += decoder.decode(chunk, { stream: true })
    const all = rest.split("\n")
    rest = all.pop() ?? ""
    for (const line of all) {
      if (line.trim() !== "") {
        each(line)
      }
    }
  }
}

/** When an exited child starts again: after `first` ms, doubling to `cap`; a run of `steady` ms
 * or longer starts the count over. `quick` exits in a row, each sooner than `steady`, is failing. */
export interface Restart {
  readonly first: number
  readonly cap: number
  readonly steady: number
  readonly quick: number
}
export const RESTART: Restart = { first: 2000, cap: 5 * 60_000, steady: 60_000, quick: 3 }

export interface Child {
  /** Its prefix to the extension: `tasks`, so `tick` is `tasks_tick`. */
  readonly prefix: string
  /** Its name to people: `Tasks`. */
  readonly name: string
  /** Sends a request; `sent` hears its id here first. Resolves with the whole response. */
  readonly request: (method: string, params: Json, sent?: (id: number) => void) => Promise<Json>
  /** Writes one message as it is: a notification, or an answer to its own request. */
  readonly send: (m: Json) => void
  /** Ends it for good: it isn't started again. */
  readonly kill: () => void
  /** Its process isn't running now (it may be starting again). */
  readonly exited: () => boolean
  /** What's wrong, while it keeps exiting or its binary is gone; null otherwise. */
  readonly failing: () => string | null
}

/** One app's `<binary> mcp`, started again whenever it exits (an app reinstalled, a crash), with
 * the client's `initialize` and `notifications/initialized` said to it again first. `locate`
 * finds its binary afresh at each start; `changed` hears its `failing` change. */
export const spawnChild = (
  app: { readonly prefix: string; readonly name: string },
  locate: () => string | undefined,
  heard: (m: Json, child: Child) => void,
  changed: () => void = () => {
    /* empty */
  },
  restart: Restart = RESTART,
): Child => {
  const { prefix, name } = app
  let proc: Bun.Subprocess<"pipe", "pipe", "inherit"> | null = null
  /** Requests wait on this before they're written: a new run's `initialize` said again. */
  let ready: Promise<void> = Promise.resolve()
  const waiting = new Map<number, PromiseWithResolvers<Json>>()
  let next = 1
  let stopped = false
  let delay = restart.first
  let quickExits = 0
  let missing = false
  let failingNow: string | null = null
  let initializeParams: Json | null = null
  let initialized: Json | null = null

  const exitedError = (id: number): Json => ({
    jsonrpc: "2.0",
    id,
    error: { code: -32_603, message: `${prefix} exited` },
  })
  const write = (m: Json) => {
    if (proc !== null) {
      void proc.stdin.write(`${JSON.stringify(m)}\n`)
    }
  }
  const update = () => {
    let now: string | null = null
    if (missing) {
      now = `${name} isn't installed`
    } else if (quickExits >= restart.quick) {
      now = `${name} exited`
    }
    if (now !== failingNow) {
      failingNow = now
      changed()
    }
  }
  const ask = async (method: string, params: Json, sent?: (id: number) => void) => {
    const id = next
    next += 1
    const asked = Promise.withResolvers<Json>()
    waiting.set(id, asked)
    if (sent) {
      sent(id)
    }
    write({ jsonrpc: "2.0", id, method, params })
    return await asked.promise
  }

  const start = () => {
    if (stopped) {
      return
    }
    const binary = locate()
    if (binary === undefined) {
      missing = true
      update()
      later()
      return
    }
    missing = false
    update()
    const started = Date.now()
    const run = Bun.spawn([binary, "mcp"], { stdin: "pipe", stdout: "pipe", stderr: "inherit" })
    proc = run
    void lines(run.stdout, (line) => {
      const m = parse(line)
      if (m === null) {
        return
      }
      const answered = typeof m.id === "number" && m.method === undefined ? m.id : -1
      const asked = waiting.get(answered)
      if (asked) {
        waiting.delete(answered)
        asked.resolve(m)
        return
      }
      heard(m, child)
    })
    // A run after the first says the client's handshake again before anything else.
    const params = initializeParams
    if (params !== null) {
      const said = initialized
      ready = (async () => {
        await ask("initialize", params)
        if (said !== null) {
          write(said)
        }
      })()
    }
    // A child that exits answers what it was asked with an error, and is started again.
    void (async () => {
      await run.exited
      if (proc === run) {
        proc = null
      }
      for (const [id, asked] of waiting) {
        asked.resolve(exitedError(id))
      }
      waiting.clear()
      if (stopped) {
        return
      }
      if (Date.now() - started >= restart.steady) {
        delay = restart.first
        quickExits = 0
      } else {
        quickExits += 1
      }
      process.stderr.write(`${name} exited (${run.exitCode ?? run.signalCode}); starting again\n`)
      update()
      later()
    })()
  }
  const later = () => {
    setTimeout(start, delay)
    delay = Math.min(delay * 2, restart.cap)
  }

  const child: Child = {
    ...app,
    request: async (method, params, sent) => {
      if (method === "initialize") {
        initializeParams = params
      }
      await ready
      if (proc === null) {
        const id = next
        next += 1
        sent?.(id)
        return exitedError(id)
      }
      return await ask(method, params, sent)
    },
    send: (m) => {
      if (m.method === "notifications/initialized") {
        initialized = m
      }
      write(m)
    },
    kill: () => {
      stopped = true
      proc?.kill()
    },
    exited: () => proc === null,
    failing: () => failingNow,
  }
  start()
  return child
}
