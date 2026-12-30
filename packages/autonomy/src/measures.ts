// Measures: what reflection can't count by reading, counted by code from the brain, each for the
// last day beside the day before. Hand-work repeated across turns (tools, sites, shell command
// families, runs of steps), the slowest and failing tools, the core's stalls and extensions in
// trouble, cost by space and by day, and the agent's words revised after they were said and the
// user's asked again; and speed, what everyone waits on, each against its own recent past: a
// deploy's downtime, its hosts' relink and its first turn, turns' start, and cut turns carried on.
// Speed that jumps and stays up is a regression (`regressions`), raised as trouble that starts a
// task to fix it (core/measure.ts). The user, Nov 18: agents must be very aware of time and
// resources and want things faster; Dec 1, after deploys went from ~9 s down to ~60 s for three
// days and cut turns stopped carrying on, both unnoticed: "I should never have to catch this kind
// of stuff on my own." A second or more of reading on a busy brain, so the core runs it in a child
// (`switch measure`, core/measure.ts), never on its thread.
import type { Database } from "bun:sqlite"
import { spentByAccount } from "@switch/agent"
import { allSpaces, seqAt, saidSql } from "@switch/brain"

import { HELD } from "./hooks.ts"
import { field, jsonOf, text } from "./json.ts"
import { repeats } from "./said.ts"
import { SENSED } from "./surprise.ts"

const DAY = 24 * 3600 * 1000

const usd = (n: number) => `$${n.toFixed(2)}`
const clip = (s: string, n: number) => {
  const flat = s.replaceAll(/\s+/gu, " ").trim()
  return flat.length > n ? `${flat.slice(0, n)}…` : flat
}
const secs = (ms: number) => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`
const pct = (n: number, of: number) => `${Math.round((100 * n) / Math.max(1, of))}%`

/** The value at fraction `q` of sorted numbers. */
const quantile = (sorted: readonly number[], q: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0

/** The last day and the day before: where each starts in the log, and now. */
interface Days {
  readonly before: number
  readonly from: number
  readonly now: number
}

const inDay = (seq: number, d: Days) => (seq >= d.from ? "now" : "before")

/**
 * A shell command's family: its first command past `cd`s and assignments, and its verb. A `date`
 * before other commands stamps them, no call of its own (Dec 21: 496 of 500 `date` calls were that).
 */
const family = (command: string) => {
  const steps = command
    .split(/&&|\|\||[;|\n]/u)
    .map((s) => s.trim())
    .filter((s) => s !== "" && !/^(?:cd|export|set|source)\b/u.test(s) && !/^\w+=\S*$/u.test(s))
  const first = steps.find((s) => !/^date\b/u.test(s)) ?? steps[0] ?? ""
  const words = first.split(/\s+/u).filter((w) => !/^\w+=/u.test(w))
  const head = (words[0] ?? "").split("/").at(-1) ?? ""
  const verb = words[1] ?? ""
  return /^[a-z][a-z-]*$/u.test(verb) ? `${head} ${verb}` : head
}

/** The site a browser call works on: a URL it names, else its session's last. */
const hostOf = (args: unknown) => {
  const steps = field(args, "steps")
  const urls = [
    field(args, "url"),
    ...(Array.isArray(steps) ? steps.map((s) => field(s, "url")) : []),
  ]
  for (const u of urls) {
    if (typeof u === "string" && URL.canParse(u)) {
      return new URL(u).host
    }
  }
  return ""
}

interface Call {
  readonly seq: number
  readonly time: number
  readonly turn: string
  readonly id: string
  /** The tool as its extension names it. */
  readonly tool: string
  /** The kind of hand-work: the tool, a shell's command family, a browser's site. */
  readonly kind: string
  /** The agent's own moves, not hand-work: saying, waiting, expecting, delegating. */
  readonly move: boolean
  readonly input: string
}

/** Each tool call of both days, in order, with its kind of hand-work. */
const callsOf = (db: Database, d: Days) => {
  const sessions = new Map<string, string>()
  return db
    .query<
      {
        seq: number
        time: number
        turn: string | null
        id: string | null
        name: string | null
        inner: string | null
        command: string | null
        args: string | null
        shown: string | null
      },
      [number]
    >(
      `SELECT seq, time, json_extract(payload, '$.turn') AS turn, json_extract(payload, '$.id') AS id,
         json_extract(payload, '$.name') AS name, json_extract(payload, '$.input.name') AS inner,
         json_extract(payload, '$.input.command') AS command,
         json_extract(payload, '$.input.arguments') AS args,
         substr(json_extract(payload, '$.input'), 1, 200) AS shown
       FROM events WHERE type = 'turn.tool' AND seq >= ? ORDER BY seq`,
    )
    .all(d.before)
    .map((r): Call => {
      // Through the apps server, the tool is the one it calls.
      const tool = (
        r.inner !== null && r.name === "mcp__apps__call_tool" ? r.inner : (r.name ?? "")
      ).replace(/^mcp__[\w-]+?__/u, "")
      const args = jsonOf(r.args ?? "")
      const command = r.command ?? text(field(args, "command"))
      let kind = tool
      if (command !== "") {
        kind = `${tool}: ${family(command)}`
      } else if (tool === "browser_act") {
        const session = text(field(args, "session"))
        const host = hostOf(args) || (sessions.get(session) ?? "")
        sessions.set(session, host)
        kind = host === "" ? tool : `${tool}: ${host}`
      }
      return {
        seq: r.seq,
        time: r.time,
        turn: r.turn ?? "",
        id: r.id ?? "",
        tool,
        kind,
        move: tool.startsWith("autonomy_") || (r.name ?? "").startsWith("mcp__switch__"),
        input: command === "" ? (r.args ?? r.shown ?? "") : command,
      }
    })
}

/** Reading and editing files and text: how any work is done, not a flow of its own. */
const FILE_WORK = new Set(["Read", "Write", "Edit", "MultiEdit", "Grep", "Glob", "NotebookEdit"])
const SHELL_FILE_WORK = new Set(
  "cat sed grep rg ls head tail find echo printf mkdir rm cp mv wc sort uniq cut awk diff touch sleep python python3 jq".split(
    " ",
  ),
)
const isFileWork = (c: Call) =>
  FILE_WORK.has(c.kind) || SHELL_FILE_WORK.has(c.kind.slice(c.tool.length + 2).split(" ")[0] ?? "")

/** Kinds of hand-work by calls and turns, and the runs of steps repeated across turns. */
const repeated = (calls: readonly Call[], d: Days) => {
  const kinds = new Map<
    string,
    { now: number; before: number; turns: Set<string>; examples: string[] }
  >()
  const byTurn = new Map<string, string[]>()
  const files = { now: 0, before: 0 }
  for (const c of calls) {
    if (c.move) {
      continue
    }
    if (isFileWork(c)) {
      files[inDay(c.seq, d)] += 1
      continue
    }
    const k = kinds.get(c.kind) ?? { now: 0, before: 0, turns: new Set(), examples: [] }
    if (inDay(c.seq, d) === "now") {
      k.now += 1
      k.turns.add(c.turn)
      if (k.examples.length < 2 && c.input !== "") {
        k.examples.push(clip(c.input, 100))
      }
      // A turn's steps, a step done again at once counted once.
      const steps = byTurn.get(c.turn) ?? []
      if (steps.at(-1) !== c.kind) {
        steps.push(c.kind)
      }
      byTurn.set(c.turn, steps)
    } else {
      k.before += 1
    }
    kinds.set(c.kind, k)
  }
  const top = [...kinds]
    .filter(([, k]) => k.turns.size >= 3)
    .toSorted((a, b) => b[1].now - a[1].now)
    .slice(0, 20)
    .map(
      ([kind, k]) =>
        `- ${kind}: ${k.now} calls in ${k.turns.size} turns (${k.before})${k.examples.length === 0 ? "" : `: ${k.examples.join(" | ")}`}`,
    )
  top.push(`- reading and editing files and text, all told: ${files.now} calls (${files.before})`)
  // Runs of three to five different steps, by the turns that took them: going back and forth
  // between two is no flow.
  const runs = new Map<string, { steps: number; turns: Set<string> }>()
  for (const [turn, steps] of byTurn) {
    for (let n = 3; n <= 5; n += 1) {
      for (let i = 0; i + n <= steps.length; i += 1) {
        const taken = steps.slice(i, i + n)
        if (new Set(taken).size < n) {
          continue
        }
        const run = ` → ${taken.join(" → ")} → `
        const r = runs.get(run) ?? { steps: n, turns: new Set() }
        r.turns.add(turn)
        runs.set(run, r)
      }
    }
  }
  const often = [...runs]
    .filter(([, r]) => r.turns.size >= 3)
    .toSorted((a, b) => b[1].turns.size * b[1].steps - a[1].turns.size * a[1].steps)
    .slice(0, 200)
  const sequences = often
    // A run inside a longer one taken as often is that one.
    .filter(
      ([run, r]) =>
        !often.some(
          ([other, o]) => other !== run && other.includes(run) && o.turns.size >= r.turns.size,
        ),
    )
    .slice(0, 10)
    .map(([run, r]) => `- ${run.slice(3, -3)}: ${r.turns.size} turns`)
  return { top, sequences }
}

/**
 * Per tool: calls, latency to its result, errors; the slowest and the failing. A call held for a
 * memory (hooks.ts) never ran, so it's no failure: it's counted apart.
 */
const tools = (db: Database, calls: readonly Call[], d: Days) => {
  const results = new Map(
    db
      .query<
        { time: number; id: string | null; error: string | null; held: number | null },
        [string, number]
      >(
        `SELECT time, json_extract(payload, '$.id') AS id,
           CASE WHEN json_extract(payload, '$.error') = 1
             THEN substr(json_extract(payload, '$.output'), 1, 300) END AS error,
           CASE WHEN json_extract(payload, '$.error') = 1
             THEN instr(json_extract(payload, '$.output'), ?) > 0 END AS held
         FROM events WHERE type = 'turn.result' AND seq >= ?`,
      )
      .all(HELD, d.before)
      .map((r) => [r.id ?? "", r]),
  )
  const of = new Map<
    string,
    Record<"now" | "before", { ms: number[]; errors: number; held: number }> & { last: string }
  >()
  for (const c of calls) {
    const r = results.get(c.id)
    if (r === undefined) {
      continue
    }
    const t = of.get(c.tool) ?? {
      now: { ms: [], errors: 0, held: 0 },
      before: { ms: [], errors: 0, held: 0 },
      last: "",
    }
    const day = t[inDay(c.seq, d)]
    if (r.held === 1) {
      day.held += 1
      of.set(c.tool, t)
      continue
    }
    day.ms.push(r.time - c.time)
    if (r.error !== null) {
      day.errors += 1
      t.last = r.error
    }
    of.set(c.tool, t)
  }
  const stats = [...of].map(([tool, t]) => {
    const now = t.now.ms.toSorted((a, b) => a - b)
    const before = t.before.ms.toSorted((a, b) => a - b)
    return {
      tool,
      n: now.length,
      p50: quantile(now, 0.5),
      p90: quantile(now, 0.9),
      errors: t.now.errors,
      held: t.now.held,
      heldBefore: t.before.held,
      last: t.last,
      was:
        before.length === 0
          ? "none"
          : `${secs(quantile(before, 0.5))}, ${pct(t.before.errors, before.length)} failed of ${before.length}`,
    }
  })
  const slow = stats
    .filter((s) => s.n >= 5)
    .toSorted((a, b) => b.p50 - a.p50)
    .slice(0, 10)
    .map((s) => `- ${s.tool}: median ${secs(s.p50)}, p90 ${secs(s.p90)}, ${s.n} calls (${s.was})`)
  const failing = stats
    .filter((s) => s.errors >= 3)
    .toSorted((a, b) => b.errors - a.errors)
    .slice(0, 10)
    .map(
      (s) =>
        `- ${s.tool}: ${s.errors} of ${s.n} failed, ${pct(s.errors, s.n)} (${s.was}), last: ${clip(s.last, 120)}`,
    )
  const held = stats
    .filter((s) => s.held >= 3)
    .toSorted((a, b) => b.held - a.held)
    .slice(0, 10)
    .map(
      (s) => `- ${s.tool}: ${s.held} held beside ${s.n} run (${s.heldBefore} held the day before)`,
    )
  return { slow, failing, held }
}

/** The core's stalls, extensions' trouble raised, and their runs that ended by themselves. */
const health = (db: Database, d: Days) => {
  const stalls = db
    .query<{ day: string; n: number; ms: number | null; most: number | null }, [number, number]>(
      `SELECT CASE WHEN seq >= ?2 THEN 'now' ELSE 'before' END AS day, count(*) AS n,
         sum(json_extract(payload, '$.ms')) AS ms, max(json_extract(payload, '$.ms')) AS most
       FROM events WHERE type = 'core.stalled' AND seq >= ?1 GROUP BY day`,
    )
    .all(d.before, d.from)
  const at = (day: string) => stalls.find((s) => s.day === day)
  const now = at("now")
  const before = at("before")
  const core = `- ${now?.n ?? 0} stalls of the core's thread over a second, ${secs(now?.ms ?? 0)} in all, the longest ${secs(now?.most ?? 0)} (${before?.n ?? 0}, ${secs(before?.ms ?? 0)})`
  const raised = db
    .query<{ seq: number; id: string; text: string }, [number]>(
      `SELECT seq, json_extract(payload, '$.id') AS id, json_extract(payload, '$.text') AS text
       FROM events WHERE type = 'surprise.raised' AND seq >= ?`,
    )
    .all(d.before)
    .filter((r) => SENSED.some((p) => r.id.startsWith(p)))
  const troubles = new Map<string, { now: number; before: number; text: string }>()
  for (const r of raised) {
    const t = troubles.get(r.id) ?? { now: 0, before: 0, text: "" }
    t[inDay(r.seq, d)] += 1
    t.text = r.text
    troubles.set(r.id, t)
  }
  const trouble = [...troubles]
    .filter(([, t]) => t.now > 0)
    .toSorted((a, b) => b[1].now - a[1].now)
    .slice(0, 12)
    .map(([id, t]) => `- ${id}: raised ${t.now}× (${t.before}): ${clip(t.text, 140)}`)
  const downs = db
    .query<{ extension: string; now: number; before: number; why: string }, [number, number]>(
      // The bare reason is the latest down's, beside max(seq).
      `SELECT json_extract(payload, '$.extension') AS extension, sum(seq >= ?2) AS now,
         sum(seq < ?2) AS before, json_extract(payload, '$.reason') AS why, max(seq) AS last
       FROM events WHERE type = 'extension.down' AND seq >= ?1
         AND coalesce(json_extract(payload, '$.reason'), '') NOT IN ('Stopped', 'host gone')
       GROUP BY extension HAVING now > 0 ORDER BY now DESC LIMIT 10`,
    )
    .all(d.before, d.from)
    .map(
      (r) => `- ${r.extension}: down by itself ${r.now}× (${r.before}), last: ${clip(r.why, 80)}`,
    )
  return [core, ...trouble, ...downs]
}

/** Turns' cost by space, and by day for a week. */
const cost = (db: Database, d: Days) => {
  const names = new Map<string, string>(allSpaces(db).map((s) => [s.id, s.name]))
  const spaces = db
    .query<{ space: string; now: number; before: number }, [number, number]>(
      `SELECT coalesce(s.home, p.home, substr(e.thread, 1, instr(e.thread || '-', '-')) || '* threads') AS space,
         sum(CASE WHEN e.seq >= ?2 THEN e.cost ELSE 0 END) AS now,
         sum(CASE WHEN e.seq < ?2 THEN e.cost ELSE 0 END) AS before
       FROM (SELECT seq, json_extract(payload, '$.thread') AS thread,
               coalesce(json_extract(payload, '$.costUsd'), 0) AS cost
             FROM events INDEXED BY events_ended_spend WHERE type = 'turn.ended' AND seq >= ?1) e
         LEFT JOIN thread_spaces s ON s.thread = e.thread
         LEFT JOIN thread_spaces p ON p.thread = s.parent
       GROUP BY space ORDER BY now DESC`,
    )
    .all(d.before, d.from)
  const total = (k: "now" | "before") => spaces.reduce((s, r) => s + r[k], 0)
  const bySpace = [
    `- all: ${usd(total("now"))} (${usd(total("before"))})`,
    ...spaces
      .slice(0, 12)
      .map((r) => `- ${names.get(r.space) ?? r.space}: ${usd(r.now)} (${usd(r.before)})`),
  ]
  const spend = db.query<{ usd: number | null; turns: number }, [number, number]>(
    `SELECT sum(json_extract(payload, '$.costUsd')) AS usd, count(*) AS turns
     FROM events INDEXED BY events_ended_spend WHERE type = 'turn.ended' AND seq >= ? AND seq < ?`,
  )
  const byDay: string[] = []
  const midnight = new Date(d.now)
  midnight.setHours(0, 0, 0, 0)
  for (let i = 0; i < 7; i += 1) {
    const start = new Date(midnight)
    start.setDate(midnight.getDate() - i)
    const end = new Date(start)
    end.setDate(start.getDate() + 1)
    const r = spend.get(seqAt(db, start.getTime()), seqAt(db, end.getTime()))
    const day = start.toLocaleDateString("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
    })
    byDay.push(`- ${day}${i === 0 ? " so far" : ""}: ${usd(r?.usd ?? 0)}, ${r?.turns ?? 0} turns`)
  }
  return { bySpace, byDay }
}

/** Turns' cost by the account each ran on (agent's `spentByAccount`). */
const costByAccount = (db: Database, d: Days) => {
  const now = spentByAccount(db, d.from)
  const before = new Map(spentByAccount(db, d.before, d.from).map((r) => [r.account, r.costUsd]))
  return now
    .slice(0, 12)
    .map(
      (r) =>
        `- ${r.account}: ${usd(r.costUsd)} (${usd(before.get(r.account) ?? 0)}), ${r.turns} turns, ${Math.round(r.output / 1000)}k out`,
    )
}

/** The user's words from a client: not the agent's, nor another agent's. */
const USER = "source NOT IN ('agent', 'peer')"

/** The agent's messages revised after they were in the chat, and the user's asked twice. */
const corrections = (db: Database, d: Days) => {
  const revised = db
    .query<{ seq: number; space: string | null; was: string }, [number]>(
      `SELECT e.seq, m.space, json_extract(e.payload, '$.was') AS was
       FROM events e LEFT JOIN messages m ON m.seq = json_extract(e.payload, '$.seq')
       WHERE e.type = 'message.revised' AND e.seq >= ?`,
    )
    .all(d.before)
  const nowRevised = revised.filter((r) => inDay(r.seq, d) === "now")
  const said = db
    .query<{ seq: number; time: number; space: string; text: string }, [number]>(
      `SELECT seq, time, space, ${saidSql("messages")} AS text FROM messages WHERE ${USER} AND seq >= ? ORDER BY seq`,
    )
    .all(seqAt(db, d.now - 3 * DAY))
  // Asked again: the same words as one of theirs in the same space within the day before.
  const again = said.filter(
    (m) =>
      m.seq >= d.before &&
      said.some(
        (e) =>
          e.seq < m.seq && e.space === m.space && m.time - e.time < DAY && repeats(m.text, e.text),
      ),
  )
  const nowAgain = again.filter((m) => inDay(m.seq, d) === "now")
  return [
    `- the agent's messages revised after they were said: ${nowRevised.length} (${revised.length - nowRevised.length})${
      nowRevised.length === 0
        ? ""
        : `: ${nowRevised
            .slice(0, 5)
            .map((r) => `${r.space ?? "?"}: ${clip(r.was, 90)}`)
            .join(" | ")}`
    }`,
    `- the user's words said again, as they said them in the day before in that space: ${nowAgain.length} (${again.length - nowAgain.length})${
      nowAgain.length === 0
        ? ""
        : `: ${nowAgain
            .slice(0, 5)
            .map((m) => `${m.space}: ${clip(m.text, 90)}`)
            .join(" | ")}`
    }`,
  ]
}

/** Deploys (`deploy.landed`, scripts/ship.sh), each as the user felt it, in seconds from the stop. */
interface Landing {
  readonly time: number
  readonly release: string
  readonly down: number
  readonly relink: number | null
  readonly firstTurn: number | null
}

/** Not a piece of work: a completion's own thread, or one migrated from Switchboard. */
const NOT_WORK =
  "(json_extract(payload, '$.thread') LIKE 'run-%' OR json_extract(payload, '$.thread') LIKE 'sb:%')"

const landings = (db: Database, since: number): Landing[] =>
  db
    .query<
      {
        time: number
        release: string
        stopped: number
        down: number
        served: number
        relinked: number | null
        paused: number | null
      },
      [number]
    >(
      `SELECT time, json_extract(payload, '$.release') AS release,
         json_extract(payload, '$.stoppedAt') AS stopped, json_extract(payload, '$.servedAt') AS served,
         json_extract(payload, '$.stoppedAt')
           + 1000 * coalesce(json_extract(payload, '$.steps.stopped'), 0) AS down,
         json_extract(payload, '$.relinkedAt') AS relinked,
         json_extract(payload, '$.paused') AS paused
       FROM events WHERE type = 'deploy.landed' AND seq >= ? ORDER BY seq`,
    )
    .all(seqAt(db, since))
    .map((r) => {
      // The first turn of a piece of work it started, carried on or not: any since the core before it
      // was down. Not since servedAt, which ship.sh's probe sees a second or so after the hosts link
      // and carry the paused turns on: those went uncounted, and a quiet night read as minutes.
      const first = db
        .query<{ at: number | null }, [number, number, number]>(
          `SELECT min(time) AS at FROM events WHERE type = 'turn.started' AND seq >= ? AND seq < ?
             AND time >= ? AND NOT ${NOT_WORK}`,
        )
        .get(seqAt(db, r.stopped), seqAt(db, r.stopped + 15 * 60_000), r.down)?.at
      return {
        time: r.time,
        release: r.release,
        down: (r.served - r.stopped) / 1000,
        relink: r.relinked === null ? null : (r.relinked - r.stopped) / 1000,
        // Only a deploy that paused turns has work waiting to carry on at once.
        firstTurn:
          first === null || first === undefined || (r.paused ?? 0) === 0
            ? null
            : (first - r.stopped) / 1000,
      }
    })

/** Each wait for a piece of work that found it idle, to its turn's start: time and seconds. */
const turnStarts = (db: Database, since: number) => {
  const rows = db
    .query<{ time: number; type: string; thread: string | null }, [number]>(
      `SELECT time, type, json_extract(payload, '$.thread') AS thread FROM events
       WHERE type IN ('thread.waiting', 'turn.started', 'turn.injected', 'turn.ended') AND seq >= ?
         AND NOT ${NOT_WORK} ORDER BY seq`,
    )
    .all(seqAt(db, since))
  const waiting = new Map<string, number>()
  const running = new Set<string>()
  const out: { time: number; s: number }[] = []
  for (const r of rows) {
    const t = r.thread ?? ""
    if (r.type === "thread.waiting") {
      if (!running.has(t) && !waiting.has(t)) {
        waiting.set(t, r.time)
      }
    } else if (r.type === "turn.started") {
      running.add(t)
      const from = waiting.get(t)
      if (from !== undefined) {
        out.push({ time: r.time, s: (r.time - from) / 1000 })
        waiting.delete(t)
      }
    } else if (r.type === "turn.injected") {
      // It joined a turn already running: no start to wait for.
      waiting.delete(t)
    } else {
      running.delete(t)
    }
  }
  return out
}

/** A cut turn not carried on within this long was dropped. */
const CARRY_MS = 15 * 60_000

/**
 * Turns cut off from outside (a deploy's pause, a restart, a move), not by the user's Stop nor a
 * usage limit (carried on once it lifts), and whether each was carried on: its work waited for or
 * started again within CARRY_MS, or was stopped or ended meanwhile.
 */
const cutTurns = (db: Database, since: number, now: number) => {
  const rows = db
    .query<
      {
        seq: number
        time: number
        type: string
        thread: string | null
        status: string | null
        result: string | null
      },
      [number]
    >(
      `SELECT seq, time, type, json_extract(payload, '$.thread') AS thread,
         json_extract(payload, '$.status') AS status, json_extract(payload, '$.result') AS result
       FROM events WHERE type IN ('turn.ended', 'turn.started', 'thread.waiting', 'thread.stopped',
         'thread.halted', 'task.ended', 'task.dropped') AND seq >= ? AND NOT ${NOT_WORK} ORDER BY seq`,
    )
    .all(seqAt(db, since))
  const after = new Map<string, number[]>()
  for (const r of rows) {
    if (r.type !== "turn.ended" && r.thread !== null) {
      after.set(r.thread, [...(after.get(r.thread) ?? []), r.time])
    }
  }
  return rows
    .filter(
      (r) =>
        r.type === "turn.ended" &&
        r.status === "interrupted" &&
        r.thread !== null &&
        r.result !== "Stopped" &&
        r.result !== "Cut off by a usage limit" &&
        r.time + CARRY_MS <= now,
    )
    .map((r) => ({
      time: r.time,
      thread: r.thread ?? "",
      carried: (after.get(r.thread ?? "") ?? []).some((t) => t >= r.time && t < r.time + CARRY_MS),
    }))
}

const median = (xs: readonly number[]) =>
  quantile(
    xs.toSorted((a, b) => a - b),
    0.5,
  )
const p25 = (xs: readonly number[]) =>
  quantile(
    xs.toSorted((a, b) => a - b),
    0.25,
  )
const p90 = (xs: readonly number[]) =>
  quantile(
    xs.toSorted((a, b) => a - b),
    0.9,
  )

const HOUR = 3600 * 1000
/** Speed's baseline: its own past week. */
const WEEK = 7 * DAY
/**
 * A deploy measure's recent run, against the deploys before it: every one of them slow. One slow
 * deploy, or a few, is a moment (a brain held by a reader at the swap: Nov 24-27, bursts of 30-160
 * s on the Mac mini); four in a row is how the core's move to a server showed (Nov 28: ~40 s, then
 * ~60 s, every deploy for three days).
 */
const RECENT_DEPLOYS = 4
const BASE_DEPLOYS = 5
/** Turns' recent stretch, against the week before it. */
const RECENT_MS = 6 * HOUR

/** Past where a recent value is a regression: twice its baseline, and more than `floor` over it. */
const over = (recent: number, base: number, floor: number) =>
  recent > Math.max(2 * base, base + floor)

export interface Regression {
  /** Its surprise's key (`regressed:`, surprise.ts TROUBLE). */
  readonly id: string
  readonly title: string
  readonly text: string
}

const deployRegression = (
  all: readonly Landing[],
  measure: "down" | "relink" | "firstTurn",
  name: string,
  what: string,
): Regression | null => {
  const series = all.flatMap((l) => {
    const v = l[measure]
    return v === null ? [] : [{ release: l.release, v }]
  })
  const recent = series.slice(-RECENT_DEPLOYS)
  const before = series.slice(0, -RECENT_DEPLOYS)
  if (recent.length < RECENT_DEPLOYS || before.length < BASE_DEPLOYS) {
    return null
  }
  const base = p25(before.map((r) => r.v))
  if (!recent.every((r) => over(r.v, base, 20))) {
    return null
  }
  return {
    id: `regressed:deploy-${measure === "firstTurn" ? "first-turn" : measure}`,
    title: `Deploys' ${name} regressed`,
    text: `Deploys' ${name} regressed: each of the last ${RECENT_DEPLOYS} took ${recent.map((r) => `${r.v.toFixed(0)} s (${r.release.slice(0, 8)})`).join(", ")} ${what}, against ${base.toFixed(0)} s before (the quarter-mark of ${before.length} deploys in the past week). Each deploy's steps are in its deploy.landed record (brain_query \`events | where type == "deploy.landed"\`) and ~/Library/Logs/switch/deploy.log on the Mac that ships. Find what slowed and fix it.`,
  }
}

/** Speed that jumped and stays up, each against its own past week, from the record as it is now. */
export const regressions = (db: Database, now: number): Regression[] => {
  const since = now - WEEK
  const deploys = landings(db, since)
  const down = deployRegression(deploys, "down", "downtime", "from the core's stop to serving")
  // A slow relink or first turn behind a slow downtime is the same regression: one task for it.
  const found: (Regression | null)[] = [
    down,
    down === null
      ? deployRegression(
          deploys,
          "relink",
          "relink",
          "from the core's stop to its last host linked again",
        )
      : null,
    down === null
      ? deployRegression(
          deploys,
          "firstTurn",
          "first turn",
          "from the core's stop to the first turn started",
        )
      : null,
  ]
  const starts = turnStarts(db, since)
  const recent = starts.filter((s) => s.time >= now - RECENT_MS).map((s) => s.s)
  const before = starts.filter((s) => s.time < now - RECENT_MS).map((s) => s.s)
  if (recent.length >= 20 && before.length >= 100 && over(p90(recent), p90(before), 10)) {
    found.push({
      id: "regressed:turn-start",
      title: "Turns' start regressed",
      text: `Turns' start regressed: the slowest tenth of the last 6 hours' ${recent.length} turns took over ${p90(recent).toFixed(1)} s from their work waiting to the turn's start (median ${median(recent).toFixed(1)} s), against ${p90(before).toFixed(1)} s in the week before (median ${median(before).toFixed(1)} s). Find where the time goes (thread.waiting to turn.started, by host) and fix it.`,
    })
  }
  const cuts = cutTurns(db, since, now)
  const recentCuts = cuts.filter((c) => c.time >= now - RECENT_MS - CARRY_MS)
  const beforeCuts = cuts.filter((c) => c.time < now - RECENT_MS - CARRY_MS)
  const dropped = recentCuts.filter((c) => !c.carried)
  const share = dropped.length / Math.max(1, recentCuts.length)
  const was = beforeCuts.filter((c) => !c.carried).length / Math.max(1, beforeCuts.length)
  if (dropped.length >= 2 && share > Math.max(2 * was, 0.05)) {
    found.push({
      id: "regressed:carry-on",
      title: "Cut turns stopped carrying on",
      text: `Cut turns stopped carrying on: ${dropped.length} of the ${recentCuts.length} turns cut off in the last 6 hours (by a deploy's pause or a restart) weren't carried on within 15 minutes, against ${(100 * was).toFixed(1)}% in the week before: ${[...new Set(dropped.map((c) => c.thread))].slice(0, 8).join(", ")}. Their work is stalled with no word: carry each on, then find why the carry-on didn't happen (packages/agent/src/sessions.ts) and fix it.`,
    })
  }
  return found.filter((r) => r !== null)
}

/** Unsaved work left this long on a machine is trouble. */
const UNSAVED_MS = DAY
/** A machine's repositories as read within this long; an older reading is a machine gone quiet. */
const REPOS_FRESH_MS = 3 * DAY
const KINDS: Record<string, string> = {
  uncommitted: "uncommitted changes",
  unpushed: "commits on no remote",
  "no-remote": "no remote at all",
  stash: "stashes on no remote",
  "merged-worktree": "a worktree whose work merged, left over",
}

interface RepoIssue {
  readonly kind: string
  readonly detail: string
  readonly since: number
}

/** Each machine's newest reading of its repositories (an extension's `<name>.repos`). */
const reposRead = (db: Database, now: number) => {
  const rows = db
    .query<{ machine: string | null; payload: string }, [number]>(
      `SELECT json_extract(payload, '$.machine') AS machine, payload
       FROM events WHERE type LIKE '%.repos' AND seq >= ? ORDER BY seq`,
    )
    .all(seqAt(db, now - REPOS_FRESH_MS))
  const latest = new Map<string, unknown>()
  for (const r of rows) {
    if (r.machine !== null) {
      latest.set(r.machine, field(jsonOf(r.payload), "repos"))
    }
  }
  return [...latest].map(([machine, repos]) => ({
    machine,
    repos: (Array.isArray(repos) ? repos : []).flatMap((r: unknown) => {
      const at = text(field(r, "path"))
      const issues = field(r, "issues")
      return at === "" || !Array.isArray(issues)
        ? []
        : [
            {
              path: at,
              issues: issues.map((i: unknown): RepoIssue => ({
                kind: text(field(i, "kind")),
                detail: text(field(i, "detail")),
                since: Number(field(i, "since") ?? 0),
              })),
            },
          ]
    }),
  }))
}

const ago = (ms: number) => {
  const h = ms / 3_600_000
  return h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} days`
}

/**
 * Work left unsaved on a machine past a day (uncommitted, unpushed, stashed, no remote, a merged
 * worktree left over), one trouble per machine, `unsaved:<machine>`: it wakes a task to save it,
 * never the user. It closes once a reading finds none past a day there.
 */
export const unsaved = (db: Database, now: number): Regression[] =>
  reposRead(db, now).flatMap(({ machine, repos }) => {
    const old = repos.flatMap((r) =>
      r.issues
        .filter((i) => i.since > 0 && now - i.since >= UNSAVED_MS)
        .map(
          (i) =>
            `- ${r.path}: ${KINDS[i.kind] ?? i.kind}, ${i.detail}, untouched ${ago(now - i.since)}`,
        ),
    )
    if (old.length === 0) {
      return []
    }
    return [
      {
        id: `unsaved:${machine}`,
        title: `Unsaved work on ${machine}`,
        text: `Work left unsaved on ${machine} for over a day (${old.length}):\n${old.slice(0, 60).join("\n")}${old.length > 60 ? `\n…and ${old.length - 60} more` : ""}\n\nSave each, on ${machine}: first see whose it is (a task still running on it is left alone, or steered to commit). Finished work: commit it to its branch and push (never force, never a secret: check the diff, gitleaks). A repository with no remote: a private GitHub repo, pushed. Never push work to a public repository: what a public one of the user's holds goes to a private companion repo (\`<name>-wip\`, remote \`wip\`). Work you can't place, or someone's own checkout you shouldn't touch: snapshot it without touching the tree (a temporary index, \`git add -A\`, \`write-tree\`, \`commit-tree -p HEAD\`), push it as wip/${machine}/<name>, and keep it as \`refs/worktree/switch-saved\`, which counts as saved until the tree changes. Stashes: push a commit whose parents are the stashes. A merged worktree: \`git worktree remove\` and its branch. A repository that is no one's work to save (an archive copy, someone else's public repo): \`git config switch.keep "<why>"\`. It closes by itself within the hour once the machine reads clean.`,
      },
    ]
  })

/** Unsaved work per machine, for a look: how many repositories, and the oldest. */
const repoHealth = (db: Database, now: number) =>
  reposRead(db, now).map(({ machine, repos }) => {
    const all = repos.flatMap((r) => r.issues)
    const old = all.filter((i) => i.since > 0 && now - i.since >= UNSAVED_MS)
    return `- ${machine}: ${repos.length} repositories with unsaved work, ${old.length} of their issues past a day`
  })

const lost = (cs: readonly { carried: boolean }[]) => cs.filter((c) => !c.carried).length

/** Speed over the last day and the day before: deploys, turns' start, cut turns carried on. */
const speed = (db: Database, d: Days) => {
  const deploys = landings(db, d.now - 2 * DAY)
  const nowDeploys = deploys.filter((l) => l.time >= d.now - DAY)
  const beforeDeploys = deploys.filter((l) => l.time < d.now - DAY)
  const line = (name: string, f: (l: Landing) => number | null) => {
    const at = (ls: readonly Landing[]) =>
      ls.flatMap((l) => {
        const v = f(l)
        return v === null ? [] : [v]
      })
    const now = at(nowDeploys)
    const before = at(beforeDeploys)
    return `- deploys' ${name}, median: ${now.length === 0 ? "none" : secs(1000 * median(now))} of ${now.length} (${before.length === 0 ? "none" : secs(1000 * median(before))} of ${before.length})`
  }
  const starts = turnStarts(db, d.now - 2 * DAY)
  const nowStarts = starts.filter((s) => s.time >= d.now - DAY).map((s) => s.s)
  const beforeStarts = starts.filter((s) => s.time < d.now - DAY).map((s) => s.s)
  const cuts = cutTurns(db, d.now - 2 * DAY, d.now)
  const nowCuts = cuts.filter((c) => c.time >= d.now - DAY)
  const beforeCuts = cuts.filter((c) => c.time < d.now - DAY)
  return [
    line("downtime (stop to serving)", (l) => l.down),
    line("relink (stop to every host back)", (l) => l.relink),
    line("first turn (stop to a turn started)", (l) => l.firstTurn),
    `- turns' start (work waiting to its turn), median and slowest tenth: ${secs(1000 * median(nowStarts))}, ${secs(1000 * p90(nowStarts))} of ${nowStarts.length} (${secs(1000 * median(beforeStarts))}, ${secs(1000 * p90(beforeStarts))} of ${beforeStarts.length})`,
    `- turns cut off (a deploy's pause, a restart) and never carried on: ${lost(nowCuts)} of ${nowCuts.length} (${lost(beforeCuts)} of ${beforeCuts.length})`,
  ]
}

const section = (title: string, rows: readonly string[]) =>
  rows.length === 0 ? "" : `${title}:\n${rows.join("\n")}`

/** Every measure as text for a look: the last 24 hours, the 24 before in brackets. */
export const measures = (db: Database, now: number) => {
  const d: Days = {
    before: seqAt(db, now - 2 * DAY),
    from: seqAt(db, now - DAY),
    now,
  }
  const calls = callsOf(db, d)
  const work = repeated(calls, d)
  const slow = tools(db, calls, d)
  const spent = cost(db, d)
  return [
    "Measured by code over the last 24 hours; the 24 before in brackets.",
    section("Hand-work by kind (tool, shell command family, browser site)", work.top),
    section("Runs of steps repeated across turns", work.sequences),
    section("Slowest tools, call to result", slow.slow),
    section("Failing tools", slow.failing),
    section("Calls held once for a memory, not failures", slow.held),
    section("Health", health(db, d)),
    section("Speed", speed(db, d)),
    section("Unsaved work (uncommitted, unpushed, stashed) on each machine", repoHealth(db, now)),
    section("Turns' cost by space", spent.bySpace),
    section("Turns' cost by day", spent.byDay),
    section("Turns' cost by account", costByAccount(db, d)),
    section("Corrections and repeats", corrections(db, d)),
  ]
    .filter((s) => s !== "")
    .join("\n\n")
}
