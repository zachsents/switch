// A machine's extension host: runs the extensions placed on it as stdio MCP servers, each from its
// own folder (an installed one's package added there first, from its pinned source), restarts one
// that dies or stops answering, and relays each one's MCP to the core over its link. Switchboard's
// keeper, boiled down (switchboard SPEC.md §5.8): a ping a minute and three missed restart it;
// backoff doubles to five minutes, reset by a minute's good run; what a host before it left running
// is stopped first. On a Mac, its extensions run on through a release swap, and the next host takes
// each up as it is (kept-runs.ts). Extensions keep running while the core is away, from the last list it sent;
// what the core asked when its link drops is cancelled, so events wait for it to come back; what an
// extension asks while the core is away waits for its next session (a read lost with the link is
// asked again, anything else fails at once), never dropped unanswered. On a
// machine besides the core's it also runs the agent turns the core places here, and stops them when
// the link drops: the core carries them on from the record.
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs"
import { appendFile, readdir, readFile } from "node:fs/promises"
import { connect as dialTcp } from "node:net"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { caffeinate, keepAwake, keepClaudeCurrent, localMachine, startedBy } from "@switch/agent"
import { posixBin } from "@switch/agent/windows"
import { reportError } from "@switch/brain"
import type { ErrorReport } from "@switch/brain"
import { keepFile, writeFileAtomic, writingFileAtomic } from "@switch/brain/files"
import type { Login, Proc } from "@switch/agent"
import {
  chain,
  isJson,
  manifestIn,
  readOnly,
  removeWithin,
  removingWithin,
  switchboard,
  wipeStandIns,
} from "switch-ext-kit"
import type { Filter, Json } from "switch-ext-kit"
import {
  Cause,
  Effect,
  Exit,
  FiberMap,
  Layer,
  Option,
  Queue,
  Redacted,
  Schema,
  Stream,
} from "effect"
import type { Scope } from "effect"
import { Socket } from "effect/socket"

import { BUN } from "./config.ts"
import { allowFileOf, guardOf, installStandalone, machinesFileOf, standIn } from "./guard.ts"
import { pipesSeen } from "./pipes-seen.ts"
import { socketsSeen } from "./sockets-seen.ts"
import { simGate } from "./sim-gate.ts"
import { relayedHooks } from "./hook-relay.ts"
import { decodeToHost, linkTime, pulledAt, silence, SILENT_MS, spec } from "./link.ts"
import { hostCode, pruneRetired, RELEASE, TARGET, takeNext, takeRelease } from "./release.ts"
import { LOOPS_MS, runningLoops } from "./loops.ts"
import { EVERY_MS, runaways } from "./runaway.ts"
import { WORKED_MS, workers } from "./worked.ts"
import { packFolder } from "./pack.ts"
import { saved } from "./paired.ts"
import { keptRuns } from "./kept-runs.ts"
import type { KeptAsk, KeptRun } from "./kept-runs.ts"
import { loginSession, makeScripts } from "./script-host.ts"
import type { Link, Spec, ToCore, ToHost } from "./link.ts"
import { compiled } from "./self.ts"

/**
 * What the extensions say through the host (their calls and answers, and their coming and going)
 * is the link's bulk: a printer's live camera sent frames of base64 through it at 1.6 MB/s for
 * hours, and one fsDone or started behind them reached the core 2 to 4 s late (the mini's turns
 * started 5 to 7 s slow, all of it in the folder's ask, which the host answered in 0.0 s). Every
 * other message goes ahead of the bulk, each lane in its own order. In the bulk, the extensions
 * take turns, each in its own order: Contacts' answer, 3 ms on the mini, waited behind the
 * camera's frames past the core's 5 s (Dec 16).
 *
 * Going first in the lanes wasn't enough: once written, a frame waits in its socket's buffers (the
 * WebSocket's and the kernel's, 400 to 840 KB on the mini's Wi-Fi) and nothing overtakes it there.
 * A capture of the mini's link (Dec 16, 60 s) was 96% the cameras' frames, 1.3 MB/s, and its asks
 * still waited up to 4 s in the lanes for the socket to drain and 5 s more in it. So the bulk has
 * a socket of its own once the core offers one (`split`), and control's socket stays empty.
 */
const BULK = new Set<ToCore["t"]>(["rpc", "up", "down"])

/** What a host says to the core over one link, control ahead of bulk. */
export interface Outbound {
  readonly offer: (m: ToCore) => void
  /**
   * One message at a time, chosen as it's taken: what comes while one is written can go next.
   * Once split, control alone.
   */
  readonly receive: Stream.Stream<ToCore>
  /**
   * The bulk from now on, for a socket of its own; `receive` keeps control. Called before anything
   * is taken, so each extension's messages stay in their order on the one socket they go by.
   */
  readonly split: () => Stream.Stream<ToCore>
  readonly close: Effect.Effect<void>
}

const extensionOf = (m: ToCore) => ("extension" in m ? m.extension : "")

export const outbound = () =>
  Effect.gen(function* lanes() {
    const control: ToCore[] = []
    /** Each extension's bulk, in its order; `turns` is whose goes next, each named once. */
    const bulk = new Map<string, ToCore[]>()
    const turns: string[] = []
    let split = false
    const nextBulk = (): ToCore | undefined => {
      const ext = turns.shift()
      const waiting = ext === undefined ? [] : (bulk.get(ext) ?? [])
      const m = waiting.shift()
      if (ext === undefined) {
        return m
      }
      if (waiting.length > 0) {
        turns.push(ext)
      } else {
        bulk.delete(ext)
      }
      return m
    }
    // One token per message, so each take is one message: the control's first, else the bulk's.
    // Once split, the bulk's tokens go to its own queue; a token left from before is a no-op.
    const tokens = yield* Queue.unbounded<null, Cause.Done>()
    const bulkTokens = yield* Queue.unbounded<null, Cause.Done>()
    const out: Outbound = {
      offer: (m) => {
        if (BULK.has(m.t)) {
          const ext = extensionOf(m)
          const waiting = bulk.get(ext)
          if (waiting === undefined) {
            bulk.set(ext, [m])
            turns.push(ext)
          } else {
            waiting.push(m)
          }
          Queue.offerUnsafe(split ? bulkTokens : tokens, null)
        } else {
          control.push(m)
          Queue.offerUnsafe(tokens, null)
        }
      },
      receive: Stream.fromEffectRepeat(
        Effect.map(Queue.take(tokens), () => control.shift() ?? (split ? undefined : nextBulk())),
      ).pipe(Stream.filter((m): m is ToCore => m !== undefined)),
      split: () => {
        split = true
        for (const waiting of bulk.values()) {
          Queue.offerAllUnsafe(
            bulkTokens,
            waiting.map(() => null),
          )
        }
        return Stream.fromEffectRepeat(Effect.map(Queue.take(bulkTokens), nextBulk)).pipe(
          Stream.filter((m): m is ToCore => m !== undefined),
        )
      },
      close: Effect.andThen(Queue.end(tokens), Queue.end(bulkTokens)).pipe(Effect.asVoid),
    }
    return out
  })

/**
 * Under this many bytes waiting in the link's socket, the next message is written. The socket
 * itself never says no: every write went into its buffer at once, so the lanes chose nothing and
 * a small answer waited behind every frame already buffered (Dec 16: 2 to 5 s on the mini's
 * Wi-Fi). Holding the rest in the lanes lets what's urgent go next.
 */
const SOCKET_ROOM = 256 * 1024
const DRAIN_POLL_MS = 5

/**
 * The global WebSocket, keeping the last one made: the writer waits on its `bufferedAmount`, and its
 * pings tell whether what's sent on it arrives, which hearing the core never does (Dec 30: a link
 * that had stopped sending was held for 16 minutes, as the core's frames still came in on it).
 */
const watchedSockets = () => {
  const made: {
    last: WebSocket | null
    /** When what's sent last showed it arrives. */
    arrived: number
    /** Pings since. */
    unanswered: number
  } = { last: null, arrived: Date.now(), unanswered: 0 }
  const arrives = () => {
    made.arrived = Date.now()
    made.unanswered = 0
  }
  const layer = Layer.succeed(Socket.WebSocketConstructor)((url, options) => {
    if (options !== undefined && typeof options !== "string" && !Array.isArray(options)) {
      throw new TypeError("WebSocket client options are not supported by the global WebSocket")
    }
    const ws = new globalThis.WebSocket(url, options)
    ws.addEventListener("pong", arrives)
    made.last = ws
    return ws
  })
  const waiting = () => made.last?.bufferedAmount ?? 0
  const drained = Effect.gen(function* draining() {
    let left = waiting()
    while (left > SOCKET_ROOM) {
      yield* Effect.sleep(DRAIN_POLL_MS)
      const now = waiting()
      // A big message on a slow link holds up the ping behind it, and goes out only as it arrives.
      if (now < left) {
        arrives()
      }
      left = now
    }
  })
  const ping = () => {
    made.unanswered += 1
    made.last?.ping()
  }
  return { layer, drained, ping, made }
}

const PING_MS = 60_000
const MISSES = 3
const STABLE_MS = 60_000
const MAX_BACKOFF_MS = 300_000
const STOP_GRACE_MS = 10_000
const MAX_LOG = 5 * 1024 * 1024
/** How often scripts are looked at for what nothing tells (a run killed, a log past its bound). */
const SCRIPT_TICK_MS = 30_000
// The link to the core, kept as T3's connection supervisor keeps its own (an attempt counts once
// the core answers), on Switchboard's bounds: a beat every 20 s (the core echoes each), and a link
// silent for SILENT_MS is dead (crates/sb/src/client.rs). A core busy for a few seconds is still
// there.
const BEAT_MS = 20_000
/** Pings one socket leaves unanswered, the other's answered, before it's taken as not sending. */
const STALLED_PINGS = 2
/** Once linked this long, a drop retries at once rather than backing off. */
const LINKED_MS = 30_000
const RETRY_BASE_MS = 1000
const RETRY_MAX_MS = 5000
const LOST_RETRY_MS = 250
/** How often a link looks for the machine having slept, and the clock's jump that says it did. */
const WAKE_TICK_MS = 1000
const WAKE_GAP_MS = 15_000
/**
 * A core this host reached within this long (or since it started) is most likely restarting, as a
 * deploy's swap restarts it: it's tried again every RESTART_RETRY_MS meanwhile, backing off only
 * after. Backoff alone left a host 15-30 s between attempts by the end of a minute's swap, so it
 * linked up to 25 s after the new core served.
 */
const RESTART_MS = 120_000
/**
 * A core that can't be reached for this long is a failure; less is a restart (a deploy's swap
 * takes about a minute), retried quietly.
 */
export const DOWN_REPORTED_MS = 180_000
/** How long a signalled extension waits for the host's own stop to show before it's a crash. */
const STOPPED_GRACE_MS = 3000

/**
 * Pings a run every `every` ms (`send` writes ping `n`) until `misses` pings in a row have each gone
 * a whole `every` with no answer (an answer sets `r.missed` back to 0): "Stopped answering". Until
 * Dec 12 the third ping was sent and the run given up in the same moment, so two pings unanswered
 * for a minute each restarted it, not three.
 */
export const pinging = (
  r: { missed: number },
  send: (n: number) => void,
  every = PING_MS,
  misses = MISSES,
) =>
  Effect.gen(function* pings() {
    let n = 0
    for (;;) {
      yield* Effect.sleep(every)
      if (r.missed >= misses) {
        return "Stopped answering"
      }
      r.missed += 1
      n += 1
      send(n)
    }
  })

/** A line of the host's own in a run's log, timed: the run's own lines say no time. */
const noteIn = (log: string, line: string) => {
  void appendFile(log, `host ${new Date().toISOString()}: ${line}\n`).catch(() => null)
}

/** Exits by a signal (SIGTERM, SIGKILL, SIGINT, SIGHUP), as a shell or Bun says them. */
export const signalled = (reason: string) => /^Exited (?:143|137|130|129)$/u.test(reason)

/**
 * Exits it was asked for (SIGTERM, SIGINT, SIGHUP): a stop or a restart, by the host or by someone
 * on the machine, never a crash. Dec 16 the restarts of 16 runs that had gone silent each filed a
 * crash ("Exited 143", one "Exited 130"). A SIGKILL is still one: it's what a stop that wasn't
 * heeded, a runaway or the system's memory comes to.
 */
export const askedToStop = (reason: string) => /^Exited (?:143|130|129)$/u.test(reason)

/** A file's length, 0 when there's none. */
const lengthOf = (file: string) => (existsSync(file) ? statSync(file).size : 0)

/**
 * The last lines a run wrote to its log, from `from` (its length as the run started) on: none when it
 * wrote nothing. Dec 16 a browser's exit came with its log's last lines, three days old (a Chrome
 * "Launch failed" from Dec 13), and they read as why it ended.
 */
export const runTail = (file: string, from: number, lines = 14) => {
  try {
    const size = lengthOf(file)
    // Shorter than as it started: made anew since, all of it the run's.
    const start = size < from ? 0 : from
    const n = Math.min(size - start, 8192)
    if (n <= 0) {
      return ""
    }
    const buf = Buffer.alloc(n)
    const fd = openSync(file, "r")
    try {
      readSync(fd, buf, 0, n, size - n)
    } finally {
      closeSync(fd)
    }
    return buf.toString("utf-8").trimEnd().split("\n").slice(-lines).join("\n")
  } catch {
    return ""
  }
}

/**
 * Where a run taken up from a host before began in its log: as its record says, else (a record from
 * before it said) all of it when the log was written since the run started, or none of it.
 */
export const logFromOf = (
  file: string,
  record: { readonly logFrom?: number | undefined; readonly started: string },
) => {
  if (record.logFrom !== undefined) {
    return record.logFrom
  }
  const started = Date.parse(record.started)
  if (!existsSync(file) || Number.isNaN(started)) {
    return 0
  }
  const { mtimeMs, size } = statSync(file)
  return mtimeMs >= started ? 0 : size
}

/** Whether a failed attempt to reach the core is trouble: only once it's been away past a restart. */
export const downTooLong = (reached: number, now: number) => now - reached >= DOWN_REPORTED_MS
const RESTART_RETRY_MS = 1000

/**
 * Two well-known resolvers on the HTTPS port: a Mac reaching neither has no uplink (Dec 16, twice:
 * its Wi-Fi joined a network with an address and a route that went nowhere), so the core isn't what
 * is out of reach. The desktop app asks the same of the same two (`internet_down`, net.rs).
 */
const UPLINK_PROBES = [
  { host: "1.1.1.1", port: 443 },
  { host: "8.8.8.8", port: 443 },
] as const
const UPLINK_PROBE_MS = 4000

const answers = (host: string, port: number) =>
  Effect.callback<boolean>((resume) => {
    const socket = dialTcp({ host, port, timeout: UPLINK_PROBE_MS })
    socket.once("connect", () => {
      resume(Effect.succeed(true))
    })
    socket.once("timeout", () => {
      resume(Effect.succeed(false))
    })
    socket.once("error", () => {
      resume(Effect.succeed(false))
    })
    return Effect.sync(() => socket.destroy())
  })

/** Whether this machine reaches no public address at all; one answering is internet enough. */
export const uplinkDown = Effect.forEach(UPLINK_PROBES, (p) => answers(p.host, p.port), {
  concurrency: "unbounded",
}).pipe(Effect.map((up) => !up.includes(true)))
/** How long a host waits for the core to say its release; one from before releases says nothing. */
const RELEASE_WAIT_MS = 5000
/** How long an always-on Mac stays held awake past its host, for a release swapped in. */
const ALWAYS_ON_LINGER_S = 120
/** Ids of the host's own requests (pings), never the core's. */
const OWN = "host:"
/**
 * How long an extension's own request waits here for a session of the core to take it: the MCP
 * SDK's and the Python shim's request timeout, past which its asker has given up on it.
 */
const HOLD_MS = 60_000
/**
 * An extension's requests that only read, so one the core took and lost with its link (a deploy's
 * swap, a restart) is asked again of the next session rather than failed: anything else may have
 * gone through.
 */
const REREAD = new Set(["connections/list", "connections/token", "switch/read", "switch/follow"])

/** One of an extension's own requests to the core, until it's answered. */
interface Ask {
  readonly message: Json
  /** When it was asked, or asked again. */
  at: number
  /** On a session of the core's, not waiting here for one. */
  sent: boolean
}

export interface HostOptions {
  /** Extensions run in `<dir>/extensions/<name>`; the host keeps its records in `<dir>/host`. */
  readonly dir: string
  readonly machine: string
  readonly os: string
  readonly provides: readonly string[]
  /** The core's HTTP address from this machine: for extensions that call it (`SWITCH_URL`). */
  readonly core: string
  /** Agent turns the core may run here, on these logins: a host on another machine than it. */
  readonly turns?: { readonly logins: readonly Login[] }
}

interface Running {
  readonly spec: Spec
  run: number
  proc: Proc | null
  filter: Filter
  missed: number
  /** The core's requests it hasn't answered. */
  readonly open: Set<unknown>
  /**
   * Its own requests to the core (a connection's key, a call, a read) not yet answered. One made
   * while no session of the core's has it (the core away for a deploy's swap, or its new session
   * not yet initialized) waits here for the next, instead of being lost unanswered.
   */
  readonly asks: Map<unknown, Ask>
  /** A session of the core's has it, initialized on the link there is now. */
  ready: boolean
  /** A run a host before left running, taken up as this one's first (kept-runs.ts). */
  adopted: KeptRun | null
  /** Its log's length as its run started: what's after it is the run's own (`runTail`). */
  logFrom: number
  /**
   * The brain's event types its run follows (`switch/follow`): the core's session keeps them, so a
   * new one (the core restarted, while the run went on) is told them again.
   */
  readonly follows: Set<string>
}

export interface HostShape {
  /** A link to the core, until the scope closes. */
  readonly connect: Effect.Effect<Link, never, Scope.Scope>
  /** Failures this host's process saw, to the core: false while it has no link, so they wait. */
  readonly report: (reports: readonly ErrorReport[]) => boolean
  /** It leaves for a release swap: on a Mac its extensions run on, for the next host to take up. */
  readonly leave: () => void
}

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const decodeWant = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(spec)))

/**
 * Each of its heartbeats (`<name>[.<part>].heartbeat`) carries `commit`, the commit its run's
 * package was made from, so one running older code than it should can't hide (senses.ts): added
 * to each heartbeat's payload schema as it lists its events, and to each beat.
 */
const isBeat = (name: unknown) => typeof name === "string" && name.endsWith(".heartbeat")

export const stampCommit = (commit: string): Filter => {
  const lists = new Set<unknown>()
  return {
    inbound: (m) => {
      if (m.method === "events/list" && m.id !== undefined) {
        lists.add(m.id)
      }
      return { forward: m, answer: null }
    },
    outbound: (m) => {
      const params = isJson(m.params) ? m.params : null
      if (m.method === "notifications/events/event" && params && isBeat(params.name)) {
        return isJson(params.data)
          ? { ...m, params: { ...params, data: { ...params.data, commit } } }
          : m
      }
      if (m.method !== undefined || !lists.has(m.id)) {
        return m
      }
      lists.delete(m.id)
      const result = isJson(m.result) ? m.result : null
      if (result === null || !Array.isArray(result.events)) {
        return m
      }
      const events = result.events.map((e: unknown) => {
        if (!isJson(e) || !isBeat(e.name) || !isJson(e.payloadSchema)) {
          return e
        }
        const { payloadSchema: schema } = e
        const properties = isJson(schema.properties) ? schema.properties : {}
        return {
          ...e,
          payloadSchema: { ...schema, properties: { ...properties, commit: { type: "string" } } },
        }
      })
      return { ...m, result: { ...result, events } }
    },
  }
}

/** The commit a package source names after its `#`, else "". */
const commitIn = (source: string) => (source.includes("#") ? (source.split("#").at(-1) ?? "") : "")

const filterOf = (s: Spec, commit = ""): Filter =>
  chain([
    ...(commit === "" ? [] : [stampCommit(commit)]),
    ...(s.shim === "switchboard" ? [switchboard(s.name)] : []),
    ...(s.readOnly === true ? [readOnly()] : []),
  ])

// `switch` on a script's or a shimmed extension's PATH: this host's own binary.
const quoted = (s: string) => `'${s.replaceAll("'", "'\\''")}'`
const stub = () => `#!/bin/sh
unset BUN_BE_BUN
exec ${[process.execPath, ...(compiled ? [] : [Bun.main])].map(quoted).join(" ")} "$@"
`

// On Windows, the same for cmd and PowerShell (`switch.cmd`); Git's sh takes the extensionless one.
const stubCmd = () =>
  `@echo off\r\nset BUN_BE_BUN=\r\n${[process.execPath, ...(compiled ? [] : [Bun.main])].map((a) => `"${a}"`).join(" ")} %*\r\n`

const rotate = (log: string) => {
  if (existsSync(log) && statSync(log).size > MAX_LOG) {
    renameSync(log, `${log}.1`)
  }
}

const gone = (p: Proc, ms: number) =>
  Effect.promise(async () => await p.exited).pipe(
    Effect.timeoutOption(ms),
    Effect.map(Option.isSome),
  )

/**
 * Its stdin closed, as an MCP server ends; then asked, then killed, with what it started. What it
 * started and left behind goes too: a child that ignores its parent's end would otherwise run on
 * beside the next run's, till the host's own end.
 */
const stop = (name: string, p: Proc) =>
  Effect.gen(function* stopping() {
    const started = startedBy(p.pid)
    p.end()
    if (!(yield* gone(p, 2000))) {
      // Named, as the core's own stop waits on this too.
      yield* Effect.logInfo(`${name}: still running 2 s after its stdin closed, asked to end`)
      p.kill("SIGTERM")
      if (!(yield* gone(p, STOP_GRACE_MS))) {
        p.kill("SIGKILL")
      }
    }
    started.end(STOP_GRACE_MS)
  })

/** JSON with its keys in order, so a spec read back from want.json reads as the one the core sent. */
const sorted = (v: unknown): unknown => {
  if (Array.isArray(v)) {
    return v.map(sorted)
  }
  if (typeof v === "object" && v !== null) {
    return Object.fromEntries(
      Object.entries(v)
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([k, x]) => [k, sorted(x)]),
    )
  }
  return v
}

// The same spec, however its keys are ordered: an extension started from want.json isn't restarted
// when the core's own want arrives, which raced the gateway's first session onto the run it
// stopped.
const specKey = (s: Spec) => JSON.stringify(sorted(s))
const same = (a: Spec, b: Spec) => specKey(a) === specKey(b)

// Each add extracts into a temp folder of its own, gone when it ends: bun adds racing for a package
// the cache lacks (the extensions of a host, a canary beside the live one) leave the losers'
// extractions in TMPDIR, about 3 GB a day on a Mac that deploys often.
const runAdd = (dir: string, source: string) =>
  Effect.promise(async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "extension-add-"))
    try {
      const p = Bun.spawn([...BUN.argv, "add", source], {
        cwd: dir,
        env: { ...process.env, ...BUN.env, TMPDIR: tmp },
        stdout: "ignore",
        stderr: "pipe",
      })
      const [code, err] = await Promise.all([p.exited, new Response(p.stderr).text()])
      return { code, err }
    } finally {
      await removingWithin(tmpdir(), tmp)
    }
  })

/** What a file says, or null when there's none to read. */
const textOf = (file: string) =>
  Effect.promise(async () => {
    try {
      return await readFile(file, "utf-8")
    } catch {
      return null
    }
  })

/** What a package's folder is called once it's set aside, before the id it's given. */
const ASIDE = ".old-"

/**
 * The package at `dir` gone from there at once, then deleted with the thread free. One extension's
 * held 13,768 folders: deleted on the core's thread as it was updated, its folders read back from a
 * busy disk, it held the core 5.1 s (Dec 22 02:38:20). One whose host ended meanwhile goes at the
 * next host's start (`clearAsides`).
 */
const setAside = (dir: string) => {
  if (!existsSync(dir)) {
    return
  }
  const aside = `${dir}${ASIDE}${crypto.randomUUID()}`
  renameSync(dir, aside)
  void clearing(path.dirname(dir), aside)
}

const clearing = async (root: string, aside: string) => {
  try {
    await removingWithin(root, aside)
  } catch (error) {
    console.warn(`Couldn't delete ${aside}: ${String(error)}`)
  }
}

/** A folder's names: none for a file, or a folder not there yet. */
const inside = async (dir: string) => await readdir(dir).catch((): string[] => [])

/** The packages a host before set aside and ended before it had deleted. */
const clearAsides = async (extensionsDir: string) => {
  const within = async (folder: string) => {
    const held = await inside(folder)
    await Promise.all(
      held
        .filter((n) => n.startsWith(`pkg${ASIDE}`))
        .map(async (n) => {
          await clearing(folder, path.join(folder, n))
        }),
    )
  }
  const names = await inside(extensionsDir)
  await Promise.all(
    names.map(async (n) => {
      await within(path.join(extensionsDir, n))
    }),
  )
}

/**
 * Makes `dir` the project of `source` alone, unless it's what's there: added into a new project
 * beside it, which takes its place once bun has it. Fails with bun's last words, `dir` as it was.
 *
 * Never added over the one there: bun kept every earlier source as a dependency of the same name
 * (an old repository's pulling in its own kit), and kept a dependency whose version the new lock
 * wanted, whatever it held (a kit built from git, `0.2.0` like the published one but without
 * `Host`), so an update that imported something new exited at once.
 */
export const addPackage = (dir: string, source: string) =>
  Effect.gen(function* adding() {
    const mark = path.join(dir, ".source")
    if ((yield* textOf(mark)) !== source) {
      const next = `${dir}.next-${crypto.randomUUID()}`
      mkdirSync(next, { recursive: true })
      writeFileAtomic(path.join(next, "package.json"), '{ "private": true }\n')
      // Gone however the add ends: failed, interrupted, or moved into place.
      const done = yield* runAdd(next, source).pipe(
        Effect.onExit((exit) =>
          Effect.promise(async () => {
            if (!Exit.isSuccess(exit) || exit.value.code !== 0) {
              await removingWithin(path.dirname(dir), next)
            }
          }),
        ),
      )
      if (done.code !== 0) {
        const last = done.err.trim().split("\n").at(-1)
        yield* Effect.fail(`Can't add ${source}: ${last ?? `bun exited ${done.code}`}`)
      }
      writeFileAtomic(path.join(next, ".source"), source)
      setAside(dir)
      renameSync(next, dir)
    }
  })

/**
 * Whether the extension installed at `dir` runs above agents' work (unclamped, where their turns run at
 * utility): yes unless its manifest says it's `heavy` (it computes in its own processes), or can't be
 * read.
 */
export const runsAbove = (dir: string) =>
  Effect.map(textOf(path.join(dir, "package.json")), (text) => {
    const read = text === null ? null : manifestIn(text)
    return read !== null && !("error" in read) && read.manifest.heavy !== true
  })

/**
 * An unpack a host stopped in (a restart mid-copy) leaves its `.incoming-` carries, a whole
 * extension's folder each; none outlives a day, so one older is nobody's and goes. Its ctime, not
 * its mtime: tar sets a folder's mtime to the one it came from.
 */
const clearCarries = (extensionsDir: string) => {
  let names: string[] = []
  try {
    names = readdirSync(extensionsDir)
  } catch {
    return
  }
  for (const name of names.filter((n) => n.startsWith(".incoming-"))) {
    const stray = path.join(extensionsDir, name)
    try {
      const s = statSync(stray)
      if (Date.now() - Math.max(s.mtimeMs, s.ctimeMs) > 86_400_000) {
        removeWithin(extensionsDir, stray)
      }
    } catch {
      // Gone meanwhile, or not ours to remove: the next start looks again.
    }
  }
}

export const makeHost = Effect.fnUntraced(function* making(options: HostOptions) {
  const root = path.join(options.dir, "host")
  const bin = path.join(root, "bin")
  mkdirSync(bin, { recursive: true })
  // A script's `switch event`.
  writeFileAtomic(path.join(bin, "switch"), stub(), { mode: 0o755 })
  // Hosts before Dec 8 also put `switch sb` here as `sb`, which is gone.
  rmSync(path.join(bin, "sb"), { force: true })
  rmSync(path.join(bin, "sb.cmd"), { force: true })
  if (process.platform === "win32") {
    writeFileAtomic(path.join(bin, "switch.cmd"), stubCmd())
  }
  const wantFile = path.join(root, "want.json")
  const machine = localMachine(root)
  // Extensions a host before left running for a swap, taken up as they are (kept-runs.ts).
  const kept = keptRuns(root, {
    session: loginSession(),
    ...(hostCode !== null && { code: hostCode }),
    bun: BUN,
    note: (name, line) => {
      noteIn(path.join(options.dir, "extensions", name, "log"), line)
    },
  })
  const reaped = yield* machine.reap
  if (reaped > 0) {
    yield* Effect.logInfo(`Stopped ${reaped} extensions a host before left running`)
  }
  // Extensions ran in `<dir>/spurs` before extensions were renamed: their folders move, once, with
  // none of them running.
  const legacy = path.join(options.dir, "spurs")
  if (existsSync(legacy) && !existsSync(path.join(options.dir, "extensions"))) {
    renameSync(legacy, path.join(options.dir, "extensions"))
  }

  // Agent turns the core runs here, by its id for each; stopped when its link drops.
  const turnMachine = options.turns ? localMachine(path.join(root, "turns")) : null
  if (turnMachine !== null) {
    const left = yield* turnMachine.reap
    if (left > 0) {
      yield* Effect.logInfo(`Stopped ${left} agent processes a core before left running`)
    }
  }
  const guard = options.turns ? guardOf(root, options.provides) : undefined
  // Its turns' hooks reach the core through here (hook-relay.ts); without it they run without them.
  const hooks = yield* relayedHooks(options)
  // A script's shell, as a turn's, can't delete the top of the disk or the home folder (wipe.ts).
  const wipeBin =
    process.platform === "win32"
      ? null
      : wipeStandIns(path.join(root, "wipe-guard", "bin"), allowFileOf(root))
  // Nor run heavy work over ssh on a machine that only serves (service.ts): its ssh, as a turn's.
  if (wipeBin !== null) {
    standIn(wipeBin, "ssh", machinesFileOf(root))
  }
  // A Claude Code session the user starts on a Mac that runs turns has that hook too (guard.ts).
  if (process.platform === "darwin" && options.turns !== undefined) {
    try {
      installStandalone(root)
    } catch (error) {
      yield* Effect.logWarning(
        `The standalone guard wasn't put in Claude Code's settings: ${String(error)}`,
      )
    }
  }
  // On a Mac, a script's xcrun and xcodebuild boot a simulator only past the gate, as a turn's do:
  // a harness's walks once booted one again and again after it was shut down for overloading the Mac.
  const simBin =
    process.platform === "darwin" ? simGate(path.join(root, "sim-gate", "scripts"), false) : null
  const turns = new Map<string, Proc>()
  /** The work each turn's process runs for, by its pid. */
  const turnWorks = new Map<number, string>()
  // Held awake while the core runs turns here (its "awake"), so idle sleep never cuts one.
  const held = keepAwake()
  // A machine that's always on is held awake as long as its host runs, and a few minutes past it
  // for a swap: asleep between turns, its link goes quiet and the work waiting for it waits until
  // something wakes it (a Mac mini set to sleep after a minute idle held turns up to 15 min).
  // One started in a maintenance wake (a dark wake) says the user is active, which wakes the Mac
  // fully. Its hold is a system one (-s): the mini, held with -i alone, still went back to sleep
  // from dark wakes 16 s and 10 s after they began (Dec 8, 22:39 and 22:41).
  if (options.provides.includes("always-on")) {
    caffeinate(process.pid, ALWAYS_ON_LINGER_S, true)
    if (process.platform === "darwin") {
      Bun.spawn(["/usr/bin/caffeinate", "-u", "-t", "1"], { stdio: ["ignore", "ignore", "ignore"] })
    }
  }

  const running = new Map<string, Running>()
  const wanted = new Map<string, Spec>()
  const fibers = yield* FiberMap.make<string>()
  let link: Outbound | null = null
  let runs = Date.now()
  let refollows = 0

  const emit = (m: ToCore) => {
    link?.offer(m)
  }
  // Scripts run apart from this host and outlive it (script-host.ts), each reaching the core as
  // the credential the core gave it.
  const scripts = makeScripts({
    root,
    env: () => {
      const env = Object.fromEntries(
        Object.entries(process.env).filter((kv): kv is [string, string] => kv[1] !== undefined),
      )
      env.SWITCH_URL = options.core
      env.SWITCH_MACHINE = options.machine
      // The CLI by its path, for a script whose own PATH leaves the host's bin out (script-host.ts).
      env.SWITCH_CLI = path.join(bin, "switch")
      // On Windows, Git's POSIX tools too: its sh, run bare, puts none of them on PATH.
      const posix = process.platform === "win32" ? posixBin() : null
      env.PATH = [
        ...(simBin === null ? [] : [simBin]),
        ...(wipeBin === null ? [] : [wipeBin]),
        bin,
        ...(posix === null ? [] : [posix]),
        env.PATH ?? "",
      ].join(path.delimiter)
      return env
    },
    emit,
  })
  yield* Effect.addFinalizer(() => Effect.sync(scripts.close))
  // Runs end as their exit code lands or their spawned shell exits (script-host.ts).
  yield* Effect.forkScoped(
    // gap-filler: a run this host adopted that was killed (no exit code written, not its child)
    // and a log growing past its bound send no word; jittered, one look at a time.
    Effect.forever(
      Effect.andThen(
        Effect.suspend(() => Effect.sleep(SCRIPT_TICK_MS + Math.random() * 5000)),
        Effect.promise(scripts.tick),
      ),
    ),
  )
  // An agent's process past half this machine's memory is stopped, and the core told (runaway.ts).
  const runaway = runaways()
  yield* Effect.forkScoped(
    // periodic: a sample of agents' memory; a runaway grows by gigabytes a minute, and no event
    // says one is growing.
    Effect.forever(
      Effect.andThen(
        Effect.sleep(EVERY_MS),
        Effect.suspend(() =>
          Effect.forEach(runaway(), (m) =>
            Effect.andThen(
              Effect.logWarning(
                `Stopped ${m.command} (pid ${m.pid}) at ${Math.round(m.bytes / 2 ** 20)} MB`,
              ),
              Effect.sync(() => {
                emit(m)
              }),
            ),
          ),
        ),
      ),
    ),
  )

  // The sleep loops running here, so the core closes a task's poll surprise once its loop is gone
  // (loops.ts).
  yield* Effect.forkScoped(
    // periodic: a loop ending (killed, or its shell gone) sends no word.
    Effect.forever(
      Effect.andThen(
        Effect.sleep(LOOPS_MS),
        Effect.promise(async () => {
          emit({ t: "loops", commands: await runningLoops() })
        }),
      ),
    ),
  )

  // Which turns' commands ran, so a turn waiting for one isn't taken as stalled (worked.ts).
  const worked = workers()
  yield* Effect.forkScoped(
    // periodic: a sample of CPU time; a command at work sends no word until it ends.
    Effect.forever(
      Effect.andThen(
        Effect.sleep(WORKED_MS),
        Effect.promise(async () => {
          const works = await worked(turnWorks)
          if (works.length > 0) {
            emit({ t: "worked", works })
          }
        }),
      ),
    ),
  )

  // The Claude Code this machine's turns start (claude-current.ts).
  yield* Effect.forkScoped(keepClaudeCurrent(options.dir, { offline: uplinkDown }))

  const write = (r: Running, m: Json) => {
    r.proc?.write(`${JSON.stringify(m)}\n`)
  }
  const cancelOpen = (r: Running) => {
    for (const requestId of r.open) {
      write(r, {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId, reason: "The core went" },
      })
    }
    r.open.clear()
  }

  /** Its asks waiting for a session, asked of the one that now has it; those past HOLD_MS dropped. */
  const flushAsks = (r: Running) => {
    const now = Date.now()
    for (const [id, a] of r.asks) {
      if (a.sent) {
        continue
      }
      if (now - a.at > HOLD_MS) {
        r.asks.delete(id)
        continue
      }
      a.sent = true
      emit({ t: "rpc", extension: r.spec.name, run: r.run, message: a.message })
    }
  }

  /**
   * The session that had its asks is gone (its link dropped, or the core started another): a read
   * waits for the next session to be asked again; anything else fails at once, saying it may have
   * gone through, rather than leaving its asker to wait out its timeout for an answer that won't come.
   */
  const lostAsks = (r: Running) => {
    r.ready = false
    for (const [id, a] of r.asks) {
      if (!a.sent) {
        continue
      }
      const method = typeof a.message.method === "string" ? a.message.method : ""
      if (REREAD.has(method)) {
        a.sent = false
        a.at = Date.now()
        continue
      }
      r.asks.delete(id)
      write(r, {
        jsonrpc: "2.0",
        id: a.message.id ?? null,
        error: {
          code: -32_000,
          message: `${method}: the core went before it answered (a restart); it may have gone through`,
        },
      })
    }
  }

  const envOf = (s: Spec, folder: string) => {
    const shimmed = s.shim === "switchboard"
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        (kv): kv is [string, string] =>
          kv[1] !== undefined && !(shimmed && kv[0].startsWith("SB_")),
      ),
    )
    if (shimmed) {
      const home = path.join(folder, "home")
      mkdirSync(home, { recursive: true, mode: 0o700 })
      env.SB_HOME = home
      env.SB_INSTANCE = `${s.name}@${options.machine}`
      env.SWITCH_CORE = options.core
      env.PATH = `${bin}${path.delimiter}${env.PATH ?? ""}`
    }
    // Its mark, which all it starts inherits: what a Mac's runaway stopper knows it by (runaway.ts).
    env.SWITCH_EXTENSION = s.name
    env.SWITCH_MACHINE = options.machine
    env.SWITCH_URL = options.core
    // What this machine is to an extension: "personal" makes it the user's own laptop.
    env.SWITCH_PROVIDES = options.provides.join(",")
    // A Mac's one way to run a heavy job (a slice, a render): one at a time, at utility (sim-gate.ts).
    if (simBin !== null) {
      env.SWITCH_HEAVY = path.join(simBin, "heavy")
    }
    // A read-only extension may also hold itself back where its tools aren't the only way out.
    if (s.readOnly === true) {
      env.SWITCH_READ_ONLY = "1"
    }
    return { ...env, ...s.env }
  }

  /**
   * Whether what the run says goes to the core now: an ask of its own is kept until it's answered,
   * and waits here while no session of the core's has the run; a cancel of one still waiting ends it.
   */
  const passes = (r: Running, out: Json, params: Json | null) => {
    if (typeof out.method === "string" && out.id !== undefined) {
      const ask: Ask = { message: out, at: Date.now(), sent: r.ready && link !== null }
      r.asks.set(out.id, ask)
      return ask.sent
    }
    if (out.method === "notifications/cancelled" && params !== null) {
      const waiting = r.asks.get(params.requestId)
      r.asks.delete(params.requestId)
      // Never asked of the core: nothing there to cancel.
      return waiting === undefined || waiting.sent
    }
    return true
  }

  const fromExtension = (r: Running, line: string) => {
    const m = Option.getOrUndefined(decodeLine(line))
    if (!isJson(m)) {
      return
    }
    if (typeof m.id === "string" && m.id.startsWith(OWN) && m.method === undefined) {
      r.missed = 0
      return
    }
    const out = r.filter.outbound(m)
    if (out === null) {
      return
    }
    const params = isJson(out.params) ? out.params : null
    if (out.method === "switch/follow" && params !== null && Array.isArray(params.types)) {
      for (const t of params.types) {
        if (typeof t === "string") {
          r.follows.add(t)
        }
      }
      kept.follows(r.spec.name, r.run, [...r.follows])
    }
    if (out.method === undefined && out.id !== undefined) {
      r.open.delete(out.id)
    }
    if (passes(r, out, params)) {
      emit({ t: "rpc", extension: r.spec.name, run: r.run, message: out })
    }
  }

  const toExtension = (extension: string, run: number, message: Json) => {
    const r = running.get(extension)
    if (r === undefined || r.run !== run || r.proc === null) {
      return
    }
    // The answer to a follow this host said again for it (below): the run never asked.
    if (
      typeof message.id === "string" &&
      message.id.startsWith(OWN) &&
      message.method === undefined
    ) {
      return
    }
    // The core's answer to one of the run's own asks.
    if (message.method === undefined && message.id !== undefined) {
      r.asks.delete(message.id)
    }
    // A new session of the core's: what the last one was asked, it won't answer.
    if (message.method === "initialize") {
      lostAsks(r)
    }
    if (message.method === "notifications/initialized" && r.follows.size > 0) {
      refollows += 1
      emit({
        t: "rpc",
        extension,
        run,
        message: {
          jsonrpc: "2.0",
          id: `${OWN}follow:${refollows}`,
          method: "switch/follow",
          params: { types: [...r.follows] },
        },
      })
    }
    const step = r.filter.inbound(message)
    if (step.answer !== null) {
      emit({ t: "rpc", extension, run, message: step.answer })
    }
    if (step.forward !== null) {
      if (step.forward.id !== undefined && typeof step.forward.method === "string") {
        r.open.add(step.forward.id)
      }
      write(r, step.forward)
    }
    if (message.method === "notifications/initialized") {
      r.ready = true
      flushAsks(r)
    }
  }

  /** One run, from start to exit: why it ended. */
  const once = (r: Running) =>
    Effect.gen(function* runningOnce() {
      const folder = path.join(options.dir, "extensions", r.spec.name)
      mkdirSync(folder, { recursive: true })
      const log = path.join(folder, "log")
      const { adopted } = r
      r.adopted = null
      if (adopted !== null) {
        return yield* attached(r, adopted, log)
      }
      rotate(log)
      const logFrom = lengthOf(log)
      const pkg = r.spec.package
      let argv = r.spec.command ?? []
      let env = envOf(r.spec, folder)
      // Above agents' work (their turns run at utility), so the extension answers while a build runs;
      // one that computes in its own processes (`heavy` in its manifest), or isn't a package, there.
      let above = false
      let commit = ""
      if (pkg) {
        const at = path.join(folder, "pkg")
        const source =
          pkg.from === undefined || pkg.path === undefined
            ? Effect.succeed(pkg.source)
            : packFolder(options.dir, pkg.from, pkg.path).pipe(
                Effect.tap((packed) =>
                  Effect.sync(() => {
                    ;({ commit } = packed)
                  }),
                ),
                Effect.map((p) => p.pack),
              )
        commit = commitIn(pkg.from ?? pkg.source)
        const added = yield* Effect.result(source.pipe(Effect.flatMap((s) => addPackage(at, s))))
        if (added._tag === "Failure") {
          return added.failure
        }
        const installed = path.join(at, "node_modules", pkg.name)
        above = yield* runsAbove(installed)
        argv =
          pkg.main === undefined
            ? argv.map((a) => (a.startsWith("./") ? path.join(installed, a) : a))
            : [...BUN.argv, path.join(installed, pkg.main)]
        env = { ...env, ...BUN.env }
      }
      if (argv.length === 0) {
        return "No command"
      }
      const run = runs + 1
      if (kept.supported) {
        const started = yield* Effect.result(
          Effect.try({
            try: () =>
              kept.start(r.spec.name, argv, {
                cwd: folder,
                env,
                urgent: above,
                log,
                run,
                spec: specKey(r.spec),
                commit,
                logFrom,
              }),
            catch: (e) => `Can't start: ${String(e)}`,
          }),
        )
        if (started._tag === "Failure") {
          return started.failure
        }
        runs = run
        return yield* attached(r, started.success, log)
      }
      const proc = yield* Effect.acquireRelease(
        machine.spawn(argv, { cwd: folder, env, urgent: above }),
        (p) => stop(r.spec.name, p),
      )
      runs = run
      return yield* running1(r, proc, run, commit, log, [], logFrom)
    })

  /** A run kept to outlive this host (kept-runs.ts): let go as the host leaves, else stopped. */
  const attached = (r: Running, k: KeptRun, log: string) =>
    Effect.gen(function* attaching() {
      const proc = yield* Effect.acquireRelease(Effect.succeed(k.proc), (p) =>
        Effect.promise(async () => {
          // The link is gone and the run read no more: what it asks still is what no core has.
          const asks = [...r.asks.values()]
            .filter((a) => !a.sent)
            .map(({ message, at }) => ({ message, at }))
          await kept.release(r.spec.name, k, asks, async () => {
            await Effect.runPromise(stop(r.spec.name, p))
          })
        }),
      )
      if (k.record.run > runs) {
        runs = k.record.run
      }
      return yield* running1(
        r,
        proc,
        k.record.run,
        k.record.commit,
        log,
        k.record.follows,
        logFromOf(log, k.record),
        k.record.asks,
      )
    })

  /** One run under way, until it ends or stops answering: why it ended. */
  const running1 = (
    r: Running,
    proc: Proc,
    run: number,
    commit: string,
    log: string,
    follows: readonly string[],
    logFrom: number,
    asks: readonly KeptAsk[] = [],
  ) =>
    Effect.gen(function* runningOne() {
      r.run = run
      r.proc = proc
      r.logFrom = logFrom
      r.follows.clear()
      for (const t of follows) {
        r.follows.add(t)
      }
      r.filter = filterOf(r.spec, commit)
      r.missed = 0
      r.open.clear()
      r.asks.clear()
      // What it asked of a host before that left for a swap waits here for the core's next session.
      for (const a of asks) {
        r.asks.set(a.message.id, { ...a, sent: false })
      }
      r.ready = false
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          r.proc = null
        }),
      )
      emit({ t: "up", extension: r.spec.name, run: r.run })
      yield* Effect.forkScoped(
        Stream.fromReadableStream({ evaluate: () => proc.stderr, onError: String }).pipe(
          Stream.runForEach((chunk) =>
            Effect.promise(async () => {
              await appendFile(log, chunk)
            }),
          ),
          Effect.ignore,
        ),
      )
      yield* Effect.forkScoped(
        Stream.fromReadableStream({ evaluate: () => proc.stdout, onError: String }).pipe(
          Stream.decodeText,
          Stream.splitLines,
          Stream.runForEach((line) =>
            Effect.sync(() => {
              fromExtension(r, line)
            }),
          ),
          Effect.ignore,
        ),
      )
      const exited = Effect.promise(async () => await proc.exited).pipe(
        Effect.map((code) => `Exited ${code}`),
      )
      const pings = pinging(r, (n) => {
        if (r.missed > 1) {
          noteIn(log, `ping ${n - 1} unanswered in ${PING_MS / 1000} s`)
        }
        write(r, { jsonrpc: "2.0", id: `${OWN}${n}`, method: "ping" })
      }).pipe(
        Effect.tap(() =>
          Effect.promise(async () => {
            noteIn(log, `${MISSES} pings in a row unanswered; stopping it`)
            noteIn(log, await pipesSeen(path.join(root, "kept"), `${r.spec.name}.${run}.`))
          }),
        ),
      )
      return yield* Effect.raceFirst(exited, pings)
    })

  const keep = (s: Spec, adopted: KeptRun | null) =>
    Effect.gen(function* keeping() {
      const r: Running = {
        spec: s,
        run: 0,
        proc: null,
        filter: filterOf(s),
        missed: 0,
        open: new Set(),
        asks: new Map(),
        ready: false,
        adopted,
        logFrom: 0,
        follows: new Set(),
      }
      running.set(s.name, r)
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (running.get(s.name) === r) {
            running.delete(s.name)
          }
        }),
      )
      let failures = 0
      // gap-filler: not a clock: each pass waits for the extension's process to end; the sleep is
      // the restart's backoff.
      for (;;) {
        const started = Date.now()
        const reason = yield* Effect.scoped(once(r)).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              emit({ t: "down", extension: s.name, run: r.run, reason: "Stopped" })
            }),
          ),
        )
        emit({ t: "down", extension: s.name, run: r.run, reason })
        yield* Effect.logInfo(`${s.name}: ${reason}`)
        // Killed by a signal: the host's own stop (launchd or systemd stopping it, a swap, a
        // reinstall) signals its children as it goes, and its interruption lands within the grace
        // and ends this pass unreported. An exit nothing in the host asked for outlives it: a crash,
        // but for one it was asked for (a stop or restart from someone on the machine).
        if (signalled(reason)) {
          yield* Effect.sleep(STOPPED_GRACE_MS)
        }
        if (!askedToStop(reason)) {
          const from = s.package?.from ?? s.package?.source ?? ""
          reportError({
            surface: `extension:${s.name}`,
            kind: "crash",
            message: reason,
            stack: runTail(path.join(options.dir, "extensions", s.name, "log"), r.logFrom),
            version: from.includes("#") ? (from.split("#").at(-1) ?? "").slice(0, 12) : "",
          })
        }
        failures = Date.now() - started > STABLE_MS ? 0 : failures + 1
        yield* Effect.sleep(Math.min(1000 * 2 ** failures, MAX_BACKOFF_MS))
      }
    }).pipe(Effect.scoped)

  const want = (specs: readonly Spec[]) =>
    Effect.gen(function* wanting() {
      for (const [name, was] of wanted) {
        const now = specs.find((s) => s.name === name)
        if (now === undefined || !same(now, was)) {
          wanted.delete(name)
          yield* FiberMap.remove(fibers, name)
        }
        // Not run here any more: its package goes, its folder (its state) stays.
        if (now === undefined) {
          setAside(path.join(options.dir, "extensions", name, "pkg"))
        }
      }
      for (const s of specs) {
        if (!wanted.has(s.name)) {
          wanted.set(s.name, s)
          yield* FiberMap.run(fibers, s.name, keep(s, kept.claim(s.name, specKey(s))))
        }
      }
      // Those a host before left that aren't wanted as they ran.
      const swept = kept.sweep()
      if (swept > 0) {
        yield* Effect.logInfo(`Stopped ${swept} extensions a host before left running`)
      }
      // The bundles set aside that no run goes on from any more.
      yield* Effect.tryPromise(async () => {
        await pruneRetired(kept.inUse())
      }).pipe(Effect.ignore)
      yield* Effect.promise(async () => {
        await writingFileAtomic(wantFile, JSON.stringify(specs))
      })
    })

  const pump = async (id: string, from: ReadableStream<Uint8Array>, fd: 1 | 2) => {
    const decoder = new TextDecoder()
    for await (const chunk of from) {
      emit({ t: "out", id, fd, data: decoder.decode(chunk, { stream: true }) })
    }
  }

  // A turn that never started here ends as a shell's command not found does: a failure, never -1,
  // which is a link gone (remote.ts) and has the core carry the turn on as cut off by a restart.
  const NOT_STARTED = 127
  // From receipt through the host queue and local work, separate from link and core delays.
  const heardAsk = new Map<string, number>()
  const startTurn = (m: Extract<ToHost, { t: "spawn" }>) =>
    Effect.gen(function* starting() {
      const runningAt = linkTime()
      const at = heardAsk.get(m.id)
      heardAsk.delete(m.id)
      if (turnMachine === null) {
        emit({ t: "exit", id: m.id, code: NOT_STARTED })
        return
      }
      // One that can't start here (a program not on this machine, a folder that isn't) ends at
      // once, saying why: it never takes the host's ears with it.
      const cwd =
        m.resolveCwd === true
          ? ((yield* turnMachine.realpath(m.cwd)) ??
            (yield* turnMachine.realpath(turnMachine.home)) ??
            turnMachine.home)
          : m.cwd
      const spawned = yield* Effect.exit(
        turnMachine.spawn(m.argv, {
          cwd,
          env: m.env,
          ...(m.secret !== undefined && { secret: Redacted.make(m.secret) }),
          ...(m.urgent === true && { urgent: true }),
        }),
      )
      if (Exit.isFailure(spawned)) {
        emit({ t: "out", id: m.id, fd: 2, data: `${Cause.pretty(spawned.cause)}\n` })
        emit({ t: "exit", id: m.id, code: NOT_STARTED })
        return
      }
      const p = spawned.value
      turns.set(m.id, p)
      if (m.env.SWITCH_WORK !== undefined) {
        turnWorks.set(p.pid, m.env.SWITCH_WORK)
      }
      emit({
        t: "started",
        id: m.id,
        pid: p.pid,
        ...(m.resolveCwd === true && { cwd }),
        ...(at !== undefined && {
          held: linkTime() - at,
          timing: {
            pulled: pulledAt.get(m) ?? at,
            received: at,
            running: runningAt,
            ready: linkTime(),
          },
        }),
      })
      const out = pump(m.id, p.stdout, 1)
      const err = pump(m.id, p.stderr, 2)
      void Promise.all([p.exited, out, err]).then(([code]) => {
        turns.delete(m.id)
        turnWorks.delete(p.pid)
        emit({ t: "exit", id: m.id, code })
        return code
      })
    })

  const SIGNALS = new Set<string>(["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP"])

  const answer = (id: string, value: string | boolean | null) => {
    const at = heardAsk.get(id)
    heardAsk.delete(id)
    emit({
      t: "fsDone",
      id,
      value,
      ...(at !== undefined && { held: linkTime() - at }),
    })
  }

  const fsDone = (m: Extract<ToHost, { t: "fs" }>) => {
    let value: string | boolean | null = null
    if (m.op === "write") {
      const owned = m.secret === true
      mkdirSync(path.dirname(m.file), { recursive: true, ...(owned && { mode: 0o700 }) })
      writeFileAtomic(m.file, m.text ?? "", owned ? { mode: 0o600 } : {})
      value = true
    } else if (m.op === "exists") {
      value = existsSync(m.file) && statSync(m.file).size > 0
    } else if (existsSync(m.file)) {
      value = realpathSync(m.file)
    }
    answer(m.id, value)
  }

  // A file of this machine's that a turn here gave the core (say's files): stored in its blobs
  // from here, with this host's credential, as the core can't read this disk.
  const blobDone = async (m: Extract<ToHost, { t: "fs" }>) => {
    let value: string | null = null
    try {
      const token = saved(options.dir, options.core)
      if (token !== null && existsSync(m.file) && statSync(m.file).isFile()) {
        const res = await fetch(new URL("/blobs", options.core), {
          method: "PUT",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" },
          body: Bun.file(m.file),
        })
        const said: unknown = await res.json().catch(() => null)
        if (res.ok && typeof said === "object" && said !== null && "hash" in said) {
          value = typeof said.hash === "string" ? said.hash : null
        }
      }
    } catch {
      value = null
    }
    answer(m.id, value)
  }

  const toTurn = (m: Extract<ToHost, { t: "stdin" | "eof" | "signal" | "fs" }>) => {
    const p = turns.get(m.id)
    if (m.t === "fs" && m.op === "blob") {
      void blobDone(m)
    } else if (m.t === "fs") {
      try {
        fsDone(m)
      } catch {
        answer(m.id, null)
      }
    } else if (m.t === "stdin") {
      p?.write(m.data)
    } else if (m.t === "eof") {
      p?.end()
    } else if (SIGNALS.has(m.signal)) {
      p?.kill(m.signal === "SIGKILL" ? "SIGKILL" : "SIGTERM")
    }
  }

  const stopTurns = () => {
    const all = [...turns.values()]
    const started = all.map((p) => startedBy(p.pid))
    for (const p of all) {
      p.kill("SIGTERM")
    }
    setTimeout(() => {
      for (const p of all) {
        p.kill("SIGKILL")
      }
      // What a turn started that its end left to launchd.
      for (const s of started) {
        s.end(STOP_GRACE_MS)
      }
    }, STOP_GRACE_MS)
  }

  // An extension moving between machines takes its folder along (its package stays: each machine
  // adds its own). Packed here once it's stopped, unpacked there before it starts; what was there
  // before is set aside in `.replaced`, never deleted.
  const extensionsDir = path.join(options.dir, "extensions")
  clearCarries(extensionsDir)
  void clearAsides(extensionsDir)
  const pack = async (m: Extract<ToHost, { t: "pack" }>) => {
    const folder = path.join(extensionsDir, m.extension)
    if (!existsSync(folder)) {
      emit({ t: "packed", id: m.id, data: "", done: true, ok: false })
      return
    }
    // A Mac's tar would add an AppleDouble `._` file beside each file with extended attributes.
    const p = Bun.spawn(["tar", "-czf", "-", "--exclude", "./pkg", "-C", folder, "."], {
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    })
    for await (const chunk of p.stdout) {
      emit({
        t: "packed",
        id: m.id,
        data: Buffer.from(chunk).toString("base64"),
        done: false,
        ok: true,
      })
    }
    emit({ t: "packed", id: m.id, data: "", done: true, ok: (await p.exited) === 0 })
  }
  const unpacked = async (m: Extract<ToHost, { t: "unpack" }>, file: string) => {
    const into = path.join(extensionsDir, `.incoming-${m.id}`)
    let ok = m.ok && existsSync(file)
    if (ok) {
      mkdirSync(into, { recursive: true })
      const p = Bun.spawn(["tar", "-xzf", file, "-C", into], { stdout: "ignore", stderr: "ignore" })
      ok = (await p.exited) === 0
    }
    if (ok && !wanted.has(m.extension)) {
      const folder = path.join(extensionsDir, m.extension)
      if (existsSync(folder)) {
        const aside = path.join(extensionsDir, ".replaced", `${m.extension}-${Date.now()}`)
        mkdirSync(path.dirname(aside), { recursive: true })
        renameSync(folder, aside)
      }
      renameSync(into, folder)
    } else {
      ok = false
    }
    await removingWithin(extensionsDir, into)
    rmSync(file, { force: true })
    emit({ t: "unpacked", id: m.id, ok })
  }
  /** Carries a piece failed to write: the folder there stays as it is. */
  const broken = new Set<string>()
  const unpack = (m: Extract<ToHost, { t: "unpack" }>) => {
    const file = path.join(extensionsDir, `.incoming-${m.id}.tgz`)
    try {
      mkdirSync(extensionsDir, { recursive: true })
      appendFileSync(file, Buffer.from(m.data, "base64"))
    } catch {
      broken.add(m.id)
    }
    if (m.done) {
      const whole = !broken.delete(m.id)
      void unpacked({ ...m, ok: m.ok && whole }, file).catch(() => {
        emit({ t: "unpacked", id: m.id, ok: false })
      })
    }
  }

  const inbox = yield* Queue.unbounded<ToHost>()
  // What extensions run, in the order the core said it, apart from the rest: a want that changes
  // them waits for each one it replaces to stop (up to STOP_GRACE_MS each), and a turn's start
  // waited behind it for its folder (6.7 s for one right after a deploy).
  const wants = yield* Queue.unbounded<readonly Spec[]>()
  const handle = (m: ToHost) => {
    if (m.t === "want") {
      return Queue.offer(wants, m.extensions)
    }
    if (m.t === "spawn") {
      return startTurn(m)
    }
    return Effect.sync(() => {
      if (m.t === "stdin" || m.t === "eof" || m.t === "signal" || m.t === "fs") {
        toTurn(m)
      } else if (m.t === "rpc") {
        toExtension(m.extension, m.run, m.message)
      } else if (m.t === "close") {
        const r = running.get(m.extension)
        if (r !== undefined && r.run === m.run) {
          cancelOpen(r)
        }
      } else if (m.t === "awake") {
        held.set(m.on)
      } else if (m.t === "scripts") {
        // The machines its guard keeps heavy work over ssh off (guard.ts).
        if (m.guard !== undefined) {
          try {
            keepFile(machinesFileOf(root), JSON.stringify(m.guard))
          } catch {
            // The last ones it wrote stay.
          }
        }
        scripts.want(m.scripts)
      } else if (m.t === "tail") {
        emit({ t: "tailed", id: m.id, text: scripts.tail(m.script, m.lines) })
      } else if (m.t === "vet") {
        void scripts
          .vet(m.run)
          // A vet that broke finds nothing: the script runs as it would have.
          .catch(() => ({ problems: [], kills: null }))
          .then((found) => {
            emit({ t: "vetted", id: m.id, ...found })
            return null
          })
      } else if (m.t === "pack") {
        void pack(m).catch(() => {
          emit({ t: "packed", id: m.id, data: "", done: true, ok: false })
        })
      } else if (m.t === "unpack") {
        unpack(m)
      }
    })
  }
  // Each message from the core on its own: one that fails is logged, and the host hears the next.
  yield* Effect.forkScoped(
    Effect.forever(
      Effect.flatMap(Queue.take(inbox), (m) =>
        handle(m).pipe(
          Effect.catchCause((cause) => Effect.logWarning(`The core's ${m.t} failed`, cause)),
        ),
      ),
    ),
  )
  yield* Effect.forkScoped(
    Effect.forever(
      Effect.flatMap(Queue.take(wants), (specs) =>
        want(specs).pipe(
          Effect.catchCause((cause) => Effect.logWarning("The core's want failed", cause)),
        ),
      ),
    ),
  )

  // What the core last wanted runs now, before it's reached.
  // One that won't read is no list: nothing runs until the core says what.
  if (existsSync(wantFile)) {
    const last = decodeWant(readFileSync(wantFile, "utf-8"))
    yield* Option.isSome(last)
      ? want(last.value)
      : Effect.logWarning(`Unreadable ${wantFile}: waiting for the core`)
  }

  const connect = Effect.gen(function* connecting() {
    const q = yield* outbound()
    link = q
    q.offer({
      t: "hello",
      machine: options.machine,
      os: options.os,
      ...(RELEASE !== null && { target: TARGET }),
      provides: [...options.provides],
      ...(options.turns && {
        turns: {
          home: homedir(),
          resolveOnSpawn: true,
          dir: options.dir,
          env: Object.fromEntries(
            Object.entries(process.env).filter((kv): kv is [string, string] => kv[1] !== undefined),
          ),
          // A token login's token stays in this machine's Keychain: only signed-in logins go.
          logins: options.turns.logins
            .filter((l) => l.keychain === undefined)
            .map((l) => ({
              id: l.id,
              ...(l.provider && { provider: l.provider }),
              ...(l.configDir !== undefined && { configDir: l.configDir }),
              ...(l.acp === undefined ? {} : { acp: l.acp }),
            })),
          ...(guard && { guard }),
          ...hooks,
        },
      }),
    })
    for (const r of running.values()) {
      if (r.proc !== null) {
        q.offer({ t: "up", extension: r.spec.name, run: r.run })
      }
    }
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (link === q) {
          link = null
        }
        for (const r of running.values()) {
          cancelOpen(r)
          lostAsks(r)
        }
        // Nothing reads them now: the core carries them on from the record.
        stopTurns()
        held.set(false)
      }).pipe(Effect.andThen(q.close)),
    )
    const session: Link = {
      send: (m) => {
        if (m.t === "fs" || m.t === "spawn") {
          heardAsk.set(m.id, linkTime())
        }
        Queue.offerUnsafe(inbox, m)
      },
      receive: q.receive,
      split: q.split,
    }
    return session
  })

  const report = (reports: readonly ErrorReport[]) => {
    if (link === null) {
      return false
    }
    link.offer({ t: "errors", reports: [...reports] })
    return true
  }

  const shape: HostShape = { connect, report, leave: kept.leave }
  return shape
})

const text = new TextDecoder()

/**
 * Opens the link's bulk socket (`/hosts/bulk?link=<id>`, the core's offer with its release) and
 * waits for the core's beat on it: null when it doesn't come, and the bulk stays on the link's own.
 */
const openBulk = (url: string, id: string) => {
  const sockets = watchedSockets()
  const address = new URL(url)
  address.pathname = "/hosts/bulk"
  address.searchParams.set("link", id)
  return Effect.gen(function* opening() {
    const socket = yield* Socket.makeWebSocket(address.href)
    const reader = yield* socket.reader
    const writer = yield* socket.writer
    const ready = yield* reader.pull.pipe(Effect.timeoutOption(RELEASE_WAIT_MS))
    if (Option.isNone(ready)) {
      console.warn("The core's bulk socket didn't answer: the bulk goes by the link's own")
      return null
    }
    // The core only beats on it; a pull fails once it's gone.
    const lost = Effect.forever(reader.pull)
    return { writer, sockets, lost }
  }).pipe(
    Effect.provide(sockets.layer),
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        console.warn(`The core's bulk socket didn't open: ${Cause.pretty(cause).split("\n")[0]}`)
        return null
      }),
    ),
  )
}

/** How often a link beats, how long silent is dead, and what looks at its sockets: a test's own. */
const LINK = { beatMs: BEAT_MS, silentMs: SILENT_MS, look: socketsSeen }

interface Linked {
  /** When the core first answered. */
  at: number | null
  /** What this machine says of its sockets while one of them doesn't send. */
  stalled: Promise<string> | null
}

/**
 * One link to the core at `url`, until it drops. `linked` is set once the core answers. True when
 * this host took another release in its place (release.ts), the core's before it said anything to
 * it or the next one as the deploy puts it in: it exits.
 */
const link1 = (host: HostShape, url: string, linked: Linked, by: typeof LINK) => {
  const sockets = watchedSockets()
  return Effect.scoped(
    Effect.gen(function* dialing() {
      const socket = yield* Socket.makeWebSocket(url)
      const reader = yield* socket.reader
      const writer = yield* socket.writer
      const first = yield* reader.pull.pipe(Effect.timeoutOption(RELEASE_WAIT_MS))
      if (Option.isSome(first)) {
        linked.at = Date.now()
      }
      const early: ToHost[] = []
      let bulkId: string | undefined
      for (const frame of Option.getOrElse(first, () => [])) {
        const m = decodeToHost(typeof frame === "string" ? frame : text.decode(frame))
        if (Option.isNone(m) || m.value.t === "beat") {
          continue
        }
        if (m.value.t !== "release") {
          early.push(m.value)
        } else if (yield* takeRelease(url, m.value)) {
          return true
        } else {
          bulkId = m.value.bulk
        }
      }
      // The bulk's own socket, when the core offers one and it opens; else it all goes by this one.
      const bulk = bulkId === undefined ? null : yield* openBulk(url, bulkId)
      const session = yield* host.connect
      for (const m of early) {
        session.send(m)
      }
      const bulkOut =
        bulk === null || session.split === undefined
          ? Effect.never
          : session
              .split()
              .pipe(
                Stream.runForEach((m) =>
                  Effect.andThen(bulk.writer.write(JSON.stringify(m)), bulk.sockets.drained),
                ),
              )
      let heard = Date.now()
      const out = session.receive.pipe(
        Stream.runForEach((m) => {
          if (m.t !== "started" || m.timing === undefined) {
            return Effect.andThen(writer.write(JSON.stringify(m)), sockets.drained)
          }
          const writing = linkTime()
          const frame = JSON.stringify({ ...m, timing: { ...m.timing, writing } })
          return Effect.tap(writer.write(frame), () =>
            Effect.sync(() => {
              // Completion cannot ride its own frame. Log a blocked writer under the same id.
              const ms = linkTime() - writing
              if (ms >= 100 && /^[a-f0-9-]{36}$/u.test(m.id)) {
                console.warn(`slow spawn ack write: ${m.id} ${ms} ms`)
              }
            }),
          ).pipe(Effect.andThen(sockets.drained))
        }),
      )
      // Until the link drops, or the release going in is swapped in here (true).
      const inbound = Effect.gen(function* hearing() {
        for (;;) {
          const frames = yield* reader.pull
          const arrival = linkTime()
          heard = Date.now()
          linked.at ??= heard
          for (const frame of frames) {
            const m = decodeToHost(typeof frame === "string" ? frame : text.decode(frame))
            if (Option.isNone(m) || m.value.t === "beat") {
              continue
            }
            if (m.value.t !== "next") {
              if (m.value.t === "spawn") {
                pulledAt.set(m.value, arrival)
              }
              session.send(m.value)
            } else if (yield* takeNext(url, m.value)) {
              return true
            }
          }
        }
      })
      const beats = Effect.gen(function* beating() {
        let announced = false
        // periodic: a heartbeat; the core echoes each, and a link silent past SILENT_MS is dead.
        for (;;) {
          yield* writer.write(JSON.stringify({ t: "beat" }))
          sockets.ping()
          bulk?.sockets.ping()
          yield* Effect.sleep(by.beatMs)
          // Looked at while it's stalled, as nothing says why once the socket's gone.
          const pings = [sockets, ...(bulk === null ? [] : [bulk.sockets])].map(
            (s) => s.made.unanswered,
          )
          if (Math.max(...pings) < STALLED_PINGS) {
            linked.stalled = null
          } else if (Math.min(...pings) === 0) {
            linked.stalled ??= by.look(url)
          }
          if (linked.at !== null && !announced) {
            announced = true
            yield* Effect.logInfo("Reached the core")
          }
        }
      })
      // A machine back from sleep (the clock jumped past its timers): the link it held is most
      // likely dead, the core restarted meanwhile, and the next beat is up to 20 s off. It's
      // dialed again at once.
      const woke = Effect.gen(function* watching() {
        let last = Date.now()
        // periodic: a sleep shows only as the wall clock jumping between ticks.
        for (;;) {
          yield* Effect.sleep(WAKE_TICK_MS)
          const now = Date.now()
          if (now - last > WAKE_GAP_MS) {
            return yield* Effect.fail(
              `No tick for ${Math.round((now - last) / 1000)} s: asleep, or this process stalled`,
            )
          }
          last = now
        }
      })
      const quiet = Effect.andThen(
        silence(() => heard, by.silentMs),
        Effect.suspend(() => Effect.fail(linked.at === null ? "No answer" : "The core went quiet")),
      )
      // The bulk's socket going is the link going: both are dialed again together. The core can't
      // tell that one from a host with nothing to say: here its pings do. (The link's own the core
      // drops, as it hears no beat.)
      const bulkGone =
        bulk === null
          ? Effect.never
          : Effect.raceFirst(
              bulk.lost,
              Effect.andThen(
                silence(() => bulk.sockets.made.arrived, by.silentMs),
                Effect.fail("The bulk's socket stopped sending"),
              ),
            )
      const ended = yield* Effect.raceFirst(
        Effect.raceFirst(out, Effect.raceFirst(bulkOut, bulkGone)),
        Effect.raceFirst(inbound, Effect.raceFirst(beats, Effect.raceFirst(quiet, woke))),
      )
      return ended === true
    }),
  ).pipe(Effect.provide(sockets.layer))
}

/**
 * Why a link that held dropped, for the host's log: Dec 11 one dropped and the log said only "not
 * reached yet", so nothing told a stall from the core's restart or the network.
 */
export const droppedWhy = (heldMs: number, cause: Cause.Cause<unknown>) => {
  const why =
    Cause.pretty(cause)
      .split("\n")[0]
      ?.replace(/^\w*Error: /u, "") ?? ""
  return `The link to the core dropped after ${Math.round(heldMs / 1000)} s: ${why.slice(0, 200)}`
}

/** A link dropped with one of its sockets not sending: what this machine said of them meanwhile. */
const sayStalled = (seen: string) => {
  const message = "One of the link's sockets to the core had stopped sending, the other hadn't"
  console.warn(`${message}:\n${seen}`)
  reportError({ surface: "host", message, stack: seen })
  return null
}

/** Equal jitter on a doubling ceiling, as T3's supervisor waits between failed attempts. */
const retryMs = (failures: number) => {
  const ceiling = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** failures)
  return Math.round(ceiling / 2 + (ceiling / 2) * Math.random())
}

/**
 * Keeps a link to the core (`ws://…/hosts`, its credential in the address): a link that held drops
 * into a retry at once; attempts that fail are tried again each second while the core was there
 * lately (RESTART_MS), then back off with jitter to 5 s. The address is
 * asked for each time, so a lost credential is renewed. Ends once the host has taken the core's
 * release in place of its own.
 */
export const dial = <E, R>(host: HostShape, address: Effect.Effect<string, E, R>, by = LINK) =>
  Effect.gen(function* keeping() {
    let failures = 0
    let reached = Date.now()
    const lost = { at: 0 }
    // A machine asleep tries nothing, so the stretch out of reach starts over when the wall clock
    // jumps (Dec 29: 20 minutes asleep, then one failed dial on waking reported the core).
    const awake = { at: Date.now() }
    const tick = () => {
      const now = Date.now()
      if (now - awake.at > WAKE_GAP_MS) {
        lost.at = now
      }
      awake.at = now
    }
    // periodic: a sleep shows only as the wall clock jumping between ticks.
    yield* Effect.forkChild(
      Effect.forever(Effect.andThen(Effect.sleep(WAKE_TICK_MS), Effect.sync(tick))),
    )
    /** When the stretch out of reach began. An attempt may fail on waking, before the ticker ran. */
    const away = () => {
      tick()
      return Math.max(reached, lost.at)
    }
    // gap-filler: not a clock: each pass holds the link until it drops; the sleep is a retry's
    // jittered backoff.
    for (;;) {
      const url = yield* address
      const shown = url.replace(/token=[^&]+/u, "token=…")
      const linked: Linked = { at: null, stalled: null }
      // A core down for a restart (a deploy's swap) is retried quietly; only one still away past
      // DOWN_REPORTED_MS of this machine awake is a failure, logged as one and so reported.
      const taken = yield* link1(host, url, linked, by).pipe(
        Effect.catchCause((cause) => {
          void linked.stalled?.then(sayStalled)
          if (linked.at !== null) {
            return Effect.logInfo(droppedWhy(Date.now() - linked.at, cause)).pipe(Effect.as(false))
          }
          if (!downTooLong(away(), Date.now())) {
            return Effect.logInfo(`Core at ${shown} not reached yet, retrying`).pipe(
              Effect.as(false),
            )
          }
          // Past a restart's length: a core out of reach is a failure, unless this machine has no
          // uplink, when the stretch starts over as it does for a restart.
          return uplinkDown.pipe(
            Effect.flatMap((down) => {
              if (down) {
                lost.at = Date.now()
                return Effect.logInfo(`Core at ${shown} not reached: no uplink, retrying`)
              }
              return Effect.logWarning(`Core at ${shown}`, cause)
            }),
            Effect.as(false),
          )
        }),
      )
      if (taken) {
        return
      }
      const held = linked.at !== null && Date.now() - linked.at > LINKED_MS
      failures = held ? 0 : failures + 1
      if (linked.at !== null) {
        reached = Date.now()
      }
      let wait = retryMs(failures)
      if (held) {
        wait = Math.round(LOST_RETRY_MS * (0.5 + Math.random() / 2))
      } else if (Date.now() - reached < RESTART_MS) {
        wait = Math.round(RESTART_RETRY_MS * (0.5 + Math.random() / 2))
      }
      yield* Effect.sleep(wait)
    }
  })
