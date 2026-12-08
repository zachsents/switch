// The approach check: Switchboard's "is this the best way?" kernel, now reading what running work
// does rather than when its turns start. Code counts the signs that an approach is wrong as each
// step lands (the same script run slow again and again, throwaway scripts piling up, memory stops,
// the user's corrections repeating, a very long loop), and when a new one shows, a small model reads
// them against what the work set out to do and either writes one concrete question or suggestion
// (optimize the slow step, use a tool that exists, change the method) or lets it be. What it writes
// joins the work's running turn at its next step, as bearing's notices do: at most once an hour and
// three times a piece of work, and never twice for the same sign.
// On Nov 30 a mesh build that took 70 s ran dozens of times across five tasks, beside ~100 one-off
// scripts and five memory stops, and the wake rule it replaces, which read only turns starting, saw
// none of it. It also counts what Nov 20's waste-watch (60bb7eb1, removed in dc7ebee1) did: the same
// call made again and again (polling), one call in flight for half an hour, and a turn done talking
// but held open by something it left running.
// Its first day (Dec 1) steered ~80 times: the PIP builds well, but a space's whole day read as one
// piece of work (every message a "correction", its first ever message the goal), each turn read
// afresh with its caps reset, calls a restart had cut counted as in flight for hours, and a reaction
// or a click repeated as polling. A space is now read from its latest message, a work's caps hold
// across its turns, and only a call the work hasn't moved past is in flight.
import type { Database } from "bun:sqlite"
import { waitingEvent } from "@switch/agent"
import { Brain, defineRead, seqAt, ThreadId } from "@switch/brain"
import { Models } from "@switch/models"
import { Effect } from "effect"

import { field, jsonOf, text } from "./json.ts"
import { oneLine } from "./ponder.ts"

/** How often it looks. */
const EVERY_MS = 60_000
/** How far back it reads a piece of work it hasn't read yet. */
const BACK_MS = 12 * 3_600_000
/** A step this long is slow, whatever it does; the model says whether it's slow for what it does. */
const SLOW_MS = 30_000
const VERY_SLOW_MS = 60_000
const ONE_OFFS = 25
const MEMORY_STOPS = 2
const CORRECTIONS = 5
const LONG = 300
/** Polling: the same call this many times within POLL_MS. */
const POLLS = 4
const POLL_MS = 15 * 60_000
/** A call in flight this long; a turn done talking but held open this long. */
const FLYING_MS = 30 * 60_000
const HELD_MS = 5 * 60_000
/** Between two looks by the model at one piece of work, and between two steers. */
const ASK_GAP_MS = 10 * 60_000
const STEER_GAP_MS = 60 * 60_000
const STEERS = 3
/** What its steers open with, by which a restart knows them. */
export const MARK = "Approach check:"

/** A script a command runs: a runner and its flags, or `./`, then the script. */
const RUN =
  /(?:\b(?:python3?|[\w-]*python|bash|sh|zsh|node|bun|deno|ruby|julia|openscad|tsx|uv run)(?:\s+-[-\w]+(?:[ =][\w.-]+)?)*\s+|(?:^|[\s;&(])\.\/)(?<script>[\w./-]+\.(?:py|sh|js|ts|mjs|rb|jl|scad))\b/gu
/** A script written to run once: piped in, inline, or written out by a heredoc. */
const THROWAWAY =
  /\b(?:python3?|[\w-]*python) -(?:c)?\s|\bnode -e\s|cat >\s*\S+\.(?:py|sh|js|ts|mjs)\s*<</u
const SCRIPT_FILE = /(?:^|\/)(?:tmp|private\/tmp)\/.*\.(?:py|sh|js|ts|mjs)$/u
/**
 * A process stopped for its memory, in the words the guard and the runaway stopper use, or Python's
 * MemoryError. Not any "killed at 8 GB": an agent's notes and reports quote other work's stops.
 */
const MEMORY =
  /\bstopped the [^\n]{1,60}? at \d+(?:\.\d+)? GB: past the|\boutgrew [^\n]{1,40}?'s memory, stopped at|\bMemoryError\b/u
/** Tools that wait or are the agent's own moves, which aren't steps of an approach. */
const NOT_A_STEP = /^(?:autonomy_|task_|delegate_)|wait|sleep|monitor/iu
/** A call this much older than the work's next one was cut or left behind, not waited on. */
const PASSED_MS = 60_000
/** How long a piece of work that stopped running is remembered, with its caps. */
const KEEP_MS = 24 * 3_600_000

/** A count's doubling, so a sign that keeps growing is looked at again (3, then 4, 8, 16…). */
const twice = (n: number) => String(Math.floor(Math.log2(Math.max(1, n))))

/** A step's key: a script by its name with its version numbers as one (build_v3, build_v4). */
const keyOf = (script: string) => (script.split("/").at(-1) ?? script).replaceAll(/\d+/gu, "#")

interface Row {
  readonly seq: number
  readonly time: number
  readonly kind: string
  readonly id: string | null
  readonly name: string | null
  readonly inner: string | null
  readonly command: string | null
  readonly path: string | null
  /** Its input, for telling one call from another. */
  readonly input: string | null
  readonly said: string | null
}

interface Step {
  runs: number
  slow: number[]
  shown: string[]
}

/** What one piece of work did, counted as it lands. */
export interface Watch {
  /** A space: a conversation, read from its latest message, whose messages are each a new ask. */
  space: boolean
  /** When it was last seen running. */
  last: number
  through: number
  started: number
  tools: number
  steps: Map<string, Step>
  open: Map<string, { keys: readonly string[]; time: number; shown: string }>
  /** Every call without its result yet, and each call's latest times by what it calls with. */
  flying: Map<string, { time: number; shown: string }>
  calls: Map<string, number[]>
  /** When it last said something with nothing in flight after it: 0 once a call follows. */
  spoke: number
  /** What it said last, which may say what it waits on. */
  spokeText: string
  oneOffs: Set<string>
  oneOffShown: string[]
  memory: string[]
  memoryStops: number
  corrections: string[]
  users: number
  /** The signs it has looked at, and its steers. */
  asked: Set<string>
  /** Its own steer was read again: what's there now was looked at. */
  seen: boolean
  askedAt: number
  steers: number
  steeredAt: number
}

export const newWatch = (space = false): Watch => ({
  space,
  last: 0,
  through: 0,
  started: 0,
  tools: 0,
  steps: new Map(),
  open: new Map(),
  flying: new Map(),
  calls: new Map(),
  spoke: 0,
  spokeText: "",
  oneOffs: new Set(),
  oneOffShown: [],
  memory: [],
  memoryStops: 0,
  corrections: [],
  users: 0,
  asked: new Set(),
  seen: false,
  askedAt: 0,
  steers: 0,
  steeredAt: 0,
})

const keep = (list: string[], s: string, n: number) => {
  list.push(s)
  if (list.length > n) {
    list.shift()
  }
}

const FILE_TOOLS = new Set(["Read", "Write", "Edit", "MultiEdit", "Grep", "Glob"])

/** A script written to run once, counted once. */
const oneOff = (w: Watch, tool: string, command: string, path: string) => {
  if (!THROWAWAY.test(command) && !(tool === "Write" && SCRIPT_FILE.test(path))) {
    return
  }
  const one = command === "" ? path : command.slice(0, 400)
  if (!w.oneOffs.has(one)) {
    w.oneOffs.add(one)
    keep(w.oneOffShown, oneLine(one, 160), 3)
  }
}

/** A call in flight, and its time among the same calls: its command with numbers blurred, or its input. */
const inFlight = (w: Watch, r: Row, tool: string, command: string) => {
  w.spoke = 0
  for (const [id, call] of w.flying) {
    if (r.time - call.time > PASSED_MS) {
      w.flying.delete(id)
    }
  }
  if (r.id !== null) {
    w.flying.set(r.id, { time: r.time, shown: oneLine(command === "" ? tool : command, 200) })
  }
  // The agent's moves in the conversation (brain_react, say) repeat without polling.
  if (FILE_TOOLS.has(tool) || tool.startsWith("brain_")) {
    return
  }
  const sig = `${tool} ${(command === "" ? (r.input ?? "") : command).replaceAll(/\s+/gu, " ").trim()}`
  w.calls.set(sig, [...(w.calls.get(sig) ?? []), r.time].slice(-POLLS))
}

/** A tool call: a step under the keys of what it runs, a throwaway script, or neither. */
const takeTool = (w: Watch, r: Row) => {
  const tool = (
    r.name === "mcp__apps__call_tool" && r.inner !== null ? r.inner : (r.name ?? "")
  ).replace(/^mcp__[\w-]+?__/u, "")
  if (NOT_A_STEP.test(tool) || (r.name ?? "").startsWith("mcp__switch__")) {
    return
  }
  w.tools += 1
  const command = r.command ?? ""
  inFlight(w, r, tool, command)
  oneOff(w, tool, command, r.path ?? "")
  let keys: string[] = []
  if (command !== "") {
    keys = [...new Set([...command.matchAll(RUN)].map((m) => keyOf(m.groups?.script ?? "")))]
  } else if (!FILE_TOOLS.has(tool)) {
    keys = [tool]
  }
  if (keys.length > 0 && r.id !== null) {
    w.open.set(r.id, { keys, time: r.time, shown: oneLine(command === "" ? tool : command, 300) })
  }
  for (const k of keys) {
    const s = w.steps.get(k) ?? { runs: 0, slow: [], shown: [] }
    s.runs += 1
    w.steps.set(k, s)
  }
}

/** A tool's result: how long its step took. */
/** Whether it was the result of a step that ran something, whose memory stop is its own. */
const takeResult = (w: Watch, r: Row) => {
  if (r.id !== null) {
    w.flying.delete(r.id)
  }
  const call = r.id === null ? undefined : w.open.get(r.id)
  if (call === undefined || r.id === null) {
    return false
  }
  w.open.delete(r.id)
  const ms = r.time - call.time
  if (ms < SLOW_MS) {
    return true
  }
  for (const k of call.keys) {
    const s = w.steps.get(k)
    if (s !== undefined) {
      s.slow.push(ms)
      keep(s.shown, `${String(Math.round(ms / 1000))} s: ${call.shown}`, 3)
    }
  }
  return true
}

/** Words in the record: a memory stop, the user's correction, its own steer. */
const takeSaid = (w: Watch, r: Row, said: string, ran: boolean) => {
  // A result only of what ran (a search or a log read quotes stops), and never its own steers.
  const counts = r.kind === "result" ? ran : r.kind !== "user" && !said.includes(MARK)
  const m = counts ? MEMORY.exec(said) : null
  if (m !== null) {
    w.memoryStops += 1
    keep(w.memory, oneLine(said.slice(Math.max(0, m.index - 120), m.index + 160), 300), 3)
  }
  if (r.kind === "wake" && said.includes(MARK)) {
    // Its own steer, read again after a restart: what it saw then was looked at.
    w.steers += 1
    w.steeredAt = r.time
    w.askedAt = r.time
    w.seen = true
  }
  if (r.kind === "steer" || (r.kind === "user" && said !== "")) {
    w.users += 1
    // The first is what it was asked; each after it changes or corrects that.
    if (w.users > 1) {
      keep(w.corrections, oneLine(said, 240), 3)
    }
  }
}

export interface Sign {
  readonly key: string
  readonly line: string
  /** Whether it's worth a look by itself: throwaway scripts and a long run are only context. */
  readonly alone: boolean
}

/** A space's new message: a new ask, counted afresh; what was steered on before keeps its gap. */
const restart = (w: Watch, time: number) => {
  Object.assign(w, {
    ...newWatch(true),
    last: w.last,
    through: w.through,
    started: time,
    askedAt: w.askedAt,
    steeredAt: w.steeredAt,
  })
}

/** Signs of waiting the wrong way: polling, a call left in flight, a turn held open. */
const waitingSigns = (w: Watch, now: number): Sign[] => {
  const signs: Sign[] = []
  for (const [sig, times] of w.calls) {
    const first = times[0] ?? 0
    if (times.length >= POLLS && (times.at(-1) ?? 0) - first <= POLL_MS) {
      signs.push({
        alone: true,
        key: `poll:${sig.slice(0, 200)}:${String(first)}`,
        line: `The same call ${String(POLLS)} times in ${String(Math.max(1, Math.round(((times.at(-1) ?? 0) - first) / 60_000)))} min: ${oneLine(sig, 200)}. That's polling: an expectation with \`when\` (autonomy's expect) wakes it once what it waits for happens, so it can end the turn.`,
      })
    }
  }
  for (const [id, call] of w.flying) {
    if (now - call.time >= FLYING_MS) {
      signs.push({
        alone: true,
        key: `flying:${id}`,
        line: `One call has been in flight ${String(Math.round((now - call.time) / 60_000))} min: ${call.shown}. If it waits on something, stop it and set an expectation instead.`,
      })
    }
  }
  if (w.spoke > 0 && w.flying.size === 0 && now - w.spoke >= HELD_MS) {
    signs.push({
      alone: true,
      key: `held:${String(w.spoke)}`,
      line: `It finished talking ${String(Math.round((now - w.spoke) / 60_000))} min ago, but its turn is still open: something it left running in the background holds it. What it said last: "${w.spokeText}"`,
    })
  }
  return signs
}

/** The signs, as lines the model reads. */
export const signsOf = (w: Watch, now: number): Sign[] => {
  const signs = waitingSigns(w, now)
  for (const [k, s] of w.steps) {
    const verySlow = s.slow.filter((ms) => ms >= VERY_SLOW_MS).length
    if (s.slow.length >= 3 || verySlow >= 2) {
      const sorted = s.slow.toSorted((a, b) => a - b)
      const median = sorted[Math.floor(sorted.length / 2)] ?? 0
      signs.push({
        alone: true,
        key: `slow:${k}:${twice(s.slow.length)}`,
        line: `${k} ran ${String(s.runs)} times, ${String(s.slow.length)} of them over 30 s (about ${String(Math.round(median / 1000))} s each, ${String(Math.round(s.slow.reduce((a, b) => a + b, 0) / 60_000))} min in all). The latest slow runs:\n${s.shown.map((x) => `    ${x}`).join("\n")}`,
      })
    }
  }
  if (w.oneOffs.size >= ONE_OFFS) {
    signs.push({
      alone: false,
      key: "one-offs",
      line: `${String(w.oneOffs.size)} one-off scripts written and run, such as:\n${w.oneOffShown.map((x) => `    ${x}`).join("\n")}`,
    })
  }
  if (w.memoryStops >= MEMORY_STOPS) {
    signs.push({
      alone: true,
      key: `memory:${twice(w.memoryStops)}`,
      line: `${String(w.memoryStops)} processes stopped for their memory, lately:\n${w.memory.map((x) => `    ${x}`).join("\n")}`,
    })
  }
  if (!w.space && w.users - 1 >= CORRECTIONS) {
    signs.push({
      alone: true,
      key: `corrections:${twice(w.users - 1)}`,
      line: `${String(w.users - 1)} changes or corrections from the user since it began, lately:\n${w.corrections.map((x) => `    ${x}`).join("\n")}`,
    })
  }
  if (w.tools >= LONG) {
    signs.push({ alone: false, key: "long", line: `${String(w.tools)} steps so far.` })
  }
  return signs
}

/** Whether it's done talking: from what it said last until something new comes in or it acts. */
const takeSpoke = (w: Watch, r: Row) => {
  if (["user", "steer", "wake"].includes(r.kind)) {
    // Something new to answer: what it said before isn't a turn held open.
    w.spoke = 0
  }
  if (r.kind === "text" && (r.said ?? "").trim() !== "") {
    w.spoke = r.time
    w.spokeText = oneLine(r.said ?? "", 300)
  }
}

/** A row of the work's record, taken in. */
export const take = (w: Watch, r: Row) => {
  if (w.space && r.kind === "user") {
    restart(w, r.time)
  }
  w.through = r.seq
  takeSpoke(w, r)
  if (w.started === 0) {
    w.started = r.time
  }
  if (r.kind === "tool") {
    takeTool(w, r)
    return
  }
  const ran = r.kind === "result" && takeResult(w, r)
  takeSaid(w, r, r.said ?? "", ran)
  if (w.seen) {
    w.seen = false
    for (const s of signsOf(w, r.time)) {
      w.asked.add(s.key)
    }
  }
}

/** Whether to ask the model now: a sign worth a look it hasn't had, and room for a steer. */
export const due = (w: Watch, now: number) =>
  w.steers < STEERS &&
  now - w.askedAt >= ASK_GAP_MS &&
  now - w.steeredAt >= STEER_GAP_MS &&
  signsOf(w, now).some((s) => s.alone && !w.asked.has(s.key))

export const SYSTEM = `You are Switch's approach check. Switch is an AI agent; one of its pieces of work is running, and code counted signs in what it's doing that the approach may be wrong. Read them against what the work set out to do and decide whether it should rethink how it's going about it.

Steer only when a concrete change would plainly save real time, money or the user's patience: a step that's slow for what it does and keeps running (profile it, cache what doesn't change, coarsen it, or have a subagent optimize it before running it again), many throwaway scripts doing what one reusable script or an existing tool would, work killed for memory that should be made smaller, the user correcting the same kind of thing again and again (ask what they want before the next round), a long loop without getting closer, the same call polled again and again or one call left waiting for half an hour (set an expectation with \`when\` and end the turn), a turn held open after it finished talking (stop what holds it; but when what it said last is that it waits on a job it started, that's by design: leave it be). Leave it be when the signs are normal for the work: a build or print that takes as long as it takes, waiting by design, ordinary exploring. Scripts that only edit files are how some work edits: not a lead by themselves.

Write to the agent doing the work (not to the user), plainly and without slang, in one or two sentences: a direct question or suggestion that names the step and the numbers (e.g. "build_v4.py has taken ~70 s on each of 12 runs; is 70 s reasonable for a mesh this simple? Profile it or have a subagent speed it up before the next round."). Not a lecture, no preamble.

Answer with JSON only: {"steer": "<the words, or empty to leave it be>"}`

/** What the model reads: the work, how long it has run, and its signs. */
export const promptOf = (title: string, goal: string, w: Watch, now: number) =>
  [
    `The work: "${title.trim()}"`,
    goal === "" ? "" : `What it set out to do: ${oneLine(goal, 800)}`,
    `Running ${String(Math.round((now - w.started) / 60_000))} min, ${String(w.tools)} steps.`,
    w.steers > 0 ? `It was steered on its approach ${String(w.steers)} time(s) already.` : "",
    `Signs:\n${signsOf(w, now)
      .map((s) => `- ${w.asked.has(s.key) ? "(seen before) " : ""}${s.line}`)
      .join("\n")}`,
  ]
    .filter((s) => s !== "")
    .join("\n\n")

const ROWS = `SELECT i.seq, e.time, json_extract(i.body, '$.kind') AS kind, json_extract(i.body, '$.id') AS id,
    json_extract(i.body, '$.name') AS name, json_extract(i.body, '$.input.name') AS inner,
    substr(json_extract(i.body, '$.input.command'), 1, 2000) AS command,
    json_extract(i.body, '$.input.file_path') AS path, substr(json_extract(i.body, '$.input'), 1, 400) AS input,
    CASE json_extract(i.body, '$.kind')
      WHEN 'result' THEN substr(json_extract(i.body, '$.output'), 1, 4000) || ' ' || substr(json_extract(i.body, '$.output'), -2000)
      WHEN 'tool' THEN NULL
      ELSE substr(json_extract(i.body, '$.text'), 1, 4000) END AS said
  FROM thread_items i JOIN events e ON e.seq = i.seq
  WHERE i.thread = ? AND i.seq > ? ORDER BY i.seq`

/** The work running now, its title and what it set out to do. */
const runningRead = defineRead("autonomy/approach/running", (db: Database) =>
  db
    .query<{ thread: string; title: string }, []>(
      "SELECT thread, title FROM threads WHERE status = 'running' AND turn IS NOT NULL",
    )
    .all(),
)

/** What a piece of work did since `after`; the first time, its last twelve hours. */
const rowsRead = defineRead("autonomy/approach/rows", (db, thread: string, after: number) => {
  const from = after > 0 ? after : seqAt(db, Date.now() - BACK_MS) - 1
  return db.query<Row, [string, number]>(ROWS).all(thread, from)
})

/** What a work set out to do, or what a space was last asked. */
const goalRead = defineRead(
  "autonomy/approach/goal",
  (db, thread: string, latest: boolean) =>
    db
      .query<{ text: string | null }, [string]>(
        `SELECT json_extract(body, '$.text') AS text FROM thread_items WHERE thread = ?
           AND json_extract(body, '$.kind') = 'user' AND trim(json_extract(body, '$.text')) != ''
         ORDER BY seq ${latest ? "DESC" : ""} LIMIT 1`,
      )
      .get(thread)?.text ?? "",
)

/**
 * Between looks: work that stopped running has no call in flight and no turn held open, and keeps
 * its caps for a day, so its next turn isn't read as new.
 */
export const settle = (watches: Map<string, Watch>, live: ReadonlySet<string>, now: number) => {
  for (const [thread, w] of watches) {
    if (live.has(thread)) {
      continue
    }
    if (now - w.last > KEEP_MS) {
      watches.delete(thread)
      continue
    }
    w.flying.clear()
    w.open.clear()
    w.spoke = 0
  }
}

/** Looks at the work running now each minute, and steers what's going about it the wrong way. */
export const approachWatch = (kick: (thread: ThreadId) => Effect.Effect<void>) =>
  Effect.gen(function* watching() {
    const brain = yield* Brain
    const models = yield* Models
    const watches = new Map<string, Watch>()
    const look = Effect.gen(function* looking() {
      const running = yield* brain.read(runningRead)
      settle(watches, new Set(running.map((r) => r.thread)), Date.now())
      for (const { thread, title } of running) {
        const w = watches.get(thread) ?? newWatch(thread.startsWith("space:"))
        watches.set(thread, w)
        for (const r of yield* brain.read(rowsRead, thread, w.through)) {
          take(w, r)
        }
        const now = Date.now()
        w.last = now
        if (!due(w, now)) {
          continue
        }
        const signs = signsOf(w, now)
        w.askedAt = now
        const goal = yield* brain.read(goalRead, thread, w.space)
        const reply = yield* Effect.option(
          models.complete("triage", SYSTEM, promptOf(title, goal, w, now)),
        )
        if (reply._tag === "None") {
          continue
        }
        for (const s of signs) {
          w.asked.add(s.key)
        }
        const steer = text(field(jsonOf(reply.value.text), "steer"))
        yield* Effect.logInfo(`approach check on ${thread}: ${steer === "" ? "left be" : steer}`)
        if (steer === "") {
          continue
        }
        w.steers += 1
        w.steeredAt = now
        yield* brain.ingest([
          waitingEvent(`approach:${thread}:${String(w.through)}`, {
            thread: ThreadId.make(thread),
            text: "",
            note: `${MARK} ${steer}`,
            from: "steer",
          }),
        ])
        yield* kick(ThreadId.make(thread))
      }
    })
    // periodic: a check-in on running work, spaced by time (how long it's run, how long since
    // it was last asked about), not by what lands.
    yield* Effect.forever(
      Effect.andThen(Effect.ignore(look, { log: "Warn" }), Effect.sleep(EVERY_MS)),
    )
  })
