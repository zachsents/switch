import { InstalledAgent } from "@switch/agent/acp-install"
// What a machine's extension host and the core say to each other: one WebSocket per host
// (`/hosts`), or a pair of queues for the host inside the core. An extension's MCP messages ride it
// whole, tagged with its run, one per time it was started, so nothing meant for one run reaches the
// next. Agent turns the core places on another machine run there as processes the host starts,
// their stdio relayed here, as T3 Code runs a thread in a remote environment's own server.
import { ErrorReported } from "@switch/brain"
import { SUBSCRIPTIONS } from "@switch/models"
import { Effect, Schema } from "effect"
import type { Stream } from "effect"

export const spec = Schema.Struct({
  name: Schema.String,
  /** Run from the extension's folder. */
  command: Schema.optionalKey(Schema.Array(Schema.String)),
  /** An installed package instead: added from `source`; its `main` run with bun, else `command`. */
  package: Schema.optionalKey(
    Schema.Struct({
      source: Schema.String,
      name: Schema.String,
      main: Schema.optionalKey(Schema.String),
      /** A monorepo's folder (`path` of `from`): each host packs it itself, as `source` is the core's file. */
      from: Schema.optionalKey(Schema.String),
      path: Schema.optionalKey(Schema.String),
    }),
  ),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** A Switchboard appendage, made an extension. */
  shim: Schema.optionalKey(Schema.Literal("switchboard")),
  /** Only the tools that only look. */
  readOnly: Schema.optionalKey(Schema.Boolean),
})
/** How a host runs an extension. */
export type Spec = typeof spec.Type

/** A script a host runs apart from itself (scripts.ts): set anew, a new `gen`. */
export const scriptSpec = Schema.Struct({
  id: Schema.String,
  gen: Schema.Number,
  name: Schema.String,
  run: Schema.String,
  env: Schema.Record(Schema.String, Schema.String),
  /** It ended on its own: its log is kept, and it isn't run again. */
  ended: Schema.optionalKey(Schema.Boolean),
  /** This run's pid as last reported, once it was started. */
  pid: Schema.optionalKey(Schema.Number),
  /** Times this run was started again after a stop. */
  restarts: Schema.optionalKey(Schema.Number),
})
export type ScriptSpec = typeof scriptSpec.Type

const message = Schema.Record(Schema.String, Schema.Unknown)
/** Part of an extension's folder as a gzipped tar, base64; the last says whether all of it came. */
const piece = { data: Schema.String, done: Schema.Boolean, ok: Schema.Boolean }
const at = { extension: Schema.String, run: Schema.Number }

// Agent turns the core runs on this host's machine: each process by the core's id for it.
const proc = { id: Schema.String }
// `blob`: the host stores the file in the core's blobs itself, over HTTP, and says its hash.
const fsOp = Schema.Literals(["write", "exists", "realpath", "blob"])

const toHost = Schema.Union([
  /** Everything this host should run; anything else it stops. */
  Schema.Struct({ t: Schema.Literal("want"), extensions: Schema.Array(spec) }),
  /** Every script this host should run or keep the log of; any other it stops and clears. */
  Schema.Struct({
    t: Schema.Literal("scripts"),
    scripts: Schema.Array(scriptSpec),
    /**
     * The machines its guard keeps an agent's heavy work over ssh off, by every name ssh reaches
     * them by (guard.ts, service.ts): `kept`, the laptops and services; `services`, those alone.
     */
    guard: Schema.optionalKey(
      Schema.Struct({ kept: Schema.Array(Schema.String), services: Schema.Array(Schema.String) }),
    ),
  }),
  /** A script's last lines of output, answered by `tailed` with the same id. */
  Schema.Struct({
    t: Schema.Literal("tail"),
    id: Schema.String,
    script: Schema.String,
    lines: Schema.Number,
  }),
  /** What's wrong with a script with this run there, answered by `vetted` (script-vet.ts). */
  Schema.Struct({ t: Schema.Literal("vet"), id: Schema.String, run: Schema.String }),
  Schema.Struct({ t: Schema.Literal("rpc"), ...at, message }),
  /** An extension moving away: its folder, stopped already, sent back in `packed` pieces. */
  Schema.Struct({ t: Schema.Literal("pack"), id: Schema.String, extension: Schema.String }),
  /** An extension moving here: its folder in pieces, in place of what's here once `done`. */
  Schema.Struct({
    t: Schema.Literal("unpack"),
    id: Schema.String,
    extension: Schema.String,
    ...piece,
  }),
  /** The core is done with this run's session: what it asked is cancelled. */
  Schema.Struct({ t: Schema.Literal("close"), ...at }),
  Schema.Struct({ t: Schema.Literal("beat") }),
  /** Turns run here now (true) or none do: the machine is held awake while they do. */
  Schema.Struct({ t: Schema.Literal("awake"), on: Schema.Boolean }),
  /**
   * Said first on every link: the core's release (null in dev), and each target's build it carries,
   * by its SHA-256 (null: a signed bundle, checked by its signature). release.ts.
   */
  Schema.Struct({
    t: Schema.Literal("release"),
    release: Schema.NullOr(Schema.String),
    builds: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
    /**
     * The link's bulk socket (`/hosts/bulk?link=<this>`): what the extensions say goes there, so a
     * turn's ask never waits behind a camera's frames in one socket's buffers. A host before it
     * ignores it and keeps everything on the one socket.
     */
    bulk: Schema.optionalKey(Schema.String),
  }),
  /** A release on its way, its builds as `release`'s: fetched ahead; `now`, it's going in. */
  Schema.Struct({
    t: Schema.Literal("next"),
    release: Schema.String,
    builds: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
    now: Schema.Boolean,
  }),
  Schema.Struct({
    t: Schema.Literal("spawn"),
    resolveCwd: Schema.optionalKey(Schema.Boolean),
    ...proc,
    argv: Schema.Array(Schema.String),
    cwd: Schema.String,
    env: Schema.Record(Schema.String, Schema.String),
    /** A login's token, read once by the process on fd 3: never in its environment or arguments. */
    secret: Schema.optionalKey(Schema.String),
    /** At its normal priority, not clamped to utility (a Machine spawn's `urgent`). */
    urgent: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ t: Schema.Literal("stdin"), ...proc, data: Schema.String }),
  Schema.Struct({ t: Schema.Literal("eof"), ...proc }),
  Schema.Struct({ t: Schema.Literal("signal"), ...proc, signal: Schema.String }),
  Schema.Struct({
    t: Schema.Literal("fs"),
    ...proc,
    op: fsOp,
    file: Schema.String,
    text: Schema.optionalKey(Schema.String),
    /** A write only its owner reads. */
    secret: Schema.optionalKey(Schema.Boolean),
  }),
])
export type ToHost = typeof toHost.Type

// A monotonic clock per process. Absolute marks help match logs, not measure one-way
// network latency: the clocks on the two machines need not agree.
export const linkTime = () => Math.round(performance.timeOrigin + performance.now())

// Reader batch arrival, before decoding. Never accept this local timestamp from the peer.
export const pulledAt = new WeakMap<object, number>()

export interface SpawnWrite {
  queued?: number
  writing?: number
  written?: number
}

export const spawnHostTimes = Schema.Struct({
  pulled: Schema.Number,
  received: Schema.Number,
  running: Schema.Number,
  ready: Schema.Number,
  writing: Schema.optionalKey(Schema.Number),
})

/** A login on the host's machine that can take turns. */
export const login = Schema.Struct({
  id: Schema.String,
  provider: Schema.optionalKey(Schema.Literals(SUBSCRIPTIONS)),
  configDir: Schema.optionalKey(Schema.String),
  acp: Schema.optionalKey(InstalledAgent),
})

const toCore = Schema.Union([
  Schema.Struct({
    t: Schema.Literal("hello"),
    machine: Schema.String,
    os: Schema.String,
    /** What its build is for, as release.ts's TARGET: a release carries a build for each. */
    target: Schema.optionalKey(Schema.String),
    provides: Schema.Array(Schema.String),
    /** Turns it can run: its home, environment, logins and, on the user's laptop, its guard. */
    turns: Schema.optionalKey(
      Schema.Struct({
        home: Schema.String,
        resolveOnSpawn: Schema.optionalKey(Schema.Boolean),
        /** Its state folder, where accounts lent to it keep their homes. */
        dir: Schema.optionalKey(Schema.String),
        env: Schema.Record(Schema.String, Schema.String),
        logins: Schema.Array(login),
        /** The loopback port its turns' hooks reach the core through (hook-relay.ts). */
        hooks: Schema.optionalKey(Schema.Number),
        guard: Schema.optionalKey(
          Schema.Struct({
            hook: Schema.optionalKey(Schema.String),
            bin: Schema.String,
            envFile: Schema.String,
          }),
        ),
      }),
    ),
  }),
  Schema.Struct({ t: Schema.Literal("up"), ...at }),
  Schema.Struct({ t: Schema.Literal("down"), ...at, reason: Schema.String }),
  Schema.Struct({ t: Schema.Literal("rpc"), ...at, message }),
  Schema.Struct({ t: Schema.Literal("beat") }),
  Schema.Struct({
    t: Schema.Literal("started"),
    ...proc,
    pid: Schema.Number,
    timing: Schema.optionalKey(spawnHostTimes),
    cwd: Schema.optionalKey(Schema.String),
    held: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({
    t: Schema.Literal("out"),
    ...proc,
    fd: Schema.Literals([1, 2]),
    data: Schema.String,
  }),
  Schema.Struct({ t: Schema.Literal("exit"), ...proc, code: Schema.Number }),
  /** Where a script stands: running as `pid`, started again `restarts` times; ended with `code`. */
  Schema.Struct({
    t: Schema.Literal("script"),
    id: Schema.String,
    gen: Schema.Number,
    pid: Schema.Number,
    restarts: Schema.Number,
    code: Schema.optionalKey(Schema.Number),
    tail: Schema.optionalKey(Schema.String),
  }),
  /** A process of an agent's it stopped for outgrowing half its machine's memory (runaway.ts). */
  Schema.Struct({
    t: Schema.Literal("runaway"),
    pid: Schema.Number,
    command: Schema.String,
    /** Its footprint when stopped, and the machine's memory, in bytes. */
    bytes: Schema.Number,
    total: Schema.Number,
    /** How long it ran, in seconds. */
    ran: Schema.Number,
    /** Its marks: the work it ran for, or the extension. */
    work: Schema.optionalKey(Schema.String),
    extension: Schema.optionalKey(Schema.String),
  }),
  /** The command lines of its processes that loop with sleep, every minute (loops.ts). */
  Schema.Struct({ t: Schema.Literal("loops"), commands: Schema.Array(Schema.String) }),
  /** The works whose turns' commands ran in the last minute (worked.ts). */
  Schema.Struct({ t: Schema.Literal("worked"), works: Schema.Array(Schema.String) }),
  /** Failures this host's process saw itself (brain errors.ts), counted. */
  Schema.Struct({ t: Schema.Literal("errors"), reports: Schema.Array(ErrorReported.payload) }),
  Schema.Struct({ t: Schema.Literal("packed"), id: Schema.String, ...piece }),
  Schema.Struct({ t: Schema.Literal("unpacked"), id: Schema.String, ok: Schema.Boolean }),
  Schema.Struct({
    t: Schema.Literal("vetted"),
    id: Schema.String,
    problems: Schema.Array(Schema.String),
    /** What in it kills by name; a host before it says nothing of that. */
    kills: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    t: Schema.Literal("tailed"),
    id: Schema.String,
    text: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    t: Schema.Literal("fsDone"),
    ...proc,
    value: Schema.Union([Schema.String, Schema.Boolean, Schema.Null]),
    /** How long the host held the ask, from hearing it to answering: the rest of its wait was the
     * wire or the core's own thread. */
    held: Schema.optionalKey(Schema.Number),
  }),
])
export type ToCore = typeof toCore.Type

export const decodeToHost = Schema.decodeUnknownOption(Schema.fromJsonString(toHost))
export const decodeToCore = Schema.decodeUnknownOption(Schema.fromJsonString(toCore))

/**
 * A link heard nothing from this long is dead, on either end: Switchboard's bound, its core's and
 * its clients' alike (crates/core/src/ws.rs `SILENT_FOR`, crates/sb/src/client.rs).
 */
export const SILENT_MS = 75_000

/**
 * A host beats every 20 s: one heard from nothing for this long is asleep, or its link is going,
 * and gets no new turn (agent hosts.ts `reachable`), well before it's dead (SILENT_MS).
 */
export const QUIET_MS = 45_000

/**
 * Ends once `last` is `ms` ago: a deadline each word from the far end moves on, looked at only once
 * it's reached.
 */
export const silence = (last: () => number, ms: number): Effect.Effect<void> =>
  Effect.suspend(() => {
    const left = last() + ms - Date.now()
    return left < 0 ? Effect.void : Effect.andThen(Effect.sleep(left + 1), silence(last, ms))
  })

/** One host's link, as the core holds it. */
export interface Link {
  readonly send: (m: ToHost, trace?: SpawnWrite) => void
  readonly receive: Stream.Stream<ToCore>
  /**
   * When anything last came over its own socket, not the bulk's (ms); unset for one that's never
   * quiet (the core's own).
   */
  readonly heard?: () => number
  /** A host's side: its bulk from now on, for a socket of its own (host.ts `Outbound.split`). */
  readonly split?: () => Stream.Stream<ToCore>
}
