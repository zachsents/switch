// Each account's usage limits over time, as a widget: a graph for its 5-hour window and one for its
// 7-day window, the share used along the window up to its reset, the limit across the top. Worked
// out of the `account.state` events as it's asked (each is a reading of the windows as a turn's
// limits arrive), nothing kept; refreshed by them.
import type { Database } from "bun:sqlite"
import { AccountAdded, allAccounts, allLogins } from "@switch/agent"
import type { Account } from "@switch/agent"
import { Brain, defineRead } from "@switch/brain"
import { BASIC_CATALOG, defineApp, SWITCH_CATALOG, tool } from "switch-ext-kit"
import { Effect, Schema } from "effect"

import { CatalogUpdated, profilesState } from "./profiles.ts"
import { carriedTool } from "./pace.ts"

const serviceName = (provider: string) => {
  switch (provider) {
    case "claude": {
      return "Claude"
    }
    case "codex": {
      return "ChatGPT (Codex)"
    }
    case "antigravity": {
      return "Google (Antigravity)"
    }
    default: {
      return provider.charAt(0).toUpperCase() + provider.slice(1)
    }
  }
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** The windows graphed: what each is called in a reading (Claude's, Codex's), and its length. */
const WINDOWS = [
  { label: "5h", names: ["five_hour", "5h"], length: 5 * HOUR },
  { label: "7d", names: ["seven_day", "7d"], length: 7 * DAY },
] as const
type Graphed = (typeof WINDOWS)[number]

/** How far back a graph reaches from its window's reset: the window, else a span, if longer. */
export const SPANS = ["window", "day", "week", "month"] as const
type Span = (typeof SPANS)[number]
const SPAN_MS: Readonly<Record<Span, number>> = {
  window: 0,
  day: DAY,
  week: 7 * DAY,
  month: 30 * DAY,
}

/** A graph's points at most, and the steps they're taken at. */
const POINTS = 180
const STEPS = [5, 10, 15, 30, 60, 120, 180, 240, 360, 720, 1440].map((m) => m * MINUTE)

export const UsageInput = Schema.Struct({
  /** Which accounts, by email or id; every one when none. */
  accounts: Schema.optionalKey(Schema.Array(Schema.String)),
  span: Schema.optionalKey(Schema.Literals(SPANS)),
})
export type UsageInput = typeof UsageInput.Type

interface Reading {
  readonly at: number
  readonly windows: readonly {
    readonly name: string
    readonly used: number
    readonly resetsAt: number
  }[]
}

const decodeReading = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      host: Schema.String,
      windows: Schema.Array(
        Schema.Struct({ name: Schema.String, used: Schema.Number, resetsAt: Schema.Number }),
      ),
    }),
  ),
)

/** Every account's readings since `since`, by host, oldest first. */
const readingsSince = (db: Database, since: number) => {
  const out = new Map<string, Reading[]>()
  const rows = db
    .query<{ time: number; payload: string }, [number]>(
      "SELECT time, payload FROM events INDEXED BY events_type WHERE time >= ? AND type = 'account.state' ORDER BY time, seq",
    )
    .all(since)
  for (const r of rows) {
    const p = decodeReading(r.payload)
    if (p._tag === "Some") {
      const list = out.get(p.value.host) ?? []
      list.push({ at: r.time, windows: p.value.windows })
      out.set(p.value.host, list)
    }
  }
  return out
}

const windowOf = (r: Reading, w: Graphed) =>
  r.windows.find((x) => w.names.some((n) => n === x.name))

/**
 * The share of a window used at `t`, in percent, from the latest reading by then: none before the
 * first, or when that reading has no windows at all (it couldn't be read); unknown once its window has
 * reset or when it has none running.
 */
const usedAt = (readings: readonly Reading[], w: Graphed, t: number) => {
  // Sorted by time. Upper bound preserves the last reading among equal timestamps.
  let lo = 0
  let hi = readings.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    const reading = readings[mid]
    if (reading !== undefined && reading.at <= t) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  const last = readings[lo - 1]
  if (last === undefined || last.windows.length === 0) {
    return null
  }
  const found = windowOf(last, w)
  return found === undefined || found.resetsAt <= t ? null : Math.round(found.used * 1000) / 10
}

const zone = () => Temporal.Now.timeZoneId()
const local = (t: number) => Temporal.Instant.fromEpochMilliseconds(t).toZonedDateTimeISO(zone())

/** A point's time, as its tooltip says it: the clock time, with its weekday past a day. */
const pointLabels = (long: boolean) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: zone(),
    ...(long && { weekday: "short" }),
    hour: "numeric",
    minute: "2-digit",
  })

/** The ticks along a graph of `span` ms: every hour or so for hours, days for a week, weeks past. */
const tickOf = (span: number) => {
  if (span <= 6 * HOUR) {
    return { hours: 1 }
  }
  if (span <= 12 * HOUR) {
    return { hours: 3 }
  }
  if (span <= 2 * DAY) {
    return { hours: 6 }
  }
  return span <= 10 * DAY ? { days: 1 } : { days: 7 }
}

const tickKey = (t: number, every: { hours: number } | { days: number }) => {
  const at = local(t)
  if ("hours" in every) {
    return `${at.toPlainDate().toString()} ${Math.floor(at.hour / every.hours)}`
  }
  return every.days === 1
    ? at.toPlainDate().toString()
    : String(Math.floor(at.toPlainDate().since("1970-01-05").days / 7))
}

const tickWords = (t: number, every: { hours: number } | { days: number }) => {
  const at = local(t)
  if ("hours" in every) {
    return at.toLocaleString("en-US", { hour: "numeric" })
  }
  return every.days === 1
    ? at.toLocaleString("en-US", { weekday: "short" })
    : at.toLocaleString("en-US", { month: "short", day: "numeric" })
}

const resetWords = (at: number) =>
  local(at).toLocaleString("en-US", {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  })

/** One window's graph: from `span` (at least the window) before its reset to its reset. */
const graphOf = (readings: readonly Reading[], w: Graphed, span: Span, now: number) => {
  const latest = readings.at(-1)
  const current = latest && windowOf(latest, w)
  const resets = current !== undefined && current.resetsAt > now ? current.resetsAt : null
  if (!readings.some((r) => windowOf(r, w) !== undefined)) {
    return null
  }
  const reach = Math.max(w.length, SPAN_MS[span])
  // A window running ends at its reset; none running, the graph ends now.
  const end = resets ?? now
  const step = STEPS.find((s) => reach / s <= POINTS) ?? DAY
  const from = Math.ceil((end - reach) / step) * step
  const times: number[] = []
  for (let t = from; t <= end; t += step) {
    times.push(t)
  }
  const values = times.map((t) => (t > now ? null : usedAt(readings, w, t)))
  // Only a live reading replaces the last bucket. A reset or missing window must not
  // erase a measured point earlier in that bucket.
  const past = times.findLastIndex((t) => t <= now)
  if (past !== -1 && resets !== null) {
    values[past] = usedAt(readings, w, now)
  }
  if (values.every((v) => v === null)) {
    return null
  }
  // Native charts mark the last non-null sample, even across a trailing gap. Name
  // that series as history so its endpoint cannot read as a current measurement.
  const label = resets === null ? `${w.label} history` : w.label
  const every = tickOf(reach)
  const labels = pointLabels(reach > DAY)
  const keys = times.map((t) => tickKey(t, every))
  return {
    label,
    detail: resets === null ? "Current unknown" : `${usedAt(readings, w, now)}% used`,
    values: resets === null ? [] : [`Resets ${resetWords(resets)}`],
    labels: times.map((t) => labels.format(t)),
    ticks: times.map((t, i) => (i > 0 && keys[i - 1] !== keys[i] ? tickWords(t, every) : "")),
    series: [{ name: label, values }],
  }
}

/** A disconnected machine can leave a state behind. Only current identities own charts. */
const identities = (db: Database) => {
  const catalog = profilesState(db).accounts
  const emails = new Map(allLogins(db).map((l) => [l.id, l.email]))
  for (const a of catalog) {
    for (const host of [a.host, ...(a.same ?? [])]) {
      emails.set(host, a.email === "" ? emails.get(a.host) : (a.email ?? emails.get(a.host)))
    }
  }
  const groups = new Map<string, { account: Account; label: string; hosts: Set<string> }>()
  for (const account of allAccounts(db)) {
    const raw = emails.get(account.host)?.trim()
    const email = raw === "" ? undefined : raw
    if (!emails.has(account.host)) {
      continue
    }
    const key = JSON.stringify([account.provider, email?.toLowerCase() ?? account.host])
    const group = groups.get(key) ?? {
      account,
      label: email ?? "Unknown email",
      hosts: new Set<string>(),
    }
    if (account.up && !account.problem) {
      group.account = account
    }
    group.hosts.add(account.host)
    for (const alias of catalog.find((a) => a.host === account.host)?.same ?? []) {
      group.hosts.add(alias)
    }
    groups.set(key, group)
  }
  return [...groups.values()]
}

/** What's wrong with an account, said plainly: signed out, at a limit until, or down. */
const troubleOf = (a: Account, now: number) => {
  if (a.problem !== "") {
    return { mark: "stop", detail: "Unavailable", alert: true }
  }
  if (a.limitedUntil > now) {
    return { mark: "warn", detail: `Limited until ${resetWords(a.limitedUntil)}`, alert: true }
  }
  return a.up ? {} : { mark: "stop", detail: "Down", alert: true }
}

/** The accounts' graphs, as of `now`: one line each, its trouble said, its windows under it. */
const usageOf = (db: Database, input: UsageInput, now: number) => {
  const span = input.span ?? "window"
  const reach = Math.max(...WINDOWS.map((w) => w.length), SPAN_MS[span])
  // A reading before a graph's start carries on into it: one a window back is enough.
  const readings = readingsSince(db, now - reach - 7 * DAY)
  const accounts = identities(db).flatMap(({ account, label, hosts }) => {
    if (
      input.accounts !== undefined &&
      input.accounts.length > 0 &&
      !input.accounts.some((c) => hosts.has(c) || c.toLowerCase() === label.toLowerCase())
    ) {
      return []
    }
    const mine = [...hosts].flatMap((h) => readings.get(h) ?? []).toSorted((x, y) => x.at - y.at)
    const charts = account.problem ? [] : WINDOWS.flatMap((w) => graphOf(mine, w, span, now) ?? [])
    if (!charts.length && !(account.problem && mine.some((r) => r.windows.length))) {
      return []
    }
    return [{ service: serviceName(account.provider), label, ...troubleOf(account, now), charts }]
  })
  const grouped = Map.groupBy(accounts, (a) => a.service)
  return {
    services: [...grouped].map(([label, rows]) => ({
      label,
      accounts: rows.toSorted((a, b) => a.label.localeCompare(b.label)),
    })),
  }
}

/** The accounts' graphs, as of `now`. */
const usageRead = defineRead("core/usage/usage", usageOf)

/** What changes the graphs: a reading, an account added or gone, the emails the catalog finds. */
const USAGE_REFRESH = ["account.state", "account.removed", AccountAdded.type, CatalogUpdated.type]

/** A line per account, its name and its trouble; under it a column per window, its name and when
 * it resets over its graph, the share used up to the limit. */
const usageA2ui = () => [
  { version: "1.0", createSurface: { surfaceId: "usage", catalogId: SWITCH_CATALOG } },
  {
    version: "1.0",
    updateComponents: {
      surfaceId: "usage",
      components: [
        {
          id: "root",
          component: "List",
          catalogId: BASIC_CATALOG,
          children: { componentId: "service", path: "/services" },
        },
        {
          id: "service",
          component: "Column",
          catalogId: BASIC_CATALOG,
          children: ["title", "accounts"],
        },
        { id: "title", component: "Title", label: { "@path": "label" } },
        {
          id: "accounts",
          component: "List",
          catalogId: BASIC_CATALOG,
          children: { componentId: "account", path: "accounts" },
        },
        {
          id: "account",
          component: "Row",
          label: { "@path": "label" },
          mark: { "@path": "mark" },
          detail: { "@path": "detail" },
          alert: { "@path": "alert" },
          children: ["windows"],
        },
        {
          id: "windows",
          component: "List",
          catalogId: BASIC_CATALOG,
          children: { componentId: "window", path: "charts" },
        },
        {
          id: "window",
          component: "Column",
          catalogId: BASIC_CATALOG,
          children: ["head", "graph"],
        },
        {
          id: "head",
          detail: { "@path": "detail" },
          values: { "@path": "values" },
          component: "Row",
          label: { "@path": "label" },
        },
        {
          id: "graph",
          component: "AreaChart",
          labels: { "@path": "labels" },
          ticks: { "@path": "ticks" },
          series: { "@path": "series" },
          suffix: "%",
          max: 100,
          limit: 100,
          height: 64,
        },
      ],
    },
  },
]

/** The same in Jot. */
const usageJot = `
col @services
  title ^label
  col ^accounts
    status ^label mark:^mark detail:^detail alert:^alert
      col ^charts
        status ^label detail:^detail values:^values
        area labels:^labels ticks:^ticks series:^series suffix:% max:100 limit:100 h:[64px]
`

const usage = tool(
  "usage",
  {
    description:
      "Each account's 5-hour and 7-day usage limits over time, as graphs: the share used up to now, when each window resets, and which accounts are signed out or at a limit. `accounts` picks some by email or id; `span` reaches back a day, a week or a month instead of the window.",
    readOnly: true,
    input: UsageInput,
  },
  (input) =>
    Effect.gen(function* reading() {
      const brain = yield* Brain
      return yield* brain.read(usageRead, input, Date.now())
    }),
)

export const usageApp = defineApp<Brain>({
  name: "system",
  version: "1",
  instructions:
    "Switch's own: accounts' usage limits, and calls moved off a conversation to a task.",
  tools: [usage, carriedTool],
  widgets: [
    {
      name: "usage",
      title: "AI usage",
      surfaces: ["space"],
      resource: "ui://system/usage",
      tool: "usage",
      refresh: USAGE_REFRESH,
      size: { aspect: "auto" },
      a2ui: usageA2ui,
      jot: usageJot,
    },
  ],
})
