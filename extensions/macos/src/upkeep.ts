// The disk as this extension watches it: the census every six hours, what each piece of work's
// build folders hold every ten minutes, and a forecast that says, a day or two ahead, when it'll be
// low and what grew. Each is an event, so triage can wake a turn on a disk about to fill. It also
// keeps the disk by itself (`keep`): every six hours it trims tool caches over 2 GB, clears what
// finished work left in the temp folders and ~/scratch, removes finished tasks' worktrees (or just
// their node_modules and build folders), deletes shut-down simulators' wallpaper snapshot caches and the copies of itself a killed Chrome left, and compresses old Claude sessions' files (a 3-day-idle session's own transcript too), deleting those compressed copies once 14 days old (sooner on a Mac short of room whose `offload.json` says so), and moves old outputs to another machine and those copies to an archive drive when `offload.json` says where (offload.ts, session-archive.ts); under 30 GB free it does so every half hour
// and runs `make_room` toward 35 GB, long before a build's guard (19 GB) would refuse.
import path from "node:path"
import { Effect, Schema } from "effect"

import { AppEvents, defineEvent, Switch, tool } from "switch-ext-kit"
import { census, free, GB, outlook, trimCaches } from "./disk.ts"
import { said, watch } from "./health.ts"
import { offload, offloadConfig } from "./offload.ts"
import { archiveSessions, dropArchivedSessions } from "./session-archive.ts"
import {
  byHolder,
  byWork,
  compressTranscripts,
  dropCompressedTranscripts,
  dropCompressedWhenShort,
  BUDGET,
  freedOf,
  KEEPS_BUDGET,
  makeRoom,
  scan,
  tidyAppClones,
  tidyDeviceSupport,
  tidyLeftovers,
  tidySimulatorSnapshots,
  tidyWorktrees,
  workHolds,
} from "./sweeps.ts"
import type { ByWork, Cleared, Swept, WorkHolds } from "./sweeps.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** A tool cache over this is trimmed by the upkeep, whatever the free space. */
const CAP = 2 * GB
/** Under this much free the upkeep runs every half hour and makes room. */
const TIGHT = 30 * GB
/** What it makes room toward when tight. */
const ROOM = 35 * GB
const machine = process.env.SWITCH_MACHINE ?? "mac"
const look = outlook(path.join(process.cwd(), "disk.json"))

const gb = (bytes: number) => Math.round((bytes / GB) * 10) / 10

const holder = Schema.Struct({
  name: Schema.String,
  path: Schema.optionalKey(Schema.String),
  gb: Schema.Finite,
  clears: Schema.Boolean,
  count: Schema.optionalKey(Schema.Finite),
  grewGb: Schema.optionalKey(Schema.Finite),
  clearedGb: Schema.optionalKey(Schema.Finite),
})

/** What holds the disk, from the census every six hours. */
export const DiskUse = defineEvent(
  "macos.disk_use",
  1,
  Schema.Struct({
    machine: Schema.String,
    at: Schema.String,
    freeGb: Schema.Finite,
    fallingGbADay: Schema.optionalKey(Schema.Finite),
    flat: Schema.optionalKey(Schema.Boolean),
    unreadable: Schema.optionalKey(Schema.Array(Schema.String)),
    overDays: Schema.optionalKey(Schema.Finite),
    underGb: Schema.optionalKey(Schema.Finite),
    inDays: Schema.optionalKey(Schema.Finite),
    grewOverDays: Schema.optionalKey(Schema.Finite),
    holders: Schema.Array(holder),
  }),
)

/** The disk will be low within two days. */
export const DiskLow = defineEvent(
  "macos.disk_low",
  1,
  Schema.Struct({
    machine: Schema.String,
    severity: Schema.String,
    text: Schema.String,
    freeGb: Schema.Finite,
    fallingGbADay: Schema.optionalKey(Schema.Finite),
    inDays: Schema.optionalKey(Schema.Finite),
    grew: Schema.Array(
      Schema.Struct({ name: Schema.String, gb: Schema.Finite, clearedGb: Schema.Finite }),
    ),
  }),
)

/** A piece of work's build folders went over (or back under) its 8 GB budget. */
export const DiskByWork = defineEvent(
  "macos.disk_by_work",
  1,
  Schema.Struct({
    machine: Schema.String,
    overBudget: Schema.Array(
      Schema.Struct({ worktree: Schema.String, gb: Schema.Finite, running: Schema.Boolean }),
    ),
  }),
)

/** A running task told it holds too much: what it holds, and where. */
export const WorkOverBudget = defineEvent(
  "macos.work_over_budget",
  1,
  Schema.Struct({
    machine: Schema.String,
    work: Schema.String,
    buildsGb: Schema.Finite,
    keepsGb: Schema.Finite,
    folders: Schema.Array(Schema.Struct({ folder: Schema.String, gb: Schema.Finite })),
  }),
)

/** The words a task over its budget hears, in its own session. */
export const overBudgetWords = (h: WorkHolds) => {
  const list = h.folders
    .slice(0, 8)
    .map((f) => `${f.folder} (${gb(f.bytes)} GB)`)
    .join(", ")
  return [
    `Disk upkeep on ${machine}: this task holds ${gb(h.builds + h.keeps)} GB here (build folders ${gb(h.builds)} GB, budget ${gb(BUDGET)}; scratch and outputs ${gb(h.keeps)} GB, budget ${gb(KEEPS_BUDGET)}): ${list}.`,
    "Once your current command finishes, delete what you made that nothing you run still reads (intermediates, superseded renders and drafts, old checkpoints), keeping your current best and what your next step needs, with `taskpolicy -d throttle rm`.",
    "From then on, write over intermediates or delete each once the next step has read it, so you stay under budget. Keep working on your task while you do.",
  ].join(" ")
}

/** When a task was last told, and what it held then: told again only once it grows another GB. */
const told = new Map<string, number>()

// One at a time: a census and make_room would count and delete the same folders and miscount.
let queue: Promise<unknown> = Promise.resolve()
const exclusive = async <A>(f: () => Promise<A>): Promise<A> => {
  const next = queue.catch(() => null).then(f)
  queue = next.catch(() => null)
  return await next
}

const task = <A>(f: () => Promise<A>) =>
  Effect.tryPromise({ try: f, catch: (e) => (e instanceof Error ? e : new Error(String(e))) })

const sweptOf = (c: Cleared) => ({
  machine,
  freedGb: gb(freedOf(c)),
  freeGb: gb(free()),
  folders: c.swept.map((s: Swept) => ({
    folder: s.folder,
    gb: gb(s.freed),
    ...(s.worktree !== undefined && { worktree: s.worktree }),
  })),
  trimmed: c.trimmed.map((t) => ({ name: t.name, freedGb: gb(t.freed) })),
})

/** A disk kept without anyone asking: tool caches over `CAP`, finished work's leftovers, and room when tight. */
export const DiskKept = defineEvent(
  "macos.disk_kept",
  1,
  Schema.Struct({
    machine: Schema.String,
    freedGb: Schema.Finite,
    freeGb: Schema.Finite,
    tight: Schema.Boolean,
    folders: Schema.Array(Schema.Struct({ folder: Schema.String, gb: Schema.Finite })),
    trimmed: Schema.Array(Schema.Struct({ name: Schema.String, freedGb: Schema.Finite })),
  }),
)

/** How often old session files go to the archive drive: they come of age a day at a time. */
const ARCHIVE_EVERY = 6 * HOUR
let archivedAt = 0

/** Old session files to the archive drive, and those there past their time deleted (session-archive.ts). */
const archive = async () => {
  const config = offloadConfig()?.sessions
  if (config === undefined || Date.now() - archivedAt < ARCHIVE_EVERY) {
    return { tars: [], freed: 0, failed: [] }
  }
  await dropArchivedSessions(config)
  const done = await archiveSessions(config)
  // Cut short or failed: the next pass goes on with it.
  archivedAt = done.more || done.failed.length > 0 ? 0 : Date.now()
  return done
}

/** Compressed session files gone sooner, where `offload.json` says so and room is still short. */
const dropEarly = async () => {
  const rule = offloadConfig()?.sessionsWhenShort
  if (rule === undefined) {
    return null
  }
  const least = rule.freeGiB * 1024 ** 3
  return { ...rule, freed: await dropCompressedWhenShort({ days: rule.days, least }) }
}

const keep = async () => {
  const before = free()
  const tight = before < TIGHT
  const trimmed = [...(await trimCaches(CAP, Number.POSITIVE_INFINITY))]
  const tidied = await tidyLeftovers(tight ? { tempQuiet: 3 * HOUR, scratchQuiet: 24 * HOUR } : {})
  const worktrees = [
    ...(await tidyWorktrees().catch(() => [])),
    ...(await tidyDeviceSupport().catch(() => [])),
    ...(await tidySimulatorSnapshots().catch(() => [])),
    ...(await tidyAppClones().catch(() => [])),
  ]
  const compressed = await compressTranscripts().catch(() => 0)
  const dropped = await dropCompressedTranscripts().catch(() => 0)
  const off = await (async () => {
    const config = offloadConfig()
    return config === null ? { moved: [], failed: [] } : await offload(config, { machine })
  })().catch((error: unknown) => ({ moved: [], failed: [said(error)] }))
  const archived = await archive().catch((error: unknown) => ({
    tars: [],
    freed: 0,
    failed: [`session files: ${said(error)}`],
  }))
  const room = tight && free() < TIGHT ? await makeRoom(ROOM) : null
  if (room !== null) {
    trimmed.push(...room.cleared.trimmed)
  }
  const early = await dropEarly().catch(() => null)
  const folders = [
    ...tidied.map((t) => ({ folder: t.folder, gb: gb(t.freed) })),
    ...worktrees.map((t) => ({ folder: t.folder, gb: gb(t.freed) })),
    ...(compressed > 0
      ? [{ folder: "old Claude session files, compressed", gb: gb(compressed) }]
      : []),
    ...(dropped > 0
      ? [{ folder: "Claude session files compressed 14+ days ago, deleted", gb: gb(dropped) }]
      : []),
    ...(early !== null && early.freed > 0
      ? [
          {
            folder: `Claude session files compressed ${early.days}+ days ago, deleted while under ${early.freeGiB} GiB free`,
            gb: gb(early.freed),
          },
        ]
      : []),
    ...(archived.tars.length > 0
      ? [
          {
            folder: `${archived.tars.reduce((n, t) => n + t.files, 0)} old Claude session files, moved to the archive drive`,
            gb: gb(archived.freed),
          },
        ]
      : []),
    ...off.moved.map((m) => ({ folder: `${m.folder}, moved to ${m.to}`, gb: gb(m.bytes) })),
    ...(room?.cleared.swept.map((s) => ({ folder: s.folder, gb: gb(s.freed) })) ?? []),
  ]
  look.cleared(Date.now(), {
    ...Object.fromEntries(trimmed.map((t) => [t.name, t.freed])),
    "build folders":
      room === null
        ? 0
        : freedOf(room.cleared) - room.cleared.trimmed.reduce((s, t) => s + t.freed, 0),
  })
  return {
    machine,
    freedGb: gb(Math.max(0, free() - before)),
    freeGb: gb(free()),
    tight,
    folders,
    trimmed: trimmed.map((t) => ({ name: t.name, freedGb: gb(t.freed) })),
    offloadFailed: [...off.failed, ...archived.failed],
  }
}

let latest: ReturnType<typeof look.facts> | null = null
let works: readonly ByWork[] = []

const takeCensus = async () => {
  const s = await scan()
  const c = await census(s.folders)
  look.counted(c)
  latest = look.facts(c, free())
  return latest
}

// A census can take many minutes (du over every holder); a stall is longer than that.
export const diskLooked = watch("disk", 30 * MINUTE, 2)

/**
 * Tells each running task over its budget (`workHolds`), in its own session, to prune what it no
 * longer reads: once when it goes over, again only after it grows another GB. Tasks back under are
 * forgotten. Only tasks: a space's conversation isn't steered.
 */
const tellOverBudget = (
  holds: readonly WorkHolds[],
  emit: (e: ReturnType<typeof WorkOverBudget.make>) => Effect.Effect<void>,
) =>
  Effect.gen(function* telling() {
    const agent = yield* Switch
    const over = holds.filter((h) => h.over && h.work.startsWith("task-"))
    for (const work of told.keys()) {
      if (!over.some((h) => h.work === work)) {
        told.delete(work)
      }
    }
    for (const h of over) {
      const bytes = h.builds + h.keeps
      const last = told.get(h.work)
      if (last !== undefined && bytes < last + GB) {
        continue
      }
      const sent = yield* Effect.result(agent.steer(h.work, overBudgetWords(h)))
      if (sent._tag === "Success") {
        told.set(h.work, bytes)
        yield* emit(
          WorkOverBudget.make({
            machine,
            work: h.work,
            buildsGb: gb(h.builds),
            keepsGb: gb(h.keeps),
            folders: h.folders.slice(0, 8).map((f) => ({ folder: f.folder, gb: gb(f.bytes) })),
          }),
        )
      }
    }
  })

/** The disk's watch, while the extension runs. */
export const watchDisk = Effect.gen(function* watching() {
  const events = yield* AppEvents
  const emit = (e: Parameters<typeof events.emit>[0]) => events.emit(e).pipe(Effect.ignore)
  let counted = 0
  let kept = 0
  let keepFailed: string | null = null
  let over = ""
  // What failed last time, until it works again: the census is tried again each minute until it
  // does, what each work holds every ten.
  let censusFailed: string | null = null
  let worksFailed: string | null = null
  // periodic: free space sampled each minute for its trend, the census every six hours and what
  // each work holds every ten minutes; a measure over time, not a look for a change.
  for (;;) {
    const now = Date.now()
    look.sample(now, free())
    if (look.censusDue(now)) {
      const facts = yield* Effect.result(task(async () => await exclusive(takeCensus)))
      censusFailed = facts._tag === "Failure" ? `census: ${said(facts.failure)}` : null
      if (facts._tag === "Success") {
        yield* emit(DiskUse.make({ machine, ...facts.success }))
        const w = look.warning(machine, now, free())
        if (w !== null) {
          yield* emit(DiskLow.make(w))
        }
      }
    }
    if (now - counted >= 10 * MINUTE) {
      counted = now
      const done = yield* Effect.result(
        task(async () => await exclusive(async () => await byWork(await scan()))),
      )
      worksFailed = done._tag === "Failure" ? `by work: ${said(done.failure)}` : null
      if (done._tag === "Success") {
        works = done.success
        const overBudget = works
          .filter((w) => w.overBudget)
          .map((w) => ({ worktree: w.worktree, gb: w.gb, running: w.running }))
        const key = overBudget.map((w) => w.worktree).join("\n")
        if (key !== over) {
          over = key
          yield* emit(DiskByWork.make({ machine, overBudget }))
        }
      }
      const holds = yield* Effect.result(
        task(async () => await exclusive(async () => await workHolds(await scan()))),
      )
      if (holds._tag === "Success") {
        yield* tellOverBudget(holds.success, emit)
      }
    }
    if (now - kept >= (free() < TIGHT ? 30 * MINUTE : 6 * HOUR)) {
      kept = now
      const done = yield* Effect.result(task(async () => await exclusive(keep)))
      keepFailed =
        done._tag === "Failure"
          ? `keep: ${said(done.failure)}`
          : done.success.offloadFailed.length > 0
            ? `offload: ${done.success.offloadFailed.slice(0, 3).join("; ")}`
            : null
      if (
        done._tag === "Success" &&
        (done.success.freedGb > 0 || done.success.folders.length > 0)
      ) {
        const { offloadFailed: _, ...kept } = done.success
        yield* emit(DiskKept.make(kept))
      }
    }
    const failed = [censusFailed, worksFailed, keepFailed].filter((f) => f !== null)
    yield* diskLooked(failed.length === 0 ? null : failed.join(", "))
    yield* Effect.sleep("1 minute")
  }
})

export const diskTool = tool(
  "disk",
  {
    description:
      "What holds this Mac's disk: each tool cache, the build folders, simulators, toolchains and models, with what each grew by over three days (counting what make_room cleared), how fast free space is falling and in how many days it'll be low; and each piece of work's (git worktree's) build folders against its 8 GB budget. From the census every six hours; `fresh` takes one now.",
    readOnly: true,
    input: Schema.Struct({ fresh: Schema.optionalKey(Schema.Boolean) }),
  },
  (input) =>
    task(async () => {
      const facts = input.fresh === true || latest === null ? await exclusive(takeCensus) : latest
      return { machine, ...facts, works }
    }),
)

export const makeRoomTool = tool(
  "make_room",
  {
    description:
      "Free disk space on this Mac now, before a build or a download: tool caches, then build folders nothing has built in for half an hour and nothing works in, oldest first, until `gb` are free (40 by default). Says what it freed and the biggest build folders left.",
    input: Schema.Struct({ gb: Schema.optionalKey(Schema.Finite) }),
  },
  (input) =>
    task(async () => {
      const done = await exclusive(
        async () => await makeRoom(input.gb === undefined ? undefined : input.gb * GB),
      )
      look.cleared(Date.now(), byHolder(done.cleared))
      return {
        ...sweptOf(done.cleared),
        beforeGb: gb(done.before),
        wantedGb: gb(done.target),
        left: done.held,
      }
    }),
)

export const diskEvents = [DiskUse, DiskLow, DiskByWork, DiskKept, WorkOverBudget]
