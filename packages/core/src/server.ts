// The daemon as layers, composed and launched the way T3 Code's apps/server does: config, the
// services, routes on one HttpRouter served by the platform's HTTP server, and workers as scoped
// layers. One port carries client sync, commands, the apps' tools and delegation.
import type { Database } from "bun:sqlite"
import path from "node:path"
import { BunHttpServer } from "@effect/platform-bun"
import type { Machine, Memory, Share, Thread, Triage } from "@switch/agent"
import { turnHostsUnreachable } from "./trouble.ts"
import {
  cliDirectory,
  agentConfig,
  clocksConfig,
  getThread,
  Hosts,
  hostsOf,
  localMachine,
  Reports,
  Sessions,
  yielding,
} from "@switch/agent"
import {
  agentRoute,
  ContactOwners,
  brainApp,
  extensionFailingConfig,
  listingConfig,
  Gateway,
  inboxApp,
  inProcess,
  makeIphone,
  Pages,
  pagesConfig,
  pagesRoute,
  jotConfig,
  plotIn,
  Preview,
  widgetOf,
  widgetRoute,
} from "@switch/gateway"
import { PERSONAL } from "switch-ext-kit"
import {
  Abilities,
  DraftCopies,
  ItemWidgets,
  autonomyApp,
  autonomyConfig,
  autonomyMemory,
  autonomyReports,
  autonomyTriage,
  autonomyWorkers,
  Images,
  dialOf,
  hooks,
  hookSettings,
  placeOf,
  registerTriage,
  rulesAboutLayer,
  ownerOf,
  spaceOfWork,
  TRIAGE,
} from "@switch/autonomy"
import {
  BLOB_MAX,
  Blobs,
  Brain,
  connectionsConfig,
  coversConfig,
  defineRead,
  foldersOf,
  membershipConfig,
  messagesConfig,
  placementConfig,
  userConfig,
  spacesConfig,
  syncLayer,
  tagger,
  widgetsConfig,
  layoutsConfig,
  prefsConfig,
  reactorsConfig,
  bypassConfig,
  redactElsewhere,
} from "@switch/brain"
import type { CommandDef, EventDef, Projection, SpaceId, StoredEvent, Upcast } from "@switch/brain"
import { Models, SUBSCRIPTIONS } from "@switch/models"
import type { Subscription } from "@switch/models"
import { Effect, Layer } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"

import { authLayer, authRoutes, generationRead, layerMove } from "./auth.ts"
import { Accounts, CoreMachine } from "./account-service.ts"
import { accountsRoute } from "./account-routes.ts"
import { accountsApp } from "./accounts.ts"
import {
  appAsks,
  asksConfig,
  asksWorker,
  draftsRoute,
  outboundGuard,
  outboundSent,
  sealedRoute,
} from "./asks.ts"
import { attached } from "./attached.ts"
import { blobsRoute } from "./blobs.ts"
import { draftConfig, draftRoute } from "./draft.ts"
import { checkpointer } from "./checkpointer.ts"
import { queryRoute } from "./query.ts"
import { routeRoute } from "./route.ts"
import { chatLayer, triageLayer } from "./chat.ts"
import { alarmsWorker } from "./alarms.ts"
import { clocksWorker } from "./clocks.ts"
import { limitTold, limitsWorker } from "./limits.ts"
import { claudeCodeLayer, LateSessions } from "./claude-code.ts"
import { makeAgent } from "./side.ts"
import { paceConfig, pacing } from "./pace.ts"
import {
  Connections,
  connectionsApp,
  migrations,
  extensionConnections,
  tokenRoute,
} from "./connections.ts"
import { CoreConfig, osName } from "./config.ts"
import { credentialsConfig, extensionToken } from "./credentials.ts"
import { IDENTITY, line, makeContext, spaceOf, threadOf } from "./context.ts"
import { findConfig, historyApp } from "./find.ts"
import { guardHook, guardOf, permitHook } from "./guard.ts"
import { keptOf, servicesOf } from "./service.ts"
import { makeHost } from "./host.ts"
import { notifier, notifyConfig } from "./notify.ts"
import { reportsConfig } from "./reports.ts"
import { errorsConfig, errorsReporter, errorsRoute } from "./errors.ts"
import { errorsWatch } from "./errors-watch.ts"
import { self } from "./self.ts"
import { scriptsApp } from "./scripts-app.ts"
import { usageApp } from "./usage.ts"
import { ownersRoute } from "./owners.ts"
import { eventsRoute, scriptsConfig, scriptsRetire, scriptsRoute } from "./scripts.ts"
import { gatewaySpendConfig, gatewaySpendWatch } from "./gateway-spend.ts"
import { loopsConfig } from "./loops.ts"
import { itemChecks } from "./item-checks.ts"
import { syncView } from "./light.ts"
import { takeInLayer } from "./take-in.ts"
import { enrich } from "./outbound.ts"
import { inboundRoute } from "./inbound.ts"
import { isPasskey, passkeyRoute } from "./passkey.ts"
import { peerRoute } from "./peer.ts"
import { portalPageRoute, portalRoute } from "./portal.ts"
import { buildRoute, releaseConfig } from "./release.ts"
import {
  appPublishedRoute,
  bulkRoute,
  deployedRoute,
  hostsRoute,
  nextRoute,
  Runtime,
  runtimeLayer,
  extensionsRoute,
} from "./runtime.ts"
import { runsConfig, runsRoute } from "./runs.ts"
import { extensionRunsConfig } from "./extension-runs.ts"
import { steerConfig } from "./steer.ts"
import { skillsApp, skillsLine } from "./skills.ts"
import { profilesConfig } from "./profiles.ts"
import { registryRoutes } from "./provider-registry.ts"
import { loadLogins } from "./logins.ts"
import { Profiles, modelsRoute } from "./model-catalog.ts"
import { systemConfig } from "./system.ts"
import { openLine, openLines, viewConfig } from "./view.ts"
import { web, zipped } from "./web.ts"
import { backupRoute, backupWorker } from "./backup.ts"
import { measured, regressionsWatch } from "./measure.ts"
import { stallsConfig, stallsWatch } from "./stalls.ts"
import { Stopping } from "./stopping.ts"
import { superviseWorker } from "./supervise.ts"
import { blankingLogs } from "./log-blanks.ts"
import { ownCredentials, pictureRedaction, sweepRoute } from "./redaction.ts"

/** Everything the core's brain knows, for any process that opens the same file. */
export const brainParts: readonly {
  readonly events: readonly EventDef[]
  readonly projections: readonly Projection[]
  readonly commands: readonly CommandDef[]
  readonly upcasts?: readonly Upcast[]
}[] = [
  spacesConfig,
  coversConfig,
  membershipConfig,
  messagesConfig,
  agentConfig,
  clocksConfig,
  steerConfig,
  widgetsConfig,
  jotConfig,
  layoutsConfig,
  prefsConfig,
  reactorsConfig,
  bypassConfig,
  placementConfig,
  userConfig,
  autonomyConfig,
  connectionsConfig,
  viewConfig,
  credentialsConfig,
  reportsConfig,
  errorsConfig,
  systemConfig,
  extensionRunsConfig,
  stallsConfig,
  releaseConfig,
  runsConfig,
  extensionFailingConfig,
  listingConfig,
  findConfig,
  profilesConfig,
  pagesConfig,
  scriptsConfig,
  loopsConfig,
  gatewaySpendConfig,
  notifyConfig,
  asksConfig,
  draftConfig,
  paceConfig,
]

/**
 * One of the brain's reader threads (reader.ts), where reads run off the event loop. Named as it's
 * emitted, `.js`: Bun runs reader.ts for it from source, and a compiled binary holds it as
 * reader.js beside main (scripts/build-core.ts compiles it as an entry).
 */
const startReader = () => new Worker(new URL("reader.js", import.meta.url))
const READERS = Number(process.env.SWITCH_READERS ?? 3)
/**
 * The brain's writer thread (writer.ts), where its writes run off the event loop, so one waiting on
 * the disk never holds it. Named `.js` as the reader is; scripts/build-core.ts compiles it as an entry.
 */
const startWriter = () => new Worker(new URL("writer.js", import.meta.url))

/** The thread long tool results are redacted on (redactor.ts), as the reader is. */
const layerRedactor = Layer.effectDiscard(
  Effect.acquireRelease(
    Effect.sync(() => redactElsewhere(() => new Worker(new URL("redactor.js", import.meta.url)))),
    (stop) => Effect.sync(stop),
  ),
)

const layerBrain = Layer.unwrap(
  CoreConfig.pipe(
    Effect.map((c) => {
      // Known before anything is stored.
      ownCredentials(c.dir)
      return Brain.layer({
        path: c.brain,
        ...(c.brain === ":memory:" ? {} : { checkpoint: checkpointer(c.brain) }),
        readers: { start: startReader, size: READERS, kept: 2 },
        writer: { start: startWriter },
        events: brainParts.flatMap((p) => p.events),
        projections: brainParts.flatMap((p) => p.projections),
        commands: brainParts.flatMap((p) => p.commands),
        upcasts: brainParts.flatMap((p) => p.upcasts ?? []),
      })
    }),
  ),
)

const layerBlobs = Layer.unwrap(CoreConfig.pipe(Effect.map((c) => Blobs.layer(c.blobs))))
// The browser a page is previewed in, fetched once into the core's folder.
const layerPreview = Layer.unwrap(
  CoreConfig.pipe(Effect.map((c) => Preview.layer({ dir: path.join(c.dir, "preview") }))),
)

// Where pages' links lead, and the key their tokens are made with.
const layerPages = Layer.unwrap(
  CoreConfig.pipe(Effect.map((c) => Pages.layer({ dir: c.dir, base: c.pagesUrl }))),
)

/** `switch prepare`: the brain's schema, indexes and projections brought up to this build, then
 * done. The deploy runs it before the new core starts, so the core serves at once. */
export const prepare = Layer.build(layerBrain).pipe(
  Effect.scoped,
  Effect.provide(CoreConfig.layer),
  Effect.asVoid,
)

// The core's logins, as the brain records them (logins.ts), and its own machine.
const layerHosts = Layer.unwrap(
  Effect.gen(function* hosting() {
    const c = yield* CoreConfig
    const guard = guardOf(path.join(c.dir, "host"), c.provides)
    const local = localMachine(c.dir, {
      id: c.machine,
      provides: c.provides,
      ...(guard && { guard }),
    })
    const machine = {
      ...local,
      env: { ...local.env, PATH: `${local.env.PATH ?? ""}${path.delimiter}${cliDirectory(c.dir)}` },
    }
    return Layer.merge(
      Hosts.layer(hostsOf(yield* loadLogins(c), machine)),
      Layer.succeed(CoreMachine, machine),
    )
  }),
)

/** The project folders of the space a thread works in (a task, the one it's filed in, else its
 * parent's), by machine. */
const foldersOfThread = (db: Database, t: Thread) => {
  const filed = db.query<{ home: SpaceId | null }, [string]>(
    "SELECT home FROM thread_spaces WHERE thread = ?",
  )
  let at: Thread | null = t
  let space: SpaceId | null = null
  const seen = new Set<string>()
  while (at !== null && !seen.has(at.thread)) {
    seen.add(at.thread)
    space = spaceOf(at.thread) ?? filed.get(at.thread)?.home ?? null
    if (space !== null || at.parent === null) {
      break
    }
    at = getThread(db, at.parent)
  }
  return space === null ? new Map<string, string>() : foldersOf(db, space)
}

const foldersRead = defineRead("core/server/folders", foldersOfThread, { urgent: true })
/** The identity the user set, or "" for the default. */
const identityRead = defineRead("core/server/identity", (db) => String(dialOf(db, "identity")), {
  urgent: true,
})
/** The effort a turn runs at unless asked otherwise. */
const effortRead = defineRead("core/server/effort", (db) => String(dialOf(db, "effort.default")), {
  urgent: true,
})
/** Where a turn goes when every account of its subscription is at its limit: the dial's. */
const overflowRead = defineRead(
  "core/server/overflow",
  (db): Subscription | null => {
    const to = String(dialOf(db, "overflow.to"))
    return SUBSCRIPTIONS.find((p) => p === to) ?? null
  },
  { urgent: true },
)
/** The task share as its dials have it: none at 0, past its end, or with no end set. */
const shareRead = defineRead(
  "core/server/share",
  (db): Share | null => {
    const fraction = Number(dialOf(db, "share.fraction"))
    const until = Date.parse(String(dialOf(db, "share.until")))
    const model = String(dialOf(db, "share.model")).trim()
    return Number.isFinite(fraction) && fraction > 0 && Number.isFinite(until) && model !== ""
      ? { fraction: Math.min(1, fraction), until, model }
      : null
  },
  { urgent: true },
)
/** The space a thread works for. */
const spaceOfThreadRead = defineRead(
  "core/server/space-of-thread",
  (db, thread: string) => placeOf(db, thread).space,
)

const layerSessions = Layer.unwrap(
  Effect.gen(function* sessions() {
    const c = yield* CoreConfig
    const brain = yield* Brain
    const hosts = yield* Hosts
    const modelProfiles = yield* Profiles
    const context = yield* makeContext(modelProfiles.current)
    const reports = yield* Reports
    const stopping = yield* Stopping
    // A session on another machine reaches the core by this machine's name on the tailnet, with
    // that machine's agent credential (here, as a process of this machine, it needs none).
    const base = (m: Machine) => (m.id === c.machine ? c.local : `http://${c.machine}:${c.port}`)
    // Claude Code calls no hook at a private address but loopback: elsewhere, through that machine's
    // host (hook-relay.ts).
    const hooksAt = (m: Machine) =>
      m.hooks === undefined ? `${base(m)}/hooks` : `http://127.0.0.1:${m.hooks}/hooks`
    // Its own machine's sessions need no token; another's carries that machine's agent credential.
    const query = (m: Machine) => {
      const name = `agent-${m.id.toLowerCase()}`
      return m.id === c.machine
        ? Effect.succeed("")
        : Effect.map(
            brain.read(generationRead, name),
            (generation) => `?token=${extensionToken(c.dir, name, generation)}`,
          )
    }
    // Where heavy work goes instead of the user's laptop: the other machines that take turns.
    const elsewhere = () => [
      ...new Set(
        hosts.all
          .map((h) => h.machine)
          .filter((m) => !m.provides.includes(PERSONAL) && !m.provides.includes("service-only"))
          .map((m) => m.id),
      ),
    ]
    // The user's laptops: what an agent runs there over ssh is refused as on them (guard.ts).
    const known = () => [
      ...hosts.all.map((h) => h.machine),
      { id: c.machine, provides: c.provides },
    ]
    const laptops = () => keptOf(known())
    // The machines that only serve, by every name ssh reaches them by: kept light (service.ts).
    const services = () => servicesOf(known())
    return Sessions.layer({
      system: brain
        .read(identityRead)
        // The user's identity goes after the built-in one, never in its place: from Nov 27 it
        // replaced it, and every session ran without knowing what reaches the user (Dec 1, a shop space).
        .pipe(
          Effect.map((identity) =>
            [IDENTITY, identity.trim(), skillsLine].filter((p) => p !== "").join("\n\n"),
          ),
        ),
      cwd: c.cwd,
      delegateUrl: (m) => `${base(m)}/delegate`,
      appsUrl: (m) => Effect.map(query(m), (q) => `${base(m)}/apps${q}`),
      worksOnly: [historyApp.name],
      stable: context.stable,
      delta: context.delta,
      ahead: context.ahead,
      settings: (m) =>
        Effect.map(query(m), (q) =>
          hookSettings(
            hooksAt(m),
            m.guard?.hook === undefined
              ? []
              : [guardHook(m.guard.hook, elsewhere(), laptops(), services())],
            q,
            m.guard?.hook === undefined ? [] : [permitHook(m.guard.hook)],
          ),
        ),
      folders: (t) => brain.read(foldersRead, t),
      recover: !c.canary,
      stopping: () => stopping.isOpen(),
      effort: brain.read(effortRead),
      overflow: brain.read(overflowRead),
      share: brain.read(shareRead),
      profile: modelProfiles.current,
      report: reports.read,
      waiting: (thread, resetAt, partway, key) =>
        limitTold(thread, resetAt, partway, key).pipe(
          Effect.provideService(Brain, brain),
          Effect.provideService(Hosts, hosts),
          Effect.ignore({ log: "Warn" }),
        ),
      unreachable: (machines) =>
        turnHostsUnreachable(machines).pipe(Effect.provideService(Brain, brain)),
    })
  }),
)

const layerModels = Layer.unwrap(
  Effect.gen(function* models() {
    const profiles = yield* Profiles
    return Models.layer(profiles.current)
  }),
)

// The iPhone's tools run here, where the push key and the pass certificate are.
let iphoneMade: ReturnType<typeof makeIphone> | undefined
const iphone = Effect.gen(function* phone() {
  const c = yield* CoreConfig
  const blobs = yield* Blobs
  iphoneMade ??= makeIphone({ dir: c.dir, blobs })
  return iphoneMade
})

// Extensions run on hosts, as placed: this machine's is in this process.
const layerGateway = Layer.unwrap(
  Effect.gen(function* gateway() {
    const autonomy = yield* inProcess(autonomyApp)
    const connections = yield* inProcess(connectionsApp)
    const logins = yield* inProcess(accountsApp)
    const skills = yield* inProcess(skillsApp)
    const phone = yield* iphone
    const plug = yield* inProcess(phone.app)
    const inbox = yield* inProcess(inboxApp)
    const history = yield* inProcess(historyApp)
    const usage = yield* inProcess(usageApp)
    const brain = yield* Brain
    return Gateway.layer({
      plugs: [autonomy, connections, logins, skills, plug, inbox, history, usage],
      enrich: yield* enrich,
      // Every call that speaks for the user, an agent's or an extension's, through the outbound
      // gate.
      guard: yield* outboundGuard,
      sent: yield* outboundSent,
      connections: yield* extensionConnections,
      spaceOf: async (thread) => await Effect.runPromise(brain.read(spaceOfThreadRead, thread)),
      agent: yield* makeAgent,
      // A space's conversation never runs anything long: it hands it to a task (pace.ts).
      pace: yield* pacing,
    })
  }),
)

// The brain's app reads the gateway, so it plugs in once the gateway is up.
const layerBrainApp = Layer.effectDiscard(
  Effect.gen(function* brainPlug() {
    const gateway = yield* Gateway
    const brain = yield* Brain
    yield* Effect.forkScoped(gateway.keep(yield* inProcess(brainApp(brain.sources))))
  }),
)

// The scripts' tools read logs from the hosts.
const layerScriptsApp = Layer.effectDiscard(
  Effect.gen(function* scriptsPlug() {
    const gateway = yield* Gateway
    const runtime = yield* Runtime
    const app = yield* inProcess(scriptsApp).pipe(Effect.provideService(Runtime, runtime))
    yield* Effect.forkScoped(gateway.keep(app))
  }),
)

// The gates learn what the agent can do from the gateway, once it's up.
const layerAbilities = Layer.effectDiscard(
  Effect.gen(function* abilities() {
    const gateway = yield* Gateway
    const able = yield* Abilities
    // What an approval's `send` calls, checked as it's made: nothing to check against before the
    // gateway lists any app (just started).
    able.from(gateway.able, () => (gateway.tools().length > 0 ? gateway.toolAt : null))
  }),
)

// A draft's copy (an email draft) is read and written through its extension, once the gateway is up.
const layerDraftCopies = Layer.effectDiscard(
  Effect.gen(function* draftCopies() {
    const gateway = yield* Gateway
    const copies = yield* DraftCopies
    copies.from(async (name, args) => {
      const result = await gateway.call(name, args)
      if (result.isError === true) {
        throw new TypeError(`${name} failed`)
      }
      return result.structuredContent
    })
  }),
)

// The inbox asks Contacts who senders are, wherever Contacts runs, once the gateway is up.
const layerContactOwners = Layer.effectDiscard(
  Effect.gen(function* contactOwners() {
    const gateway = yield* Gateway
    const owners = yield* ContactOwners
    owners.from({
      call: async (name, args) => {
        const result = await gateway.call(name, args)
        if (result.isError === true) {
          throw new TypeError(`${name} failed`)
        }
        return result.structuredContent
      },
      linked: gateway.linked,
      linkedNow: (name) => gateway.toolAt(name) !== null,
    })
  }),
)

// An item's widgets are kept as show_widget keeps a chat's, once the gateway is up.
const layerItemWidgets = Layer.effectDiscard(
  Effect.gen(function* itemWidgets() {
    const widgets = yield* ItemWidgets
    const context = yield* Effect.context<Gateway | Blobs | Brain | Pages | Preview>()
    widgets.from((given) =>
      widgetOf(given, false).pipe(
        Effect.map((w) => w.widget),
        Effect.provide(context),
      ),
    )
  }),
)

// Connections learn what extensions need from the gateway.
const layerNeeds = Layer.effectDiscard(
  Effect.gen(function* needs() {
    const gateway = yield* Gateway
    const connections = yield* Connections
    connections.needsFrom(gateway.needs)
    connections.sessionsFrom(async (app, tool, args) => {
      const result = await gateway.call(`${app}_${tool}`, args)
      if (result.isError === true) {
        throw new TypeError(`Can't sign in through ${app}`)
      }
      if (result.structuredContent !== undefined) {
        return result.structuredContent
      }
      const text = result.content
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join("\n")
      const value: unknown = JSON.parse(text)
      return value
    })
  }),
)

const layerIphonePushes = Layer.effectDiscard(
  Effect.gen(function* pushes() {
    const phone = yield* iphone
    yield* Effect.forkScoped(
      phone.pushes.pipe(Effect.ignore({ log: "Warn", message: "iPhone pushes stopped" })),
    )
  }),
)

const layerRuntime = Layer.unwrap(
  CoreConfig.pipe(
    Effect.map((c) =>
      runtimeLayer({
        apps: c.apps,
        extensionOptions: c.extensionOptions,
        dir: c.dir,
        readOnly: c.readOnly,
        hooksUrl: c.hooksUrl,
        extensions: !c.canary,
        machine: c.machine,
        // Turns elsewhere reach the core over the tailnet, so only when it listens there.
        away: !c.host.startsWith("127.") && c.host !== "localhost" && c.host !== "::1",
      }),
    ),
  ),
)

// None in a canary: its folder's host would start again what the live one runs (a restore's
// rehearsal, from the copy's want.json, ran every script beside the live ones, for hours).
const layerLocalHost = Layer.effectDiscard(
  Effect.gen(function* localHost() {
    const c = yield* CoreConfig
    if (c.canary) {
      return
    }
    const runtime = yield* Runtime
    const host = yield* makeHost({
      dir: c.dir,
      machine: c.machine,
      os: osName(),
      provides: c.provides,
      core: c.local,
    })
    yield* Effect.forkScoped(blankingLogs(c.dir))
    yield* Effect.forkScoped(
      Effect.scoped(host.connect.pipe(Effect.flatMap((link) => runtime.serve(link)))),
    )
  }),
)

const passesRoute = Layer.unwrap(
  Effect.gen(function* routing() {
    const phone = yield* iphone
    const brain = yield* Brain
    return HttpRouter.add(
      "GET",
      "/passes/:serial",
      web(
        async (request) =>
          await Effect.runPromise(phone.passes(request).pipe(Effect.provideService(Brain, brain))),
      ),
    )
  }),
)

// The agent's tools: each call that speaks for the user goes through the gateway's guard.
const appsRoute = Layer.unwrap(
  agentRoute.pipe(Effect.map((fetch) => HttpRouter.add("*", "/apps", web(fetch)))),
)
// Widgets for clients: the list, and each one drawn from its Jot.
const widgetsRoute = Layer.unwrap(
  widgetRoute(plotIn(yielding([...self, "plot"]))).pipe(
    Effect.map((fetch) =>
      Layer.mergeAll(
        HttpRouter.add("GET", "/widgets", web(zipped(fetch))),
        HttpRouter.add("GET", "/widgets/:app/:name", web(zipped(fetch))),
        HttpRouter.add("POST", "/widgets/:app/:name", web(fetch)),
      ),
    ),
  ),
)
// Published pages, on the core's port for the private network, and alone on a port of their own
// for a public proxy (not in a canary, which runs beside the live core).
/** Pages, and the passkey ceremonies of items that need one (passkey.ts), which share their listener. */
const publicFetch = Effect.gen(function* both() {
  const pages = yield* pagesRoute
  const passkey = yield* passkeyRoute
  const inbound = yield* inboundRoute
  return async (request: Request) => {
    if (inbound.isInbound(request)) {
      return await inbound.fetch(request)
    }
    return await (isPasskey(request) ? passkey(request) : pages(request))
  }
})
const publishedRoute = Layer.unwrap(
  publicFetch.pipe(
    Effect.map((fetch) =>
      Layer.mergeAll(
        HttpRouter.add("GET", "/p/*", web(fetch)),
        HttpRouter.add("POST", "/p/passkey/*", web(fetch)),
        HttpRouter.add("GET", "/in/*", web(fetch)),
        HttpRouter.add("POST", "/in/*", web(fetch)),
      ),
    ),
  ),
)
const layerPagesListener = Layer.effectDiscard(
  Effect.gen(function* listening() {
    const c = yield* CoreConfig
    const fetch = yield* publicFetch
    if (c.pagesPort === null || c.canary) {
      return
    }
    const port = c.pagesPort
    yield* Effect.acquireRelease(
      Effect.sync(() => Bun.serve({ hostname: "127.0.0.1", port, fetch })),
      (server) =>
        Effect.promise(async () => {
          await server.stop(true)
        }),
    )
  }),
)
// Other agents' MCP server.
const peersRoute = Layer.unwrap(
  peerRoute.pipe(Effect.map((fetch) => HttpRouter.add("*", "/peer", web(fetch)))),
)
const delegateRoute = Layer.unwrap(
  Sessions.pipe(Effect.map((s) => HttpRouter.add("*", "/delegate", web(s.delegation)))),
)

// The deploy (scripts/ship.sh), on this machine just before it restarts the core: every running
// turn paused for the update, which the next core carries on. Admin only (auth.ts).
const pauseRoute = Layer.unwrap(
  Sessions.pipe(
    Effect.map((s) =>
      HttpRouter.add(
        "POST",
        "/pause",
        s.pause.pipe(Effect.map((paused) => HttpServerResponse.text(String(paused)))),
      ),
    ),
  ),
)

// Claude Code's hooks: triggered memories before a tool call, a call that changes something held once
// for them; the reply gate before a stop.
const hooksRoute = Layer.unwrap(
  Effect.gen(function* hooking() {
    const fetch = yield* hooks(spaceOf)
    return Layer.mergeAll(
      HttpRouter.add("POST", "/hooks/pre-tool", web(fetch)),
      HttpRouter.add("POST", "/hooks/stop", web(fetch)),
    )
  }),
)

// Clients' own socket is compressed for those that ask (a phone's log is a tenth of itself), and no
// other: hosts' links are on fast networks, and a live view's frames are video already.
const onlyClientsCompressed = HttpRouter.middleware(
  (httpEffect) =>
    Effect.gen(function* choosing() {
      const { url, source } = yield* HttpServerRequest.HttpServerRequest
      if (source instanceof Request && new URL(url, "http://core").pathname !== "/") {
        source.headers.delete("sec-websocket-extensions")
      }
      return yield* httpEffect
    }),
  { global: true },
)

const layerRoutes = HttpRouter.serve(
  Layer.mergeAll(
    onlyClientsCompressed,
    authLayer,
    authRoutes,
    syncLayer(syncView),
    appsRoute,
    widgetsRoute,
    delegateRoute,
    peersRoute,
    pauseRoute,
    backupRoute,
    sweepRoute,
    hooksRoute,
    hostsRoute,
    bulkRoute,
    buildRoute,
    nextRoute,
    deployedRoute,
    appPublishedRoute,
    runsRoute,
    passesRoute,
    publishedRoute,
    tokenRoute,
    sealedRoute,
    draftsRoute,
    portalPageRoute,
    portalRoute,
    extensionsRoute,
    blobsRoute,
    draftRoute,
    queryRoute,
    routeRoute,
    eventsRoute,
    ownersRoute,
    errorsRoute,
    scriptsRoute,
    modelsRoute,
    accountsRoute,
    registryRoutes,
  ),
  {
    disableLogger: true,
  },
)

// Asked to stop, the core lets go of every link at once, as Switchboard's did (crates/core/src/main.rs,
// `stop.asked()`): hosts and apps relink to the next core as soon as it listens. Waiting out its open
// links (Effect's default, 20 s) held each host to a core whose apps were already gone.
const layerHttpServer = Layer.unwrap(
  CoreConfig.pipe(
    Effect.map((c) =>
      BunHttpServer.layer({
        hostname: c.host,
        port: c.port,
        maxRequestBodySize: BLOB_MAX,
        gracefulShutdownTimeout: 0,
        // Each socket keeps what it has sent to compress the next by: alone, an event hardly shrinks.
        websocket: { perMessageDeflate: { compress: "dedicated" }, compressionThreshold: 256 },
      }),
    ),
  ),
)

const layerNotify = Layer.unwrap(iphone.pipe(Effect.map((phone) => notifier(phone))))

/** The space of the work that started a job's record, or null. */
const ownedRead = defineRead("core/server/owned", (db, e: StoredEvent) => {
  const owner = ownerOf(db, e)
  return owner === null ? null : spaceOfWork(db, owner)
})

// A job's records go to the space of the work that started it.
const layerTagger = Layer.effectDiscard(Effect.forkScoped(tagger(line, ownedRead)))

const autonomy = { line, threadOf, openLine, openLines }
// In every thread that loads this module, so triage's reads find them in the reader threads too.
registerTriage(TRIAGE, autonomy)
const layerMemory = Layer.unwrap(Profiles.pipe(Effect.map((p) => autonomyMemory(p.current))))
const layerReports = Layer.unwrap(Profiles.pipe(Effect.map((p) => autonomyReports(p.current))))
const layerTriage = Layer.unwrap(
  Profiles.pipe(Effect.map((p) => autonomyTriage({ ...autonomy, profile: p.current }))),
)

// What acts on its own: none of it in a canary.
const layerWorkers = Layer.unwrap(
  Effect.all([CoreConfig, Blobs]).pipe(
    Effect.map(([c, blobs]) =>
      c.canary
        ? Layer.empty
        : Layer.mergeAll(
            triageLayer,
            layerTagger,
            takeInLayer,
            layerIphonePushes,
            asksWorker,
            appAsks,
            autonomyWorkers({
              ...autonomy,
              measured: measured(c.brain),
              attached: (files) => attached(blobs, files),
            }),
            layerNotify,
            layerMove,
            migrations,
            scriptsRetire,
            itemChecks,
            limitsWorker,
            clocksWorker,
            backupWorker,
            alarmsWorker,
            superviseWorker,
            regressionsWatch(c.brain),
            errorsWatch,
            gatewaySpendWatch,
          ),
    ),
  ),
)

/** Memory and triage are autonomy's; pass its layers to replace the defaults. */
export const layerServer = (
  slots: {
    readonly memory?: Layer.Layer<Memory>
    readonly triage?: Layer.Layer<Triage>
    readonly reports?: Layer.Layer<Reports>
  } = {},
) =>
  Layer.mergeAll(
    layerRoutes,
    chatLayer,
    layerLocalHost,
    layerNeeds,
    layerAbilities,
    layerDraftCopies,
    layerContactOwners,
    layerItemWidgets,
    layerBrainApp,
    pictureRedaction,
    layerScriptsApp,
    layerWorkers,
    stallsWatch,
    layerRedactor,
    errorsReporter,
    layerPagesListener,
    LateSessions.fill,
  ).pipe(
    // Built last, so the first to close: the rest hears that the core is stopping before it does.
    (running) => Stopping.first.pipe(Layer.provideMerge(running), Layer.provide(layerHttpServer)),
    Layer.provideMerge(layerRuntime),
    Layer.provideMerge(layerGateway),
    Layer.provideMerge(
      Layer.mergeAll(
        Abilities.layer,
        ContactOwners.layer,
        DraftCopies.layer,
        ItemWidgets.layer,
        rulesAboutLayer,
      ),
    ),
    Layer.provideMerge(Images.layer),
    Layer.provideMerge(Connections.layer),
    Layer.provideMerge(layerModels),
    Layer.provideMerge(layerSessions),
    Layer.provideMerge(Accounts.layer),
    Layer.provide(slots.triage ?? layerTriage),
    Layer.provide(slots.reports ?? layerReports),
    Layer.provide(slots.memory ?? layerMemory),
    Layer.provideMerge(Layer.provideMerge(claudeCodeLayer, LateSessions.layer)),
    Layer.provideMerge(Profiles.layer),
    Layer.provideMerge(layerHosts),
    Layer.provideMerge(layerPreview),
    Layer.provideMerge(layerPages),
    Layer.provideMerge(layerBlobs),
    Layer.provideMerge(layerBrain),
    Layer.provideMerge(Layer.mergeAll(Stopping.layer, CoreConfig.layer)),
  )
