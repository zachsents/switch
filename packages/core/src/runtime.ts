// The core's side of the extension hosts. Each machine's host links in (`/hosts`; the core's own
// machine through the host inside it) and says what it provides. Placement, brain state, says which
// machine runs each extension: the core tells every host its list and puts each running extension
// on the gateway, its MCP relayed over the link. An extension never placed goes to the first
// machine with what it needs. Extensions are installed from a git URL or package name: added once
// here, in a folder dropped after, to read its manifest and pin its version (as T3 Code's clone
// tracker drops a partial checkout); then each host running it adds the pinned source itself.
//
// A host whose link ends isn't gone until it's been silent as long as a dead link (SILENT_MS): its
// extensions stay placed and listed, their calls waiting, and a host that links again in time (a
// restart, a dropped connection) is as if it never left. As Switchboard's presence: a link is
// online until it's gone, and a core's restart records nothing (crates/core/src/ws.rs). The log
// says when an extension's run comes up or goes down only when that changes.
import { parseJSONRPCMessage } from "@modelcontextprotocol/server"
import type { JSONRPCMessage, Transport } from "@modelcontextprotocol/server"
import type { Database } from "bun:sqlite"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import {
  Brain,
  defineRead,
  EventId,
  installedExtensions,
  InstallExtension,
  knownExtensions,
  lacking,
  machines as knownMachines,
  PlaceExtension,
  Rejected,
  RemoveExtension,
  ReportMachine,
  reportEvents,
  ExtensionPlaced,
  extensionPlacements,
  ExtensionInstalled,
  ExtensionRemoved,
  ExtensionUpdated,
  UpdateExtension,
} from "@switch/brain"
import type { Installed } from "@switch/brain"
import { AccountRemoved, allAccounts, Hosts, hostsOf, Sessions } from "@switch/agent"
import { Gateway, inProcess } from "@switch/gateway"
import type { Plug } from "@switch/gateway"
import { defineApp, readManifest, removingWithin, tool } from "switch-ext-kit"
import type { Json } from "switch-ext-kit"
import type { Cause } from "effect"
import {
  Context,
  Deferred,
  Effect,
  FiberMap,
  Layer,
  Option,
  PubSub,
  Queue,
  Schema,
  Semaphore,
  Stream,
} from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"
import type { HttpServerRequest } from "effect/http"
import type { Socket } from "effect/socket"

import { CoreConfig } from "./config.ts"
import type { App, ExtensionOptions } from "./config.ts"
import { CredentialIssued, extensionToken, generations, hookToken } from "./credentials.ts"
import { addPackage } from "./host.ts"
import { decodeToCore, linkTime, pulledAt, silence, SILENT_MS } from "./link.ts"
import { ExtensionDown, ExtensionUp } from "./extension-runs.ts"
import type { Link, SpawnWrite, Spec, ToCore, ToHost } from "./link.ts"
import { followTo, packFolder } from "./pack.ts"
import {
  buildsOf,
  decodeAppPublished,
  decodeLanded,
  DeployAppPublished,
  DeployLanded,
  noteTarget,
  RELEASE,
  RELEASE_NAME,
  releaseOf,
} from "./release.ts"
import { remoteMachine } from "./remote.ts"
import type { Vetted } from "./script-vet.ts"
import { SpawnDelayed } from "./stalls.ts"
import type { SpawnDelay } from "./stalls.ts"
import { Stopping } from "./stopping.ts"
import { loopsEvents } from "./loops.ts"
import { stoppedRunaway } from "./runaway.ts"
import { workedEvents } from "./worked.ts"
import type { Remote } from "./remote.ts"
import {
  guardMachines,
  reported,
  ScriptEnded,
  ScriptRetired,
  ScriptSet,
  scriptsFor,
} from "./scripts.ts"

interface Session {
  readonly run: number
  readonly transport: Transport
  /** Ends it: `tell` asks the host to cancel what it asked. */
  readonly end: (tell: boolean) => void
}

interface Connected {
  readonly machine: string
  readonly provides: readonly string[]
  readonly link: Link
  /** Each running extension's current run. */
  readonly runs: Map<string, number>
  readonly sessions: Map<string, Session>
  /** The placed extensions it was last told to run. */
  readonly sent: Set<string>
  /** When it linked. */
  readonly at: number
}

/** An extension's folder on its way from one host to another, by the carry's id. */
interface Carry {
  readonly extension: string
  readonly from: Connected
  readonly to: Connected
  /** A piece came: a host that says nothing for CARRY_QUIET_MS (and `more` once it's all sent) has let it drop. */
  readonly heard: (more: number) => void
  readonly done: (ok: boolean) => void
}

const CARRY_QUIET_MS = 60_000
/** What the host it goes to has to unpack it in, once the last piece is sent. */
const UNPACK_MS = 10 * 60_000

interface Waiter {
  readonly machine: string
  readonly extension: string
  readonly done: (found: { readonly host: Connected; readonly run: number }) => void
}

export interface MachineView {
  readonly machine: string
  readonly os: string
  readonly provides: readonly string[]
  readonly online: boolean
  readonly extensions: readonly { readonly name: string; readonly running: boolean }[]
}

export class Runtime extends Context.Service<
  Runtime,
  {
    /** Serves one host's link until it ends. */
    readonly serve: (link: Link) => Effect.Effect<void>
    readonly machines: Effect.Effect<{
      readonly machines: readonly MachineView[]
      readonly installed: readonly Installed[]
      readonly unplaced: readonly { readonly name: string; readonly needs: readonly string[] }[]
    }>
    readonly install: (
      from: string,
      machine?: string,
      folder?: string,
      pin?: boolean,
    ) => Effect.Effect<Installed, Rejected>
    readonly update: (extension: string) => Effect.Effect<Installed, Rejected>
    readonly place: (extension: string, machine: string) => Effect.Effect<number, Rejected>
    readonly remove: (extension: string) => Effect.Effect<number, Rejected>
    /** An extension that dials in (a client), speaking MCP over `transport` until it closes. */
    readonly dialed: (name: string, transport: Transport) => Effect.Effect<void>
    /** A script's last lines of output, from the host on `machine`: null when it's offline. */
    readonly tail: (machine: string, script: string, lines: number) => Effect.Effect<string | null>
    /**
     * What's wrong with a script with this run on `machine`, from its host (script-vet.ts): null
     * when it's offline or doesn't answer.
     */
    readonly vet: (machine: string, run: string) => Effect.Effect<Vetted | null>
    /** Said to every host linked: how many. */
    readonly tell: (m: ToHost) => Effect.Effect<number>
    /** When each host linked now linked. */
    readonly linked: Effect.Effect<readonly number[]>
    /** `linked` now, then again each time a host links. */
    readonly linking: Stream.Stream<readonly number[]>
  }
>()("switch/Runtime") {}

/** An extension the runtime can run: configured with a command, or installed. */
interface Runnable {
  readonly spec: Spec
  readonly needs: readonly string[]
  /** It runs on every machine with what it needs, as `<name>-<machine>`, never placed. */
  readonly every: boolean
}

const fromConfig = ({ needs, every, ...spec }: App): Runnable => ({
  spec,
  needs: needs ?? [],
  every: every === true,
})

const fromInstalled = (i: Installed, o: ExtensionOptions = {}): Runnable => ({
  spec: {
    ...(o.readOnly === true && { readOnly: true }),
    ...(o.env && { env: { ...o.env } }),
    name: i.extension,
    package: {
      source: i.source,
      name: i.package,
      ...(i.manifest.main !== undefined && { main: i.manifest.main }),
      ...(i.path !== undefined && { from: i.from, path: i.path }),
    },
    ...(i.manifest.command && { command: i.manifest.command }),
    ...(i.manifest.shim && { shim: i.manifest.shim }),
  },
  needs: i.manifest.needs ?? [],
  every: i.manifest.every === true,
})

/** An extension that runs on every machine with what it needs is named for each: `macos-<machine>`. */
const instanceOf = (extension: string, machine: string) => `${extension}-${machine}`

const fits = (a: Runnable, provides: readonly string[]) => lacking(a.needs, provides).length === 0

const command = (type: string, payload: unknown, source: string) =>
  Effect.gen(function* commanding() {
    const brain = yield* Brain
    const receipt = yield* brain.dispatch({ id: crypto.randomUUID(), type, source, payload })
    return receipt.seq
  })

const logRejected = <A, R>(e: Effect.Effect<A, Rejected, R>) =>
  e.pipe(Effect.catchTag("Rejected", (r) => Effect.logWarning(r.reason)))

const toJson = (m: JSONRPCMessage): Json => ({ ...m })

/** Where the log left each extension on each machine: its last `extension.up` or `.down`. */
const lastRuns = (db: Database) =>
  db
    .query<{ type: string; extension: string; machine: string }, []>(
      `SELECT replace(type, 'spur.', 'extension.') AS type,
         coalesce(json_extract(payload, '$.extension'), json_extract(payload, '$.spur')) AS extension,
         json_extract(payload, '$.machine') AS machine, max(seq)
       FROM events WHERE type IN ('extension.up', 'extension.down', 'spur.up', 'spur.down')
       GROUP BY 2, 3`,
    )
    .all()

// ——— The reads (reads.ts), run in a reader thread ———

/** What the log last said of each extension's run on each machine. */
/** Each account as last logged. */
const accountsRead = defineRead("core/runtime/accounts", allAccounts)
const lastRunsRead = defineRead("core/runtime/last-runs", (db) => lastRuns(db))

/** Every installed extension that reads. */
const installedRead = defineRead("core/runtime/installed", (db) => installedExtensions(db))

/** Every placed extension. */
const placementsRead = defineRead("core/runtime/placements", (db) => extensionPlacements(db))

/** The extensions ever placed, by name. */
const knownExtensionsRead = defineRead("core/runtime/known-extensions", (db) => knownExtensions(db))

/** Every machine that reported. */
const machinesRead = defineRead("core/runtime/machines", (db) => knownMachines(db))

/** Every extension's token generation past the first, by name. */
const generationsRead = defineRead("core/runtime/generations", (db) => generations(db))

/** The scripts a machine runs, each with its token (signed by the key in `dir`). */
const scriptsForRead = defineRead("core/runtime/scripts-for", (db, machine: string, dir: string) =>
  scriptsFor(db, machine, dir),
)

/** The machines each host's guard keeps heavy work over ssh off (scripts.ts). */
const guardMachinesRead = defineRead("core/runtime/guard-machines", (db) => guardMachines(db))

/** The log's head. */
const headRead = defineRead(
  "core/runtime/head",
  (db) =>
    db.query<{ seq: number | null }, []>("SELECT max(seq) AS seq FROM events").get()?.seq ?? 0,
)

const decodeDeps = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ dependencies: Schema.Record(Schema.String, Schema.String) }),
  ),
)

/** What bun.lock pinned `name` to: `name@github:owner/repo#sha` or `name@1.2.3`. */
const pinnedIn = (lock: string, name: string) => {
  const at = lock.indexOf(`"${name}": ["`)
  const start = at + name.length + 6
  const pinned = lock.slice(start, lock.indexOf('"', start))
  return at === -1 || pinned === "" ? undefined : pinned
}

/**
 * Adds `from` (with `folder`, that folder of it packed) in a folder of its own under `dir`, removed
 * after: its package, manifest, version (with the commit, from git) and the source pinned to it.
 */
export const fetchExtension = (dir: string, from: string, folder?: string) =>
  Effect.scoped(
    Effect.gen(function* fetching() {
      const at = path.join(dir, "fetch", crypto.randomUUID())
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          mkdirSync(at, { recursive: true })
          writeFileSync(path.join(at, "package.json"), '{ "private": true }\n')
        }),
        () =>
          Effect.promise(async () => {
            await removingWithin(path.join(dir, "fetch"), at)
          }),
      )
      const packed =
        folder === undefined
          ? null
          : yield* packFolder(dir, from, folder).pipe(
              Effect.mapError((reason) => new Rejected({ reason })),
            )
      yield* addPackage(at, packed?.pack ?? from).pipe(
        Effect.mapError((reason) => new Rejected({ reason })),
      )
      const deps = Option.getOrUndefined(
        decodeDeps(readFileSync(path.join(at, "package.json"), "utf-8")),
      )
      const [name] = Object.keys(deps?.dependencies ?? {})
      if (name === undefined) {
        return yield* Effect.fail(new Rejected({ reason: `Nothing in ${from}` }))
      }
      const read = readManifest(path.join(at, "node_modules", name))
      if ("error" in read) {
        return yield* Effect.fail(new Rejected({ reason: `${from}: ${read.error}` }))
      }
      // Every extension promises how often it says how it is, and is held to it (senses.ts), as a
      // Switchboard appendage promised at install (keeper/report.rs:1-8, sb/main.rs:1197).
      if (read.manifest.heartbeat === undefined) {
        return yield* Effect.fail(
          new Rejected({
            reason: `${from}: no heartbeat in its manifest (how often, at most ms apart, its heartbeats come)`,
          }),
        )
      }
      const pinned =
        pinnedIn(readFileSync(path.join(at, "bun.lock"), "utf-8"), name) ?? packed?.pack ?? from
      const commit = pinned.includes("#") ? pinned.slice(pinned.lastIndexOf("#")) : ""
      const found: Installed = {
        extension: read.manifest.name,
        from,
        ...(folder !== undefined && { path: folder }),
        source: pinned,
        package: read.package,
        version: `${read.version}${packed ? `#${packed.commit.slice(0, 7)}` : commit}`,
        manifest: read.manifest,
      }
      return found
    }),
  )

const runtimeApp = defineApp<Runtime>({
  name: "extensions",
  version: "1",
  instructions:
    "Extensions: installing them from a git URL or package name, and which machine runs each.",
  tools: [
    tool(
      "list",
      {
        description:
          "Installed extensions (source, version, manifest), and each machine: what it provides, whether it's online, its extensions and which run.",
        readOnly: true,
      },
      () =>
        Effect.gen(function* viewing() {
          const r = yield* Runtime
          return yield* r.machines
        }),
    ),
    tool(
      "install",
      {
        description:
          "Install an extension from a git URL (github:owner/repo, https://…, #commit) or package name; an installed one moves to it. `path`: a folder of a monorepo `source`, installed alone. It runs on `machine`, else the first machine with what it needs. One from Switch's own repository moves to each release that changes its folder as it goes live; `pin`: true keeps it at this commit instead (a deliberate exception).",
        input: Schema.Struct({
          source: Schema.String,
          path: Schema.optionalKey(Schema.String),
          machine: Schema.optionalKey(Schema.String),
          pin: Schema.optionalKey(Schema.Boolean),
        }),
      },
      (input) =>
        Effect.gen(function* installing() {
          const r = yield* Runtime
          return yield* r.install(input.source, input.machine, input.path, input.pin)
        }),
    ),
    tool(
      "update",
      {
        description: "Update an extension to the latest of where it was installed from.",
        input: Schema.Struct({ extension: Schema.String }),
      },
      (input) =>
        Effect.gen(function* updating() {
          const r = yield* Runtime
          return yield* r.update(input.extension)
        }),
    ),
    tool(
      "remove",
      {
        description: "Uninstall an extension: stopped everywhere, its package removed.",
        input: Schema.Struct({ extension: Schema.String }),
      },
      (input) =>
        Effect.gen(function* removing() {
          const r = yield* Runtime
          return { seq: yield* r.remove(input.extension) }
        }),
    ),
    tool(
      "place",
      {
        description: "Run an extension on a machine instead of where it runs now.",
        input: Schema.Struct({ extension: Schema.String, machine: Schema.String }),
      },
      (input) =>
        Effect.gen(function* placing() {
          const r = yield* Runtime
          return { seq: yield* r.place(input.extension, input.machine) }
        }),
    ),
  ],
})

export const runtimeLayer = (options: {
  readonly apps: readonly App[]
  readonly extensionOptions: Readonly<Record<string, ExtensionOptions>>
  readonly dir: string
  /** The core's own machine: its turns run in this process, never over a link. */
  readonly machine: string
  /** Whether other machines' hosts take turns: the core listens beyond this machine. */
  readonly away: boolean
  /** The core sends nothing: every extension runs read-only, installed ones too. */
  readonly readOnly?: boolean
  /** Off: no extension runs at all. */
  readonly extensions: boolean
  /** The public address webhooks reach the core at; none without one. */
  readonly hooksUrl?: string | null
}) =>
  Layer.effect(
    Runtime,
    Effect.gen(function* making() {
      const brain = yield* Brain
      const gateway = yield* Gateway
      const turnHosts = yield* Hosts
      const sessions = yield* Sessions
      const stopping = yield* Stopping
      const hosts = new Map<string, Connected>()
      const links = yield* PubSub.unbounded<true>()
      const waiters = new Set<Waiter>()
      /** Each host whose link ended, by machine: its "host gone", unless it links again first. */
      const leaving = yield* FiberMap.make<string>()
      /** What the log last said of each extension's run on each machine, by `machine/extension`. */
      const said = new Map(
        (yield* brain.read(lastRunsRead)).map((r) => [`${r.machine}/${r.extension}`, r.type]),
      )
      const plugs = yield* FiberMap.make<string>()
      const plugged = new Map<string, string>()
      const lock = Semaphore.makeUnsafe(1)
      const configured = options.apps.map(fromConfig)

      /** Everything it can run: configured, then installed. */
      const catalog = options.extensions
        ? brain
            .read(installedRead)
            .pipe(
              Effect.map((installed) => [
                ...configured,
                ...installed.map((i) => fromInstalled(i, options.extensionOptions[i.extension])),
              ]),
            )
        : Effect.succeed([])

      const wake = () => {
        for (const w of waiters) {
          const host = hosts.get(w.machine)
          const run = host?.runs.get(w.extension)
          if (host !== undefined && run !== undefined) {
            waiters.delete(w)
            w.done({ host, run })
          }
        }
      }

      const runOf = (machine: string, extension: string) =>
        Effect.callback<{ readonly host: Connected; readonly run: number }>((resume) => {
          const w: Waiter = {
            machine,
            extension,
            done: (found) => {
              resume(Effect.succeed(found))
            },
          }
          waiters.add(w)
          wake()
          return Effect.sync(() => {
            waiters.delete(w)
          })
        })

      /** An extension on a machine, for the gateway: each session is one run, waited for. */
      const remote = (machine: string, extension: string, name = extension): Plug => ({
        name,
        machine,
        ...(name !== extension && { instance: { extension, machine } }),
        transport: Effect.gen(function* linking() {
          let { host, run } = yield* runOf(machine, extension)
          // The run it waited for may have stopped before this resumed: the session takes the one up now.
          while (host.runs.get(extension) !== run) {
            ;({ host, run } = yield* runOf(machine, extension))
          }
          let ended = false
          const transport: Transport = {
            start: async () => {
              await Promise.resolve()
            },
            send: async (message) => {
              host.link.send({ t: "rpc", extension, run, message: toJson(message) })
              await Promise.resolve()
            },
            close: async () => {
              session.end(true)
              await Promise.resolve()
            },
          }
          const session: Session = {
            run,
            transport,
            end: (tell) => {
              if (ended) {
                return
              }
              ended = true
              if (host.sessions.get(extension) === session) {
                host.sessions.delete(extension)
              }
              if (tell) {
                host.link.send({ t: "close", extension, run })
              }
              transport.onclose?.()
            },
          }
          host.sessions.get(extension)?.end(true)
          host.sessions.set(extension, session)
          return transport
        }),
      })

      const carries = new Map<string, Carry>()
      /** Carries `extension`'s folder from one host to the other: whether all of it got there. */
      const carry = (extension: string, from: Connected, to: Connected) =>
        Effect.gen(function* carrying() {
          const id = crypto.randomUUID()
          const ok = yield* Effect.callback<boolean>((resume) => {
            let quiet: ReturnType<typeof setTimeout> | undefined
            const heard = (more: number) => {
              clearTimeout(quiet)
              quiet = setTimeout(() => carries.get(id)?.done(false), CARRY_QUIET_MS + more)
            }
            heard(0)
            carries.set(id, {
              extension,
              from,
              to,
              heard,
              done: (v) => {
                clearTimeout(quiet)
                carries.delete(id)
                resume(Effect.succeed(v))
              },
            })
            from.link.send({ t: "pack", id, extension })
          })
          yield* ok
            ? Effect.logInfo(`${extension}: its folder moved from ${from.machine} to ${to.machine}`)
            : Effect.logWarning(`${extension}: its folder stayed on ${from.machine}`)
        })

      const reconcile = lock.withPermit(
        Effect.gen(function* reconciling() {
          const where = new Map(
            (yield* brain.read(placementsRead)).map((p) => [p.extension, p.machine]),
          )
          const all = yield* catalog
          const generation = yield* brain.read(generationsRead)
          const sendWants = (held: ReadonlySet<string>) => {
            for (const host of hosts.values()) {
              const extensions = all.filter((a) =>
                a.every
                  ? fits(a, host.provides)
                  : where.get(a.spec.name) === host.machine && !held.has(a.spec.name),
              )
              host.sent.clear()
              for (const a of extensions.filter((x) => !x.every)) {
                host.sent.add(a.spec.name)
              }
              // Each extension reaches the core with its own token, as the name it runs under.
              host.link.send({
                t: "want",
                extensions: extensions.map((a) => {
                  const name = a.every ? instanceOf(a.spec.name, host.machine) : a.spec.name
                  return {
                    ...a.spec,
                    ...(options.readOnly === true && { readOnly: true }),
                    env: {
                      ...a.spec.env,
                      SWITCH_TOKEN: extensionToken(options.dir, name, generation.get(name) ?? 0),
                      // Where a provider posts this extension's events: its `webhook` tool hears them.
                      ...(typeof options.hooksUrl === "string" && {
                        SWITCH_HOOK_URL: `${options.hooksUrl}/in/${name}/${hookToken(options.dir, name)}`,
                      }),
                    },
                  }
                }),
              })
            }
          }
          // One placed elsewhere than the online host running it moves with its folder: stopped
          // everywhere, carried over, then started there.
          const moves = all.flatMap((a) => {
            const to = hosts.get(where.get(a.spec.name) ?? "")
            const from = [...hosts.values()].find((h) => h !== to && h.sent.has(a.spec.name))
            return !a.every && to !== undefined && from !== undefined
              ? [{ extension: a.spec.name, from, to }]
              : []
          })
          if (moves.length > 0) {
            sendWants(new Set(moves.map((m) => m.extension)))
            for (const m of moves) {
              yield* carry(m.extension, m.from, m.to)
            }
          }
          sendWants(new Set())
          const names = new Set(
            all.flatMap((a) =>
              a.every
                ? [...hosts.values()]
                    .filter((h) => fits(a, h.provides))
                    .map((h) => instanceOf(a.spec.name, h.machine))
                : [a.spec.name],
            ),
          )
          for (const name of plugged.keys()) {
            if (!names.has(name)) {
              plugged.delete(name)
              yield* FiberMap.remove(plugs, name)
            }
          }
          for (const a of all.filter((x) => x.every)) {
            for (const host of hosts.values()) {
              const name = instanceOf(a.spec.name, host.machine)
              if (names.has(name) && !plugged.has(name)) {
                plugged.set(name, host.machine)
                yield* FiberMap.run(
                  plugs,
                  name,
                  gateway.keep(remote(host.machine, a.spec.name, name)),
                )
              }
            }
          }
          for (const a of all.filter((x) => !x.every)) {
            const { name } = a.spec
            const machine = where.get(name)
            const target = machine !== undefined && hosts.has(machine) ? machine : undefined
            if (plugged.get(name) === target) {
              continue
            }
            if (target === undefined) {
              plugged.delete(name)
              yield* FiberMap.remove(plugs, name)
            } else {
              plugged.set(name, target)
              yield* FiberMap.run(plugs, name, gateway.keep(remote(target, name)))
            }
          }
        }),
      )

      /** Each host's scripts, whenever one is set, retired or ends (not in a canary). */
      const sendScripts = (only?: Connected) =>
        Effect.gen(function* sending() {
          if (!options.extensions) {
            return
          }
          const guard = yield* brain.read(guardMachinesRead)
          for (const host of only === undefined ? hosts.values() : [only]) {
            const list = yield* brain.read(scriptsForRead, host.machine, options.dir)
            host.link.send({ t: "scripts", scripts: list, guard })
          }
        })

      // Tails asked of hosts, by request id.
      const tails = new Map<string, (text: string | null) => void>()
      // Vets asked of hosts, by request id.
      const vets = new Map<string, (found: Vetted) => void>()

      /** Extensions never placed go to the first machine with what they need. */
      const suggest = (machine: string, provides: readonly string[]) =>
        Effect.gen(function* suggesting() {
          const known = yield* brain.read(knownExtensionsRead)
          for (const a of yield* catalog) {
            const { needs } = a
            if (!a.every && !known.has(a.spec.name) && lacking(needs, provides).length === 0) {
              yield* command(
                PlaceExtension.type,
                { extension: a.spec.name, machine, needs, suggested: true },
                "runtime",
              ).pipe(Effect.provideService(Brain, brain), logRejected)
            }
          }
        })

      /** Each online machine in turn, for extensions never placed. */
      const suggestAll = Effect.gen(function* suggestingAll() {
        const found = yield* brain.read(machinesRead)
        for (const m of found) {
          if (hosts.has(m.machine)) {
            yield* suggest(m.machine, m.provides)
          }
        }
      })

      /** A piece of a folder on its way, passed on to where it goes; or word that it's there. */
      const carried = (host: Connected, m: Extract<ToCore, { t: "packed" | "unpacked" }>) => {
        const c = carries.get(m.id)
        if (m.t === "packed" && c?.from === host) {
          c.heard(m.done ? UNPACK_MS : 0)
          c.to.link.send({ ...m, t: "unpack", extension: c.extension })
        } else if (m.t === "unpacked" && c?.to === host) {
          c.done(m.ok)
        }
      }

      const route = (host: Connected, m: ToCore) => {
        if (m.t === "up") {
          host.runs.set(m.extension, m.run)
          wake()
        } else if (m.t === "down") {
          if (host.runs.get(m.extension) === m.run) {
            host.runs.delete(m.extension)
          }
          const session = host.sessions.get(m.extension)
          if (session?.run === m.run) {
            session.end(false)
          }
        } else if (m.t === "rpc") {
          const session = host.sessions.get(m.extension)
          if (session?.run !== m.run) {
            return
          }
          try {
            session.transport.onmessage?.(parseJSONRPCMessage(m.message))
          } catch {
            // Not JSON-RPC: an extension's word is never more than that.
          }
        } else if (m.t === "beat") {
          host.link.send({ t: "beat" })
        } else if (m.t === "vetted") {
          vets.get(m.id)?.({ problems: m.problems, kills: m.kills ?? null })
          vets.delete(m.id)
        } else if (m.t === "tailed") {
          tails.get(m.id)?.(m.text)
          tails.delete(m.id)
        } else if (m.t === "packed" || m.t === "unpacked") {
          carried(host, m)
        }
      }

      const closeAll = (host: Connected) => {
        for (const session of host.sessions.values()) {
          session.end(false)
        }
      }

      // A run's up or down, when it changes what the log says of that extension there: a run that
      // comes up where the last word was up (the core restarted, its host linked again or restarted)
      // and a host's down after a down are said already.
      const ran = (
        linked: string,
        machine: string,
        extension: string,
        n: number,
        t: "up" | "down",
        reason: string | undefined,
      ) => {
        const type = t === "up" ? ExtensionUp.type : ExtensionDown.type
        const key = `${machine}/${extension}`
        if (said.get(key) === type) {
          return Effect.void
        }
        said.set(key, type)
        return Effect.ignore(
          brain.ingest([
            {
              id: EventId.make(`extension-${t}:${machine}:${extension}:${n}:${linked}`),
              type,
              source: "runtime",
              payload: { extension, machine, run: n, ...(reason !== undefined && { reason }) },
            },
          ]),
        )
      }

      /** A host that didn't link again in time: the runs it had when its link ended went with it. */
      const gone = (was: Connected, runs: readonly (readonly [string, number])[], linked: string) =>
        Effect.suspend(() => {
          if (hosts.get(was.machine) !== was) {
            return Effect.void
          }
          hosts.delete(was.machine)
          return Effect.andThen(
            Effect.all(
              runs.map(([extension, n]) =>
                ran(linked, was.machine, extension, n, "down", "host gone"),
              ),
            ),
            Effect.andThen(Effect.logInfo(`${was.machine}: host gone`), reconcile),
          )
        })

      const serve = (link: Link) =>
        Effect.gen(function* serving() {
          const linked = crypto.randomUUID()
          let host: Connected | null = null
          let away: Remote | null = null
          const control = yield* Queue.unbounded<
            ToCore | { t: "delay"; delay: SpawnDelay },
            Cause.Done
          >()
          let lastDelay = 0
          let heard = Date.now()
          // A host that beats can go silent; the core's own, linked by queues, never does.
          let beats = false
          // Another machine's logins take turns there, placed by where they fit.
          const turnsThere = (m: Extract<ToCore, { t: "hello" }>) =>
            Effect.gen(function* attaching() {
              if (!options.away || m.turns === undefined || m.machine === options.machine) {
                return
              }
              away?.close()
              const r = remoteMachine(link, {
                id: m.machine,
                home: m.turns.home,
                delayed: (delay) => {
                  // One sample per minute per link, off the process traffic path.
                  if (delay.sent - lastDelay >= 60_000) {
                    lastDelay = delay.sent
                    Queue.offerUnsafe(control, { t: "delay", delay })
                  }
                },
                ...(m.turns.resolveOnSpawn === true && { resolveOnSpawn: true }),
                ...(m.turns.dir !== undefined && { dir: m.turns.dir }),
                provides: m.provides,
                env: m.turns.env,
                ...(m.turns.guard && { guard: m.turns.guard }),
                ...(m.turns.hooks !== undefined && { hooks: m.turns.hooks }),
              })
              away = r
              const logins = m.turns.logins.map((l) => ({ ...l, id: `${m.machine}:${l.id}` }))
              yield* turnHosts.attach(r.machine, hostsOf(logins, r.machine))
              // A login the machine no longer offers (taken out of its config) is retired: no
              // account of it is left behind, signed out under its id.
              const offered = new Set(logins.map((l) => l.id))
              const retired = (yield* brain.read(accountsRead)).filter(
                (a) => a.host.startsWith(`${m.machine}:`) && !offered.has(a.host),
              )
              if (retired.length > 0) {
                yield* Effect.ignore(
                  brain.ingest(
                    retired.map((a) => ({
                      id: EventId.make(`account-retired:${a.host}:${linked}`),
                      type: AccountRemoved.type,
                      source: "runtime",
                      payload: { host: a.host },
                    })),
                  ),
                )
              }
            })
          const hello = (m: Extract<ToCore, { t: "hello" }>) =>
            Effect.gen(function* greeting() {
              yield* FiberMap.remove(leaving, m.machine)
              yield* turnsThere(m)
              const fresh: Connected = {
                machine: m.machine,
                provides: m.provides,
                link,
                runs: new Map(),
                sessions: new Map(),
                sent: new Set(),
                at: Date.now(),
              }
              const was = hosts.get(m.machine)
              if (was !== undefined) {
                closeAll(was)
              }
              hosts.set(m.machine, fresh)
              host = fresh
              yield* PubSub.publish(links, true)
              yield* Effect.logInfo(`${m.machine}: host linked`)
              if (m.target !== undefined) {
                noteTarget(options.dir, m.target)
              }
              yield* command(
                ReportMachine.type,
                { machine: m.machine, os: m.os, provides: m.provides },
                m.machine,
              ).pipe(Effect.provideService(Brain, brain), logRejected)
              yield* suggest(m.machine, m.provides)
              yield* reconcile
              yield* sendScripts(fresh)
            })
          // What the host says, in order, but a turn's traffic (a process's output, its exit, a
          // file's answer) on its own: a hello's work (the brain's reads and writes, reconcile's
          // lock) held each turn starting there behind it, 7 s for a folder's realpath after a
          // core's restart.
          const handled = Stream.fromQueue(control).pipe(
            Stream.runForEach((m) => {
              if (m.t === "delay") {
                return Effect.ignore(
                  brain.ingest([
                    {
                      id: EventId.make(`spawn-delayed:${m.delay.request}`),
                      type: SpawnDelayed.type,
                      source: "core",
                      payload: m.delay,
                    },
                  ]),
                )
              }
              if (m.t === "hello") {
                return hello(m)
              }
              const at: Connected | null = host
              if (at !== null && m.t === "script") {
                return reported(at.machine, m).pipe(Effect.provideService(Brain, brain))
              }
              if (at !== null && m.t === "errors") {
                return Effect.ignore(
                  brain.ingest(
                    reportEvents(
                      m.reports.map((r) => ({ ...r, machine: r.machine || at.machine })),
                      `host:${at.machine}`,
                    ),
                  ),
                )
              }
              if (at !== null && m.t === "loops") {
                return Effect.ignore(brain.ingest(loopsEvents(at.machine, m.commands)), {
                  log: "Warn",
                  message: "A host's loops couldn't be recorded",
                })
              }
              if (at !== null && m.t === "worked") {
                return Effect.ignore(brain.ingest(workedEvents(at.machine, m.works)), {
                  log: "Warn",
                  message: "A host's working commands couldn't be recorded",
                })
              }
              if (at !== null && m.t === "runaway") {
                return stoppedRunaway(at.machine, m).pipe(
                  Effect.provideService(Brain, brain),
                  Effect.provideService(Sessions, sessions),
                  Effect.ignore({ log: "Warn", message: "A stopped runaway couldn't be raised" }),
                )
              }
              return Effect.andThen(
                Effect.sync(() => {
                  if (at !== null) {
                    route(at, m)
                  }
                }),
                at !== null && (m.t === "up" || m.t === "down")
                  ? ran(
                      linked,
                      at.machine,
                      m.extension,
                      m.run,
                      m.t,
                      m.t === "down" ? m.reason : undefined,
                    )
                  : Effect.void,
              )
            }),
          )
          const hearing = link.receive.pipe(
            Stream.runForEach((m) =>
              Effect.sync(() => {
                heard = Date.now()
                if (m.t === "beat") {
                  beats = true
                }
                if (away?.route(m) !== true) {
                  Queue.offerUnsafe(control, m)
                }
              }),
            ),
            // What came before the link dropped is handled before it's taken as gone.
            Effect.ensuring(Queue.end(control)),
          )
          yield* Effect.all([hearing, handled], { concurrency: 2, discard: true }).pipe(
            Effect.ensuring(
              Effect.suspend(() => {
                const r: Remote | null = away
                if (r === null) {
                  return Effect.void
                }
                r.close()
                // A core stopping dropped the link itself. Taking the machine as gone would begin
                // work for it (its turns started elsewhere, the logins read and refreshed again).
                return stopping.isOpen() ? Effect.void : turnHosts.detach(r.machine)
              }),
            ),
            // Its sessions end now and their extensions wait for it, still placed; it's gone once it's
            // been silent SILENT_MS without linking again. A core stopping takes these waits with it,
            // so its restart records nothing.
            Effect.ensuring(
              Effect.suspend(() => {
                const was: Connected | null = host
                if (was === null || hosts.get(was.machine) !== was) {
                  return Effect.void
                }
                closeAll(was)
                for (const c of carries.values()) {
                  if (c.from === was || c.to === was) {
                    c.done(false)
                  }
                }
                const runs = [...was.runs]
                was.runs.clear()
                const wait = beats ? Math.max(0, heard + SILENT_MS - Date.now()) : SILENT_MS
                return Effect.asVoid(
                  FiberMap.run(
                    leaving,
                    was.machine,
                    Effect.andThen(Effect.sleep(wait), gone(was, runs, linked)),
                  ),
                )
              }),
            ),
          )
        })

      const head = yield* brain.read(headRead)
      yield* Effect.forkScoped(
        brain.changes(head).pipe(
          Stream.filter((e) =>
            new Set<string>([
              ExtensionPlaced.type,
              ExtensionInstalled.type,
              ExtensionUpdated.type,
              ExtensionRemoved.type,
              // An extension's new token goes to its host, which restarts it; others change nothing.
              CredentialIssued.type,
            ]).has(e.type),
          ),
          Stream.runForEach((e) =>
            e.type === ExtensionInstalled.type ? Effect.andThen(suggestAll, reconcile) : reconcile,
          ),
        ),
      )
      yield* Effect.forkScoped(
        brain.changes(head).pipe(
          Stream.filter((e) =>
            new Set<string>([ScriptSet.type, ScriptRetired.type, ScriptEnded.type]).has(e.type),
          ),
          Stream.runForEach(() => sendScripts()),
        ),
      )

      const dispatch = (type: string, payload: unknown) =>
        command(type, payload, "agent").pipe(Effect.provideService(Brain, brain))

      const place = (extension: string, machine: string) =>
        Effect.gen(function* placing() {
          const a = (yield* catalog).find((x) => x.spec.name === extension)
          if (!a) {
            return yield* Effect.fail(new Rejected({ reason: `No extension ${extension}` }))
          }
          if (a.every) {
            return yield* Effect.fail(
              new Rejected({ reason: `${extension} runs on every machine it can` }),
            )
          }
          return yield* dispatch(PlaceExtension.type, { extension, machine, needs: a.needs })
        })

      // Extensions that dial in: each name is kept on the gateway, its next session the next to
      // dial.
      const dialing = new Map<string, Queue.Queue<Transport>>()
      const dialed = (name: string, transport: Transport) =>
        Effect.gen(function* dialingIn() {
          let q = dialing.get(name)
          if (q === undefined) {
            const made = yield* Queue.unbounded<Transport>()
            q = made
            dialing.set(name, made)
            yield* FiberMap.run(
              plugs,
              `dialed:${name}`,
              gateway.keep({ name, transport: Queue.take(made) }),
            )
          }
          yield* Queue.offer(q, transport)
        })

      const shape: typeof Runtime.Service = {
        tell: (m) =>
          Effect.sync(() => {
            for (const host of hosts.values()) {
              host.link.send(m)
            }
            return hosts.size
          }),
        linked: Effect.sync(() => [...hosts.values()].map((h) => h.at)),
        // Subscribed before it reads, so no link falls between.
        linking: Stream.unwrap(
          Effect.map(PubSub.subscribe(links), (subscription) =>
            Stream.concat(Stream.succeed(true), Stream.fromSubscription(subscription)).pipe(
              Stream.map(() => [...hosts.values()].map((h) => h.at)),
            ),
          ),
        ),
        serve,
        dialed,
        tail: (machine, script, lines) =>
          Effect.callback<string | null>((resume) => {
            const host = hosts.get(machine)
            if (host === undefined) {
              resume(Effect.succeed(null))
              return Effect.void
            }
            const id = crypto.randomUUID()
            tails.set(id, (text) => {
              resume(Effect.succeed(text))
            })
            host.link.send({ t: "tail", id, script, lines })
            return Effect.sync(() => {
              tails.delete(id)
            })
          }).pipe(
            Effect.timeoutOption(TAIL_MS),
            Effect.map((found) => Option.getOrNull(found)),
          ),
        vet: (machine, run) =>
          Effect.callback<Vetted | null>((resume) => {
            const host = hosts.get(machine)
            if (host === undefined) {
              resume(Effect.succeed(null))
              return Effect.void
            }
            const id = crypto.randomUUID()
            vets.set(id, (found) => {
              resume(Effect.succeed(found))
            })
            host.link.send({ t: "vet", id, run })
            return Effect.sync(() => {
              vets.delete(id)
            })
          }).pipe(
            Effect.timeoutOption(VET_MS),
            Effect.map((found) => Option.getOrNull(found)),
          ),
        machines: Effect.gen(function* viewing() {
          const placed = yield* brain.read(placementsRead)
          const found = yield* brain.read(machinesRead)
          const installed = yield* brain.read(installedRead)
          const all = yield* catalog
          return {
            machines: found.map((m) => ({
              ...m,
              online: hosts.has(m.machine),
              // One on every machine runs where it fits, whatever placement an install once gave it.
              extensions: [
                ...placed
                  .filter(
                    (p) =>
                      p.machine === m.machine &&
                      !all.some((a) => a.every && a.spec.name === p.extension),
                  )
                  .map((p) => p.extension),
                ...all.filter((a) => a.every && fits(a, m.provides)).map((a) => a.spec.name),
              ].map((name) => ({
                name,
                running: hosts.get(m.machine)?.runs.has(name) === true,
              })),
            })),
            installed,
            unplaced: all
              .filter((a) => !a.every && !placed.some((p) => p.extension === a.spec.name))
              .map((a) => ({ name: a.spec.name, needs: a.needs })),
          }
        }),
        install: (from, machine, folder, pin) =>
          Effect.gen(function* installing() {
            const fetched = yield* fetchExtension(options.dir, from, folder)
            const found: Installed = pin === true ? { ...fetched, pinned: true } : fetched
            if (machine !== undefined && found.manifest.every === true) {
              return yield* Effect.fail(
                new Rejected({ reason: `${found.extension} runs on every machine it can` }),
              )
            }
            if (machine !== undefined) {
              const there = (yield* brain.read(machinesRead)).find((m) => m.machine === machine)
              const missing = lacking(found.manifest.needs ?? [], there?.provides ?? [])
              if (!there || missing.length > 0) {
                return yield* Effect.fail(
                  new Rejected({
                    reason: there
                      ? `${machine} lacks ${missing.join(", ")}`
                      : `No machine ${machine}`,
                  }),
                )
              }
              yield* dispatch(PlaceExtension.type, {
                extension: found.extension,
                machine,
                needs: found.manifest.needs ?? [],
              })
            }
            // An installed extension from a new source (another commit): it moves there.
            const was = (yield* brain.read(installedRead)).some(
              (i) => i.extension === found.extension,
            )
            yield* dispatch(was ? UpdateExtension.type : InstallExtension.type, found)
            return found
          }),
        update: (extension) =>
          Effect.gen(function* updating() {
            const was = (yield* brain.read(installedRead)).find((i) => i.extension === extension)
            if (!was) {
              return yield* Effect.fail(new Rejected({ reason: `No extension ${extension}` }))
            }
            const fetched = yield* fetchExtension(options.dir, was.from, was.path)
            const found: Installed = was.pinned === true ? { ...fetched, pinned: true } : fetched
            if (found.extension !== extension) {
              return yield* Effect.fail(
                new Rejected({ reason: `${was.from} is ${found.extension} now, not ${extension}` }),
              )
            }
            yield* dispatch(UpdateExtension.type, found)
            return found
          }),
        place,
        remove: (extension) => dispatch(RemoveExtension.type, { extension }),
      }
      // As a release goes live, each extension from its repository whose folder it changes moves
      // to it, so "landed and live" means the extension runs it too; one pinned stays.
      if (RELEASE !== null && options.extensions && options.readOnly !== true) {
        const release = RELEASE
        yield* Effect.forkScoped(
          Effect.gen(function* following() {
            for (const i of yield* brain.read(installedRead)) {
              if (i.pinned === true || i.path === undefined) {
                continue
              }
              const folder = i.path
              yield* Effect.gen(function* moving() {
                const to = yield* followTo(options.dir, i.from, folder, release)
                if (to === null) {
                  return
                }
                const from = `${i.from.split("#")[0] ?? ""}#${to}`
                const found = yield* fetchExtension(options.dir, from, folder).pipe(
                  Effect.mapError((r) => r.reason),
                )
                if (found.extension === i.extension) {
                  yield* dispatch(UpdateExtension.type, found).pipe(
                    Effect.mapError((r) => r.reason),
                  )
                  yield* Effect.logInfo(`${i.extension}: follows the release to ${to.slice(0, 7)}`)
                } else {
                  yield* Effect.fail(`${from} is ${found.extension} now`)
                }
              }).pipe(
                Effect.catch((error) =>
                  Effect.logError(
                    `${i.extension} didn't follow release ${release.slice(0, 7)}: ${error}`,
                  ),
                ),
              )
            }
          }),
        )
      }
      const app = yield* inProcess(runtimeApp).pipe(Effect.provideService(Runtime, shape))
      yield* Effect.forkScoped(gateway.keep(app))
      return shape
    }),
  )

/** How long a host has to answer for a script's log. */
const TAIL_MS = 10_000
/** How long a host has to vet a script: each shell's check is cut off at 5 s (script-vet.ts). */
const VET_MS = 30_000

const text = new TextDecoder()

/** The frames a host's link reads off one socket, decoded, `started` marked with when they came. */
const decodedFrames = (frames: readonly (string | Uint8Array)[]) => {
  const arrival = linkTime()
  return frames.flatMap((f) => {
    const decoded = decodeToCore(typeof f === "string" ? f : text.decode(f))
    if (Option.isSome(decoded) && decoded.value.t === "started") {
      pulledAt.set(decoded.value, arrival)
    }
    return Option.toArray(decoded)
  })
}

/**
 * Each linked host's bulk socket, by the id its link offered with its release: where its frames go
 * (into that link's), and its link's end, which ends it too.
 */
const bulkSockets = new Map<
  string,
  { readonly put: (ms: readonly ToCore[]) => void; readonly ended: Effect.Effect<boolean> }
>()

/**
 * What a host's link says, in one order: its own socket's frames as they come, and its bulk
 * socket's (`put`) only after its hello. An extension's `up` is about the machine the hello names,
 * and one heard before it was dropped. Dec 16: a host's runs it took up from the host before it
 * (kept-runs.ts) say `up` on the bulk socket the moment it links, beside its hello; the bulk was let
 * through once the hello was read but before it was passed on, so those `up`s went ahead of it and
 * were lost, and the core never opened a session to any of them (16 extensions on one Mac, two on
 * another, silent until each was restarted).
 */
export const hostInbound = <E>(pull: Effect.Effect<readonly ToCore[], E>) =>
  Effect.gen(function* hearing() {
    const inbox = yield* Queue.unbounded<ToCore, Cause.Done>()
    let greeted = false
    const early: ToCore[] = []
    // The link's own socket going ends it, once what came before is passed on.
    yield* Effect.forkScoped(
      Effect.forever(
        pull.pipe(
          Effect.tap((ms) =>
            Effect.sync(() => {
              for (const m of ms) {
                Queue.offerUnsafe(inbox, m)
                if (!greeted && m.t === "hello") {
                  greeted = true
                  Queue.offerAllUnsafe(inbox, early.splice(0))
                }
              }
            }),
          ),
        ),
      ).pipe(Effect.ignore, Effect.ensuring(Queue.end(inbox))),
    )
    return {
      /** The bulk socket's frames: passed on in their order, held until the hello's gone ahead. */
      put: (ms: readonly ToCore[]) => {
        if (greeted) {
          Queue.offerAllUnsafe(inbox, ms)
        } else {
          early.push(...ms)
        }
      },
      receive: Stream.fromQueue(inbox),
    }
  })

const ago = (at: number) => `${Math.round((Date.now() - at) / 1000)} s ago`

/** A machine's extension host links in. One silent for `silentMs` is dropped. */
const linkedFor = (silentMs: number) => (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* linking() {
    const runtime = yield* Runtime
    const c = yield* CoreConfig
    const socket: Socket.Socket = yield* request.upgrade
    yield* Effect.scoped(
      Effect.gen(function* streaming() {
        const writer = yield* socket.writer
        const reader = yield* socket.reader
        const out = yield* Queue.unbounded<string | { frame: string; trace: SpawnWrite }>()
        yield* Effect.forkScoped(
          Effect.forever(
            Effect.flatMap(Queue.take(out), (next) => {
              if (typeof next === "string") {
                return writer.write(next)
              }
              const { frame, trace } = next
              trace.writing = linkTime()
              return Effect.tap(writer.write(frame), () =>
                Effect.sync(() => {
                  trace.written = linkTime()
                }),
              )
            }),
          ),
        )
        let machine = "A host"
        let heard = Date.now()
        // Its bulk (the extensions' traffic) comes by a socket of its own once the host opens it.
        const bulkId = crypto.randomUUID()
        let bulkHeard = 0
        const inbound = yield* hostInbound(
          reader.pull.pipe(
            Effect.map((frames) => {
              heard = Date.now()
              const ms = decodedFrames(frames)
              machine = ms.find((m) => m.t === "hello")?.machine ?? machine
              return ms
            }),
          ),
        )
        const over = yield* Deferred.make<boolean>()
        bulkSockets.set(bulkId, {
          // Never as the link's own `heard`. Dec 30: a Mac's link stopped sending while its bulk
          // still came, so for 16 minutes the core took it as linked and placed turns there, each
          // waiting on answers that were stuck in it.
          put: (ms) => {
            bulkHeard = Date.now()
            inbound.put(ms)
          },
          ended: Deferred.await(over),
        })
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => bulkSockets.delete(bulkId)).pipe(
            Effect.andThen(Deferred.succeed(over, true)),
            Effect.asVoid,
          ),
        )
        const link: Link = {
          send: (m, trace) => {
            const frame = JSON.stringify(m)
            if (trace === undefined) {
              Queue.offerUnsafe(out, frame)
            } else {
              trace.queued = linkTime()
              Queue.offerUnsafe(out, { frame, trace })
            }
          },
          heard: () => heard,
          receive: inbound.receive,
        }
        const silent = Effect.andThen(
          silence(() => heard, silentMs),
          Effect.suspend(() => {
            const bulk = bulkHeard === 0 ? "" : `, its bulk ${ago(bulkHeard)}`
            return Effect.logInfo(`${machine}: link dropped, last heard ${ago(heard)}${bulk}`)
          }),
        )
        // Its release before anything else: a host on another takes it before its hello.
        link.send({ ...releaseOf(c.dir), bulk: bulkId })
        yield* Effect.raceFirst(runtime.serve(link), silent)
      }),
    ).pipe(Effect.ignore)
    return HttpServerResponse.empty()
  })

/** GET /hosts, dropping a host silent for SILENT_MS (shorter in tests). */
export const linkRoute = (silentMs = SILENT_MS) =>
  HttpRouter.add("GET", "/hosts", linkedFor(silentMs))
export const hostsRoute = linkRoute()

/**
 * GET /hosts/bulk?link=<id>: a linked host's bulk socket (the extensions' traffic), apart from its
 * link's, so what a turn asks there never waits behind a camera's frames in one socket's buffers
 * (Dec 16: the mini's asks up to 9 s). A beat says it's taken; it lasts as long as its link.
 */
export const bulkRoute = HttpRouter.add("GET", "/hosts/bulk", (request) =>
  Effect.gen(function* bulking() {
    const id = new URL(request.url, "http://core").searchParams.get("link") ?? ""
    const into = bulkSockets.get(id)
    if (into === undefined) {
      return HttpServerResponse.text("No such link", { status: 404 })
    }
    const socket: Socket.Socket = yield* request.upgrade
    yield* Effect.scoped(
      Effect.gen(function* streaming() {
        const writer = yield* socket.writer
        const reader = yield* socket.reader
        yield* writer.write(JSON.stringify({ t: "beat" }))
        const reading = Effect.forever(
          reader.pull.pipe(
            Effect.tap((frames) =>
              Effect.sync(() => {
                into.put(decodedFrames(frames))
              }),
            ),
          ),
        )
        yield* Effect.raceFirst(reading, into.ended)
      }),
    ).pipe(Effect.ignore)
    return HttpServerResponse.empty()
  }),
)

/**
 * POST /hosts/next?release=<sha>[&now=1]: the deploy (scripts/ship.sh) on this machine says which
 * release comes next, once its canary passes, and again as it puts it in; each host fetches it ahead,
 * then swaps it in (release.ts).
 */
export const nextRoute = HttpRouter.add("POST", "/hosts/next", (request) =>
  Effect.gen(function* telling() {
    const runtime = yield* Runtime
    const c = yield* CoreConfig
    const params = new URL(request.url, "http://core").searchParams
    const release = params.get("release") ?? ""
    if (!RELEASE_NAME.test(release)) {
      return HttpServerResponse.text("Bad release", { status: 400 })
    }
    const now = params.get("now") === "1"
    const told = yield* runtime.tell({ t: "next", release, builds: buildsOf(c.dir, release), now })
    return HttpServerResponse.text(String(told))
  }),
)

/** How long a landing waits for the hosts the core before it had to link again. */
const RELINK_MS = 180_000

/**
 * POST /deployed?hosts=<n>: the deploy (scripts/ship.sh) on this machine says how its landing went,
 * in seconds and epoch ms (deploy.landed), once the core it put in serves. It's recorded once the
 * `n` hosts the core before it had are linked again, or RELINK_MS on without them: the base record
 * of a deploy's downtime that measures.ts reads.
 */
export const deployedRoute = HttpRouter.add("POST", "/deployed", (request) =>
  Effect.gen(function* landing() {
    const runtime = yield* Runtime
    const brain = yield* Brain
    const hosts = Number(new URL(request.url, "http://core").searchParams.get("hosts") ?? "0")
    const body = yield* Effect.orElseSucceed(request.json, () => null)
    const landed = decodeLanded(body)
    if (Option.isNone(landed)) {
      return HttpServerResponse.text("Bad landing", { status: 400 })
    }
    yield* runtime.linking.pipe(
      Stream.filter((linked) => linked.length >= hosts),
      Stream.runHead,
      Effect.timeoutOption(RELINK_MS),
    )
    const at = yield* runtime.linked
    // Every host this core has linked since it started.
    const relinkedAt = at.length >= hosts && at.length > 0 ? Math.max(...at) : null
    yield* Effect.orDie(
      brain.ingest([
        {
          id: EventId.make(
            `deploy-landed:${landed.value.release}:${String(landed.value.stoppedAt)}`,
          ),
          type: DeployLanded.type,
          source: "core",
          payload: { ...landed.value, hosts, linked: at.length, relinkedAt },
        },
      ]),
    )
    return HttpServerResponse.text(relinkedAt === null ? "unlinked" : "landed")
  }),
)

/**
 * POST /app-published: the deploy (scripts/ship.sh) on this machine says the desktop app went out
 * to its update feed (deploy.app_published), so a wait on an app update expects on it instead of
 * watching the feed.
 */
export const appPublishedRoute = HttpRouter.add("POST", "/app-published", (request) =>
  Effect.gen(function* published() {
    const brain = yield* Brain
    const body = yield* Effect.orElseSucceed(request.json, () => null)
    const app = decodeAppPublished(body)
    if (Option.isNone(app)) {
      return HttpServerResponse.text("Bad app", { status: 400 })
    }
    yield* Effect.orDie(
      brain.ingest([
        {
          id: EventId.make(`deploy-app-published:${app.value.release}:${app.value.version}`),
          type: DeployAppPublished.type,
          source: "core",
          payload: app.value,
        },
      ]),
    )
    return HttpServerResponse.text("recorded")
  }),
)

const NAME = /^[a-z][a-z0-9-]{0,40}$/u

/** GET /extensions?name=desktop: an extension that dials in, one JSON-RPC message a frame. */
export const extensionsRoute = HttpRouter.add("GET", "/extensions", (request) =>
  Effect.gen(function* linking() {
    const runtime = yield* Runtime
    const name = new URL(request.url, "http://core").searchParams.get("name") ?? ""
    if (!NAME.test(name)) {
      return HttpServerResponse.text("Bad name", { status: 400 })
    }
    const socket: Socket.Socket = yield* request.upgrade
    yield* Effect.scoped(
      Effect.gen(function* streaming() {
        const writer = yield* socket.writer
        const reader = yield* socket.reader
        const out = yield* Queue.unbounded<string>()
        yield* Effect.forkScoped(Effect.forever(Effect.flatMap(Queue.take(out), writer.write)))
        let open = true
        const transport: Transport = {
          start: async () => {
            await Promise.resolve()
          },
          send: async (message) => {
            if (open) {
              Queue.offerUnsafe(out, JSON.stringify(message))
            }
            await Promise.resolve()
          },
          close: async () => {
            open = false
            transport.onclose?.()
            await Promise.resolve()
          },
        }
        yield* runtime.dialed(name, transport)
        yield* Effect.forever(
          reader.pull.pipe(
            Effect.flatMap((frames) =>
              Effect.sync(() => {
                for (const f of frames) {
                  try {
                    transport.onmessage?.(
                      parseJSONRPCMessage(JSON.parse(typeof f === "string" ? f : text.decode(f))),
                    )
                  } catch {
                    // Not JSON-RPC.
                  }
                }
              }),
            ),
          ),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (open) {
                open = false
                transport.onclose?.()
              }
            }),
          ),
        )
      }),
    ).pipe(Effect.ignore)
    return HttpServerResponse.empty()
  }),
)
