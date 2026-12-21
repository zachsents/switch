// A machine's state and its jobs, from the machine itself, on every machine (`every`): what a turn
// gathered over ssh probe by probe (os-release, uptime, free, df, cpuinfo, a sudo check, ~/.switch, a
// log's tail) in one call, `hosts-<machine>_status`. Jobs are watched by name: one it starts, or
// one already running it's told of; each one's end is `hosts.job_ended`, and wakes a turn in the
// space that asked unless told not to.
import path from "node:path"

import { Effect, Queue, Schema } from "effect"

import {
  AppEvents,
  Caller,
  defineApp,
  defineEvent,
  heavy,
  personal,
  provides,
  refusal,
  Rejected,
  standIns,
  tool,
} from "switch-ext-kit"
import {
  adopt,
  all,
  alive,
  check,
  folderOf,
  forget,
  matching,
  named,
  processes,
  start,
  tail,
  took,
  Unreadable,
} from "./jobs.ts"
import type { Job } from "./jobs.ts"
import { unfollowedWhy } from "./failing.ts"
import { killRefusal, killsByName } from "./kills.ts"
import { about, machineName, vitals } from "./probe.ts"

const machine = machineName

export const JobEnded = defineEvent(
  "hosts.job_ended",
  1,
  Schema.Struct({
    entity: Schema.String,
    summary: Schema.String,
    facts: Schema.Struct({
      machine: Schema.String,
      name: Schema.String,
      pid: Schema.Finite,
      /** Its exit code; null for a job it adopted, whose end no one reports. */
      exit: Schema.NullOr(Schema.Finite),
      ran_ms: Schema.Finite,
      command: Schema.String,
      log: Schema.NullOr(Schema.String),
      work: Schema.NullOr(Schema.String),
      tail: Schema.Array(Schema.String),
    }),
  }),
)

/** Always wakes a turn: a job's end, in the space that started or adopted it. */
export const Wake = defineEvent(
  "hosts.wake",
  1,
  Schema.Struct({ text: Schema.String, space: Schema.optionalKey(Schema.String) }),
)

export const Heartbeat = defineEvent(
  "hosts.heartbeat",
  1,
  Schema.Struct({
    entity: Schema.String,
    summary: Schema.String,
    facts: Schema.Struct({
      failing: Schema.NullOr(Schema.String),
      machine: Schema.String,
      running: Schema.Finite,
    }),
  }),
)

/** What a throwing step says, as the tool's failure. */
const attempt = <A>(f: () => A) =>
  Effect.try({ try: f, catch: (e) => (e instanceof Error ? e : new Error(String(e))) })

/** What a log lookup says no to (a job or file the caller named that isn't there) is a refusal, not the extension failing. */
const logLookup = <A>(f: () => A) =>
  Effect.try({
    try: f,
    catch: (e) =>
      e instanceof Unreadable
        ? new Rejected({ reason: e.message, check: true })
        : e instanceof Error
          ? e
          : new Error(String(e)),
  })

const said = (e: unknown) =>
  (e instanceof Error ? e.message : String(e)).split("\n")[0]?.slice(0, 160) ?? ""

const outcome = (exit: number | null) => {
  if (exit === null) {
    return "ended"
  }
  return exit === 0 ? "finished" : `failed (exit ${exit})`
}

const ended = (j: Job) => {
  const end = j.ended
  if (end === undefined) {
    return Effect.void
  }
  const ran = end.at - j.startedAt
  const how = outcome(end.exit)
  const summary = `${j.name} on ${machine} ${how} after ${took(ran)}`
  return Effect.gen(function* telling() {
    const events = yield* AppEvents
    yield* events
      .emit({
        ...JobEnded.make({
          entity: `job:${machine}/${j.name}`,
          summary,
          facts: {
            machine,
            name: j.name,
            pid: j.pid,
            exit: end.exit,
            ran_ms: ran,
            command: j.command,
            log: j.log,
            work: j.work,
            tail: end.tail,
          },
        }),
        id: `hosts.job_ended:${machine}/${j.name}/${j.pid}/${j.startedAt}`,
      })
      .pipe(Effect.ignore)
    if (j.notify) {
      const last = end.tail.slice(-8).join("\n")
      yield* events
        .emit({
          ...Wake.make({
            text: `${summary}.\n$ ${j.command}${last === "" ? "" : `\n${last}`}`,
            ...(j.space !== null && { space: j.space }),
          }),
          id: `hosts.wake:${machine}/${j.name}/${j.pid}/${j.startedAt}`,
        })
        .pipe(Effect.ignore)
    }
  })
}

const BEAT_MS = 5 * 60_000
let beatAt = 0
let failing: string | null = null

/** A job's end, or a new job to follow: the watch looks once for each. */
const pokes = Effect.runSync(Queue.unbounded<null>())
const poke = () => Queue.offerUnsafe(pokes, null)

const WAITPID = path.join(import.meta.dir, "waitpid.py")
/** Jobs (`name/pid`) whose end the kernel will tell of, through waitpid.py. */
const following = new Set<string>()
/** Jobs it couldn't follow, why: their end is caught at the heartbeat's look. */
const unfollowed = new Map<string, string>()

/** Follows each running job to its end: the kernel tells (kqueue, pidfd), never a look on a clock. */
const follow = () => {
  const running = new Set(
    all().flatMap((j) => (j.ended === undefined ? [`${j.name}/${j.pid}`] : [])),
  )
  for (const key of unfollowed.keys()) {
    if (!running.has(key)) {
      unfollowed.delete(key)
    }
  }
  for (const j of all()) {
    const key = `${j.name}/${j.pid}`
    if (j.ended !== undefined || following.has(key) || unfollowed.has(key)) {
      continue
    }
    following.add(key)
    const p = Bun.spawn(["python3", WAITPID, String(j.pid)], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    })
    const awaitEnd = async () => {
      const code = await p.exited
      following.delete(key)
      if (code !== 0) {
        const why = await new Response(p.stderr).text()
        unfollowed.set(key, unfollowedWhy(j.name, why.trim() || `exit ${code}`))
      }
      poke()
    }
    void awaitEnd()
  }
}

/** Looks at the jobs, tells of each that ended since the last look, and follows the new ones. */
const look = Effect.suspend(() => Effect.forEach(check(), ended, { discard: true })).pipe(
  Effect.andThen(Effect.sync(follow)),
)

/** Each job's end as the kernel tells of it, and the heartbeat, from here. */
export const watch = Effect.gen(function* watching() {
  const events = yield* AppEvents
  for (;;) {
    const r = yield* Effect.result(Effect.catchDefect(look, (d) => Effect.fail(d)))
    const [blind] = unfollowed.values()
    let now: string | null = null
    if (r._tag === "Failure") {
      now = `jobs: ${said(r.failure)}`
    } else if (blind !== undefined) {
      now = blind
    }
    if (now !== failing || Date.now() - beatAt >= BEAT_MS) {
      failing = now
      beatAt = Date.now()
      const running = all().filter((j) => j.ended === undefined).length
      yield* events
        .emit(
          Heartbeat.make({
            entity: "sense:hosts",
            summary:
              failing === null ? `${machine}: ${running} jobs running` : `${machine}: ${failing}`,
            facts: { failing, machine, running },
          }),
        )
        .pipe(Effect.ignore)
    }
    // periodic: the heartbeat's clock; a job's end comes as a poke from the kernel's word of it.
    yield* Queue.take(pokes).pipe(Effect.timeoutOption(BEAT_MS))
  }
})

const stateOf = (end: Job["ended"]) => {
  if (end === undefined) {
    return "running"
  }
  return end.exit === null || end.exit === 0 ? "ended" : "failed"
}

const jobView = (j: Job, now: number) => {
  const end = j.ended
  return {
    name: j.name,
    pid: j.pid,
    state: stateOf(end),
    ...(end === undefined
      ? { running: took(now - j.startedAt) }
      : { exit: end.exit, ran: took(end.at - j.startedAt), endedAgo: took(now - end.at) }),
    command: j.command.slice(0, 200),
    log: j.log,
  }
}

/** A job's log's last lines: by the job's name, or a log file's own path. */
const logOf = (job: string, lines: number) => {
  const j = named(job)
  const file = j?.log ?? (job.includes("/") ? job.replace(/^~\//u, `${process.env.HOME}/`) : null)
  if (file === null) {
    const names = all()
      .map((x) => x.name)
      .join(", ")
    throw new Unreadable(
      j === undefined ? `no job ${job}; jobs: ${names || "none"}` : `${job} has no log`,
    )
  }
  return { job, path: file, lines: tail(file, lines) }
}

const statusInput = Schema.Struct({
  job: Schema.optionalKey(Schema.String),
  lines: Schema.optionalKey(Schema.Finite),
  match: Schema.optionalKey(Schema.String),
})

const status = tool(
  "status",
  {
    description: `This machine's whole state in one call (instead of ssh probes): OS, kernel, CPU and cores, uptime, load, memory, swap, free disk, whether sudo needs a password, its Switch release and extensions, the busiest processes, and its jobs by name and pid (running, or how they ended and their exit code). job: a job's name (or a log file's path) to add its log's last lines (lines, default 40). match: words a command line holds, to list those processes with pid, age, CPU and memory.`,
    readOnly: true,
    input: statusInput,
  },
  (input) =>
    Effect.gen(function* reading() {
      yield* look
      const now = Date.now()
      const procs = processes()
      const busiest = procs
        .filter((p) => p.pid !== process.pid)
        .toSorted((a, b) => b.cpuPct - a.cpuPct)
        .slice(0, 5)
        .map((p) => ({
          pid: p.pid,
          cpuPct: p.cpuPct,
          memoryMb: p.memoryMb,
          command: p.command.slice(0, 120),
        }))
      const lines = Math.max(1, Math.min(400, Math.round(input.lines ?? 40)))
      const log =
        input.job === undefined ? null : yield* logLookup(() => logOf(input.job ?? "", lines))
      return {
        ...about,
        ...vitals(),
        busiest,
        jobs: all().map((j) => jobView(j, now)),
        ...(log !== null && { log }),
        ...(input.match !== undefined && {
          matches: matching(input.match, procs)
            .slice(0, 30)
            .map((p) => ({
              pid: p.pid,
              ppid: p.ppid,
              age: took(p.elapsedS * 1000),
              cpuPct: p.cpuPct,
              memoryMb: p.memoryMb,
              command: p.command.slice(0, 200),
            })),
        }),
      }
    }),
)

const asked = (notify: boolean | undefined) =>
  Effect.gen(function* asking() {
    const caller = yield* Caller
    return { work: caller.thread, space: caller.space, notify: notify ?? true }
  })

const runTool = tool(
  "run",
  {
    description:
      "Starts a shell command on this machine as a named job, detached (it outlives the call and the extension), at a lower priority than the machine's own work, output to a log status tails. Its end is the event hosts.job_ended (exit code, last lines) and wakes a turn in this space unless notify is false.",
    input: Schema.Struct({
      name: Schema.String,
      command: Schema.String,
      cwd: Schema.optionalKey(Schema.String),
      notify: Schema.optionalKey(Schema.Boolean),
    }),
  },
  (input) =>
    Effect.gen(function* running() {
      const who = yield* asked(input.notify)
      // On the user's laptop, an agent's job runs nothing heavy, even from a script (laptop.ts).
      if (provides().includes("service-only")) {
        return yield* new Rejected({
          reason: "Reserved for live services. Start jobs on a worker.",
        })
      }
      // On every machine, one that kills by name is refused, as in a turn's Bash command (kills.ts).
      const byName = killsByName(input.command, folderOf(input.cwd ?? null))
      if (byName !== null) {
        return yield* new Rejected({ reason: killRefusal(byName), check: true })
      }
      let { command } = input
      if (personal()) {
        const found = heavy(command, input.cwd === undefined ? {} : { cwd: input.cwd })
        if (found !== null) {
          return yield* new Rejected({ reason: refusal(`run ${found}`), check: true })
        }
        const bin = standIns(path.join(process.cwd(), "laptop-guard"))
        command = `export PATH='${bin.replaceAll("'", "'\\''")}':"$PATH"\n${command}`
      }
      const j = yield* attempt(() => start(input.name, command, input.cwd ?? null, who))
      poke()
      return { name: j.name, pid: j.pid, log: j.log, running: alive(j) }
    }),
)

const watchTool = tool(
  "watch",
  {
    description:
      "Watches a process already running on this machine as a named job: by pid, or by match (words its command line holds; the one process tree they find). log: its log file, for status to tail. Its end is hosts.job_ended and wakes a turn in this space unless notify is false.",
    input: Schema.Struct({
      name: Schema.String,
      pid: Schema.optionalKey(Schema.Finite),
      match: Schema.optionalKey(Schema.String),
      log: Schema.optionalKey(Schema.String),
      notify: Schema.optionalKey(Schema.Boolean),
    }),
  },
  (input) =>
    Effect.gen(function* watchingOne() {
      const who = yield* asked(input.notify)
      const j = yield* attempt(() =>
        adopt(
          input.name,
          {
            ...(input.pid !== undefined && { pid: input.pid }),
            ...(input.match !== undefined && { match: input.match }),
          },
          input.log ?? null,
          who,
        ),
      )
      poke()
      return jobView(j, Date.now())
    }),
)

const forgetTool = tool(
  "forget",
  {
    description:
      "Forgets an ended job, or with stop: true ends a running one (SIGTERM to it and all it started), whose end is then told as any other.",
    input: Schema.Struct({ name: Schema.String, stop: Schema.optionalKey(Schema.Boolean) }),
  },
  (input) => attempt(() => forget(input.name, input.stop === true)),
)

export const hostsApp = defineApp({
  name: "hosts",
  version: "1",
  instructions: `The machine ${machine}: its state in one call (status), and its jobs by name: run one, watch one already running, hear when either ends (hosts.job_ended).`,
  tools: [status, runTool, watchTool, forgetTool],
  events: [JobEnded, Wake, Heartbeat],
})
