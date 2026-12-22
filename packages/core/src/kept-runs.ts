// An extension's run that outlives its host's release swap, on a Mac. A deploy swaps every host's
// release, and each swap ended every extension with it: on Dec 10 a Mac's extensions restarted with
// each of seven deploys in two hours, though none of them had changed, cutting what they followed
// (a print's progress, a sense's first read) each time.
//
// So a run is started in a session of its own (out of the host's process group, which launchd
// ends with the host), its stdin and stdout named pipes under `<host>/kept` that it holds open both
// ways itself, so neither ends when the host does: what it writes meanwhile waits in the pipe, and
// its stderr goes straight to its log. Its record beside them (pid and start, run, spec, commit,
// login session, the host that started it) lets the next host take it up as it is, when the core
// wants the same spec there. A host leaving for a swap (`leave`) leaves its runs so; any other end
// stops them as before. A record whose run is gone, from another login session (scripts' reason,
// script-host.ts), or not wanted again is cleared, its run stopped. One from a host still running
// (a second host beside it) is left alone.
//
// On a Mac a run also needs the code of the host that started it still on disk: macOS reads a
// process's privacy grants (Full Disk Access, an external drive) from the signed code it ran from
// and the host that started it. On Dec 10 a swap deleted the bundle its runs had started from, and
// once the grants macOS had cached lapsed (some 40 minutes on) each was refused the archive drive ("Failed
// to create Attribution Chain"). So each record names the host's code (its release), the swap sets
// that bundle aside rather than deleting it (release.ts), and a run whose code is gone, or that
// doesn't say, isn't taken up: it's stopped and started again on this host's.
//
// And on a Mac each run is a launchd job of its own (`launchctl bootstrap`), not the host's child:
// macOS judges what a run's children do (ffmpeg dialing a camera, osascript driving Contacts) by
// the process responsible for them, which for a child is the host that started it. Once that host
// had left, Local Network privacy couldn't name the app ("Failed to get the signing identifier for
// <pid>: No such process") and fell back to a cache of the bundle's Mach-O UUIDs, stale or empty
// with each release, and refused it: on Dec 12 every camera pull from the printers extension failed
// "No route to host". A job is responsible for itself, and lives as long as its run: its program is
// a small supervisor in the host's own binary (SUPERVISOR) that holds the run's pipes, starts the run
// as its child and says how it ended.
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs"
import path from "node:path"
import { launched } from "@switch/agent"
import type { Proc } from "@switch/agent"
import { writeFileAtomic } from "@switch/brain/files"
import { Option, Schema } from "effect"

/** How often a run taken up from a host before is looked at: it's not this host's child, so its end sends no word. */
const LOOK_MS = 2000
/** Every this many looks, its start is read too. */
const CHECK_EVERY = 30
/** How long after a reader of a run's output that ended by itself, or as it began, the next starts. */
const AGAIN_MS = 1000

/** Whether a process of this pid runs (or waits to be reaped). */
const exists = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** A run's own request to the core that no session has answered, for the next host to ask (host.ts). */
const KeptAsk = Schema.Struct({
  message: Schema.Record(Schema.String, Schema.Unknown),
  /** When it was asked, or its session lost. */
  at: Schema.Number,
})
export type KeptAsk = typeof KeptAsk.Type

const Kept = Schema.Struct({
  pid: Schema.Number,
  started: Schema.String,
  run: Schema.Number,
  spec: Schema.String,
  commit: Schema.String,
  session: Schema.NullOr(Schema.String),
  host: Schema.String,
  /** The brain's event types it follows, for the core's next session (host.ts). */
  follows: Schema.Array(Schema.String),
  /** The code of the host that started it (its release), on a Mac. */
  code: Schema.optional(Schema.String),
  /** The launchd job it runs as, its label. */
  job: Schema.optional(Schema.String),
  /** Its log's length as it started: what it wrote is after it (host.ts `runTail`). */
  logFrom: Schema.optional(Schema.Number),
  /** What it had asked and not heard as its host left for a swap: the next host's to ask, once. */
  asks: Schema.optional(Schema.Array(KeptAsk)),
})
export type Kept = typeof Kept.Type
const decodeKept = Schema.decodeUnknownOption(Schema.fromJsonString(Kept))

/** A process's start as `ps` says it, "" once it's gone: with its pid, it's never another's. */
export const startOf = (pid: number) =>
  Bun.spawnSync(["ps", "-p", String(pid), "-o", "lstart="])
    .stdout.toString()
    .trim()

/** Whether a record's run is the process it names, still running. */
const lives = (pid: number, started: string) => started !== "" && startOf(pid) === started

/** A host as a record names it: its pid and start. */
const hostOf = (pid: number) => `${pid} ${startOf(pid)}`

/** Whether the host a record names still runs: another than this one, whose runs aren't ours. */
const hostLives = (host: string) => {
  const at = host.indexOf(" ")
  const pid = Number(host.slice(0, at))
  return at > 0 && Number.isInteger(pid) && pid > 0 && lives(pid, host.slice(at + 1))
}

/**
 * A run's launchd job's program, run by the host's binary as bun (`-e`): the run's pipes held open
 * both ways and given to it, the run started as its child (so the job is responsible for it) and
 * its end written down, the job ending with it. What it runs comes in a file it reads and deletes at
 * once, as the run's environment may hold secrets. Its job goes as it ends.
 */
export const SUPERVISOR = `const fs = require("node:fs")
const file = process.argv[1]
const job = JSON.parse(fs.readFileSync(file, "utf-8"))
fs.rmSync(file, { force: true })
const input = fs.openSync(job.input, fs.constants.O_RDWR)
const output = fs.openSync(job.output, fs.constants.O_RDWR)
const err = fs.openSync(job.log, "a")
const child = Bun.spawn(job.argv, { cwd: job.cwd, env: job.env, stdio: [input, output, err] })
fs.closeSync(input)
fs.closeSync(output)
fs.closeSync(err)
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => child.kill(sig))
const code = await child.exited
fs.writeFileSync(job.exit, String(code))
// Its job unloaded with it, as nothing starts it again.
Bun.spawnSync(["/bin/launchctl", "remove", job.label])
process.exit(code)
`

const launchctl = (...args: string[]) => {
  const p = Bun.spawnSync(["/bin/launchctl", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  })
  return {
    code: p.exitCode,
    out: p.stdout.toString(),
    err: p.stderr.toString().trim(),
  }
}

/** The user's GUI domain, where the host runs, and with it its runs. */
const domain = () => `gui/${process.getuid?.() ?? 0}`

/** A launchd job's pid while it runs. */
const jobPid = (label: string) => {
  const m = /"PID" = (?<pid>\d+);/u.exec(launchctl("list", label).out)
  return m === null ? null : Number(m.groups?.pid)
}

/** A plist of string keys and values, nested dicts and arrays of strings, and booleans. */
type PlistValue = string | boolean | readonly string[] | Readonly<Record<string, string>>
const xml = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
const strings = (xs: readonly string[]) => xs.map((x) => `<string>${xml(x)}</string>`).join("")
const plistValue = (v: PlistValue): string => {
  if (typeof v === "boolean") {
    return v ? "<true/>" : "<false/>"
  }
  if (typeof v === "string") {
    return `<string>${xml(v)}</string>`
  }
  if (Array.isArray(v)) {
    return `<array>${strings(v)}</array>`
  }
  return `<dict>${Object.entries(v)
    .map(([k, x]) => `<key>${xml(k)}</key><string>${xml(x)}</string>`)
    .join("")}</dict>`
}
const plist = (entries: Readonly<Record<string, PlistValue>>) =>
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>${Object.entries(entries)
    .map(([k, v]) => `<key>${xml(k)}</key>${plistValue(v)}`)
    .join("")}</dict></plist>
`

/** The jobs whose labels start with `prefix` and aren't `keep`: unloaded. */
const unloadJobs = (prefix: string, keep: ReadonlySet<string>) => {
  for (const line of launchctl("list").out.split("\n")) {
    const label = line.split("\t")[2]?.trim()
    if (label?.startsWith(prefix) === true && !keep.has(label)) {
      launchctl("bootout", `${domain()}/${label}`)
    }
  }
}

/** A write to a run's pipe: one gone with its run is nothing. */
const toPipe = async (send: () => number | Promise<number>) => {
  try {
    await send()
  } catch {
    // Gone with its run.
  }
}

const signal = (pid: number, sig: NodeJS.Signals) => {
  try {
    // Its whole session's group: what it started goes with it.
    process.kill(-pid, sig)
  } catch {
    try {
      process.kill(pid, sig)
    } catch {
      // Already gone.
    }
  }
}

/** What a run writes, read off its output pipe until it's stopped. */
export interface Output {
  readonly stdout: ReadableStream<Uint8Array>
  /** Nothing here reads the pipe from now on: what the run writes waits in it. */
  readonly stop: () => void
}

/** A `cat` of a pipe, or none when there's no process to spare for it. */
const catOf = (pipe: string) => {
  try {
    return Bun.spawn(["/bin/cat", pipe], { stdin: "ignore", stdout: "pipe", stderr: "ignore" })
  } catch {
    return null
  }
}

/**
 * Reads a run's output pipe until it's stopped, whatever becomes of what reads it: a `cat` of the
 * host's own, as Bun's stream of a named pipe stalls once a write fills the pipe (an extension's
 * tool list does), and node's ReadStream holds a thread of a pool of four per pipe, so a fifth
 * run's output never comes. A child's stdout pipe has neither.
 *
 * A `cat` can end while its run goes on. On Dec 21 an agent's `pkill -x cat` ended all 21 on a Mac,
 * and the host never looked: with nothing reading them, its extensions stood blocked on full pipes,
 * unheard, until three missed pings restarted each, four minutes on. So when one ends the next takes
 * its place, and what the run wrote in between, waiting in the pipe, comes through it. `cut` hears
 * the signal that ended one.
 */
export const reading = (pipe: string, cut: (by: string) => void): Output => {
  let cat = catOf(pipe)
  let stopped = false
  const chunks = async function* chunks(): AsyncGenerator<Uint8Array, void> {
    const began = Date.now()
    if (cat !== null) {
      yield* cat.stdout
      await cat.exited
    }
    const by = cat?.signalCode ?? null
    if (by !== null && !stopped) {
      cut(String(by))
    }
    // One that ended by itself found no pipe, or no one holding it: its run isn't up yet, or is over.
    if (!stopped && (by === null || Date.now() - began < AGAIN_MS)) {
      // gap-filler: not a clock: only after a reader that couldn't go on, so none spins.
      await Bun.sleep(AGAIN_MS)
    }
    if (!stopped) {
      cat = catOf(pipe)
      yield* chunks()
    }
  }
  const read = chunks()
  const stop = () => {
    stopped = true
    cat?.kill()
  }
  return {
    stdout: new ReadableStream<Uint8Array>(
      {
        pull: async (to) => {
          const { done, value } = await read.next()
          if (done === true) {
            to.close()
          } else {
            to.enqueue(value)
          }
        },
        cancel: stop,
      },
      // Read as it's asked for: nothing is taken off the pipe only to wait here.
      { highWaterMark: 0 },
    ),
    stop,
  }
}

export interface KeptRun {
  readonly proc: Proc
  readonly record: Kept
}

export interface KeptRuns {
  /** Whether runs here can outlive the host: a Mac. */
  readonly supported: boolean
  /** A run started to outlive this host. */
  readonly start: (
    name: string,
    argv: readonly string[],
    options: {
      readonly cwd: string
      readonly env: Record<string, string>
      readonly urgent: boolean
      readonly log: string
      readonly run: number
      readonly spec: string
      readonly commit: string
      readonly logFrom: number
    },
  ) => KeptRun
  /** The run a host before left of `name`, taken up when it runs `spec` still. */
  readonly claim: (name: string, spec: string) => KeptRun | null
  /** Runs a host before left that nothing claimed: stopped. */
  readonly sweep: () => number
  /** The event types a run follows now, kept with it. */
  readonly follows: (name: string, run: number, types: readonly string[]) => void
  /** The host code each run here still runs from (a record's `code`): what a swap set aside must stay. */
  readonly inUse: () => ReadonlySet<string>
  /** The host leaves for a swap: its runs are left running, for the next one. */
  readonly leave: () => void
  /**
   * A run's end, as the host lets it go: left running if the host leaves, with what it `asks` still,
   * its record cleared otherwise.
   */
  readonly release: (
    name: string,
    run: KeptRun,
    asks: readonly KeptAsk[],
    stop: () => Promise<void>,
  ) => Promise<void>
}

export const keptRuns = (
  root: string,
  options: {
    readonly session: string | null
    readonly host?: string
    /** On a Mac, the host's code: this one's, and whether another's is still on disk. */
    readonly code?: {
      readonly id: string
      readonly present: (id: string) => boolean
    }
    /** How to run bun (the host's binary, compiled): the supervisor's runtime. */
    readonly bun?: {
      readonly argv: readonly string[]
      readonly env: Record<string, string>
    }
    /** What befell a run's pipes here, for its log. */
    readonly note?: (name: string, line: string) => void
  },
): KeptRuns => {
  const dir = path.join(root, "kept")
  const supported = process.platform === "darwin"
  const self = options.host ?? hostOf(process.pid)
  const recordFile = (name: string) => path.join(dir, `${name}.json`)
  // The user's alone: its spec's environment and what it asks may hold secrets.
  const save = (name: string, record: Kept) => {
    writeFileAtomic(recordFile(name), JSON.stringify(record), { mode: 0o600 })
  }
  // Each is in the host's process records too (localMachine's), which this host clears for those it
  // takes up before it reaps: a host from before kept runs, as a rollback brings back, stops them as
  // left behind, rather than starting each again beside it.
  const procFile = (pid: number) => path.join(root, "procs", `${pid}.json`)
  const pipesOf = (name: string, run: number) => ({
    input: path.join(dir, `${name}.${run}.in`),
    output: path.join(dir, `${name}.${run}.out`),
    exit: path.join(dir, `${name}.${run}.exit`),
    job: path.join(dir, `${name}.${run}.job`),
    plist: path.join(dir, `${name}.${run}.plist`),
  })
  const bun = options.bun ?? { argv: [process.execPath], env: {} }
  // Each folder's jobs by a label of their own, so a second host (a test's) never takes another's.
  const labels = `switch.kept.${Bun.hash(dir).toString(36)}.`
  const labelOf = (name: string, run: number) => `${labels}${name}.${run}`
  let leaving = false
  /** Each attached run's output, read no more as the host leaves. */
  const outputs = new Set<Output>()

  const clear = (name: string, run: number) => {
    const p = pipesOf(name, run)
    for (const f of [p.input, p.output, p.exit, p.job, p.plist]) {
      rmSync(f, { force: true })
    }
    // Its job, ended with it, unloaded.
    launchctl("bootout", `${domain()}/${labelOf(name, run)}`)
    const file = recordFile(name)
    const r = existsSync(file) ? Option.getOrNull(decodeKept(readFileSync(file, "utf-8"))) : null
    if (r === null || r.run === run) {
      rmSync(file, { force: true })
    }
    if (r !== null && r.run === run) {
      rmSync(procFile(r.pid), { force: true })
    }
  }

  /** The host's end of a run's pipes, and its end as a Proc. */
  const attach = (name: string, record: Kept, exited: Promise<number>): Proc => {
    const pipes = pipesOf(name, record.run)
    // Its input held both ways while the host writes it: the sink opens it at its first write,
    // which a run not yet reading it (its supervisor just started) would refuse.
    const hold = openSync(pipes.input, constants.O_RDWR)
    const sink = Bun.file(pipes.input).writer()
    const output = reading(pipes.output, (by) => {
      options.note?.(name, `what read its output was ended (${by}); another reads on`)
    })
    outputs.add(output)
    let open = true
    return {
      pid: record.pid,
      write: (line) => {
        if (!open) {
          return
        }
        void toPipe((): number | Promise<number> => sink.write(line))
        void toPipe((): number | Promise<number> => sink.flush())
      },
      // It holds its stdin's pipe open itself, so closing ours ends nothing: it's asked to stop.
      end: () => {
        if (lives(record.pid, record.started)) {
          signal(record.pid, "SIGTERM")
        }
      },
      stdout: output.stdout,
      stderr: new ReadableStream<Uint8Array>({
        start: (c) => {
          c.close()
        },
      }),
      exited: exited.then((code) => {
        open = false
        output.stop()
        outputs.delete(output)
        void toPipe((): number | Promise<number> => sink.end())
        closeSync(hold)
        return code
      }),
      kill: (sig) => {
        if (lives(record.pid, record.started)) {
          signal(record.pid, sig ?? "SIGTERM")
        }
      },
    }
  }

  /** A run that isn't this host's child: its end seen by looking. */
  const ending = async (name: string, record: Kept, looks = 0): Promise<number> => {
    // A signal 0 each look, cheap; its start (a `ps`) only now and then, for a pid given again.
    const here = looks % CHECK_EVERY === 0 ? lives(record.pid, record.started) : exists(record.pid)
    if (!here) {
      // How it ended, as its supervisor wrote it.
      const { exit } = pipesOf(name, record.run)
      const code = existsSync(exit) ? Number(readFileSync(exit, "utf-8").trim()) : Number.NaN
      return Number.isInteger(code) ? code : -1
    }
    // gap-filler: a run taken up from a host before isn't this one's child, so nothing tells its end.
    await Bun.sleep(LOOK_MS)
    return await ending(name, record, looks + 1)
  }

  // What a host before left: runs still going, in this login session, from a host that's gone.
  const left = new Map<string, Kept>()
  /** Runs whose pipes stay: those left here, and another live host's. */
  const kept = new Map<string, Kept>()
  if (supported) {
    mkdirSync(dir, { recursive: true })
    // A host that ended without leaving left its readers blocked on a run's pipe, orphaned: each would
    // take a chunk of what the run writes next and lose it.
    const ps = Bun.spawnSync(["/bin/ps", "-axo", "pid=,ppid=,command="]).stdout.toString()
    for (const line of ps.split("\n")) {
      const m = /^\s*(?<pid>\d+)\s+1\s+\/bin\/cat (?<file>.+)$/u.exec(line)
      if (m !== null && m.groups?.file?.startsWith(`${dir}/`) === true) {
        signal(Number(m.groups?.pid), "SIGTERM")
      }
    }
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
      const name = file.slice(0, -".json".length)
      const r = Option.getOrNull(decodeKept(readFileSync(path.join(dir, file), "utf-8")))
      if (r === null) {
        rmSync(path.join(dir, file), { force: true })
        continue
      }
      if (r.host !== self && hostLives(r.host)) {
        kept.set(name, r)
        rmSync(procFile(r.pid), { force: true })
        continue
      }
      if (!lives(r.pid, r.started)) {
        clear(name, r.run)
      } else if (r.session === options.session) {
        left.set(name, r)
        kept.set(name, r)
        rmSync(procFile(r.pid), { force: true })
      } else {
        signal(r.pid, "SIGTERM")
        clear(name, r.run)
      }
    }
    // Pipes no run names: from runs long gone.
    const named = new Set(
      [...kept].flatMap(([name, r]) => [
        `${name}.${r.run}.in`,
        `${name}.${r.run}.out`,
        `${name}.${r.run}.exit`,
        `${name}.${r.run}.job`,
      ]),
    )
    for (const f of readdirSync(dir).filter(
      (x) => /\.(?:in|out|exit|job|plist)$/u.test(x) && !named.has(x),
    )) {
      rmSync(path.join(dir, f), { force: true })
    }
    // Jobs no run names: ended, or left by a host that ended without clearing them.
    unloadJobs(labels, new Set([...kept].map(([name, r]) => labelOf(name, r.run))))
  }

  return {
    supported,
    start: (name, argv, o) => {
      mkdirSync(dir, { recursive: true })
      const pipes = pipesOf(name, o.run)
      rmSync(pipes.input, { force: true })
      rmSync(pipes.output, { force: true })
      const made = Bun.spawnSync(["/usr/bin/mkfifo", "-m", "600", pipes.input, pipes.output])
      if (made.exitCode !== 0) {
        throw new Error(`Can't make its pipes: ${made.stderr.toString().trim()}`)
      }
      // Held both ways until the host's own ends are open, so they open before its job's do.
      const holds = [
        openSync(pipes.input, constants.O_RDWR),
        openSync(pipes.output, constants.O_RDWR),
      ]
      try {
        // Its job: the supervisor, by the host's own binary, given what to run in a file of its own.
        const label = labelOf(name, o.run)
        launchctl("bootout", `${domain()}/${label}`)
        rmSync(pipes.exit, { force: true })
        writeFileAtomic(
          pipes.job,
          JSON.stringify({
            input: pipes.input,
            output: pipes.output,
            log: o.log,
            exit: pipes.exit,
            label,
            cwd: o.cwd,
            env: o.env,
            argv: launched(argv, o.urgent),
          }),
          { mode: 0o600 },
        )
        writeFileAtomic(
          pipes.plist,
          plist({
            Label: label,
            ProgramArguments: [...bun.argv, "-e", SUPERVISOR, pipes.job],
            EnvironmentVariables: { ...bun.env },
            WorkingDirectory: o.cwd,
            StandardOutPath: o.log,
            StandardErrorPath: o.log,
            ProcessType: "Interactive",
            RunAtLoad: true,
            KeepAlive: false,
          }),
        )
        const loaded = launchctl("bootstrap", domain(), pipes.plist)
        rmSync(pipes.plist, { force: true })
        if (loaded.code !== 0) {
          rmSync(pipes.job, { force: true })
          throw new Error(`launchd didn't take its job: ${loaded.err}`)
        }
        // Started at its load: its pid once launchd says it.
        let pid: number | null = null
        for (let i = 0; i < 100 && pid === null && !existsSync(pipes.exit); i += 1) {
          pid = jobPid(label)
          if (pid === null) {
            Bun.sleepSync(20)
          }
        }
        if (pid === null) {
          const exit = existsSync(pipes.exit) ? readFileSync(pipes.exit, "utf-8").trim() : "?"
          clear(name, o.run)
          throw new Error(`It ended as it started (exit ${exit})`)
        }
        const record: Kept = {
          pid,
          started: startOf(pid),
          run: o.run,
          spec: o.spec,
          commit: o.commit,
          session: options.session,
          host: self,
          follows: [],
          ...(options.code !== undefined && { code: options.code.id }),
          job: label,
          logFrom: o.logFrom,
        }
        save(name, record)
        mkdirSync(path.dirname(procFile(pid)), { recursive: true })
        writeFileAtomic(procFile(pid), JSON.stringify({ pid, started: record.started }))
        return { proc: attach(name, record, ending(name, record)), record }
      } finally {
        for (const fd of holds) {
          closeSync(fd)
        }
      }
    },
    claim: (name, spec) => {
      const r = left.get(name)
      if (r === undefined || r.spec !== spec || !lives(r.pid, r.started)) {
        return null
      }
      // Its code gone (or unsaid): macOS would refuse it its grants. Left to the sweep, so it's
      // stopped as this host's own doing and started again here.
      if (options.code !== undefined && (r.code === undefined || !options.code.present(r.code))) {
        return null
      }
      // Not a launchd job of its own (from a host before them): its children would be judged by a
      // host that's gone. Stopped and started again as one.
      if (r.job === undefined) {
        return null
      }
      left.delete(name)
      // What it asked is this host's now, not a later one's again.
      const { asks = [], ...rest } = r
      const record = { ...rest, host: self }
      save(name, record)
      writeFileAtomic(procFile(r.pid), JSON.stringify({ pid: r.pid, started: r.started }))
      return { proc: attach(name, record, ending(name, record)), record: { ...record, asks } }
    },
    sweep: () => {
      let stopped = 0
      for (const [name, r] of left) {
        left.delete(name)
        if (lives(r.pid, r.started)) {
          signal(r.pid, "SIGTERM")
          stopped += 1
        }
        clear(name, r.run)
      }
      return stopped
    },
    follows: (name, run, types) => {
      const file = recordFile(name)
      const r = existsSync(file) ? Option.getOrNull(decodeKept(readFileSync(file, "utf-8"))) : null
      if (r !== null && r.run === run) {
        save(name, { ...r, follows: types })
      }
    },
    inUse: () => {
      const codes = new Set<string>()
      if (!existsSync(dir)) {
        return codes
      }
      for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
        const r = Option.getOrNull(decodeKept(readFileSync(path.join(dir, file), "utf-8")))
        if (r?.code !== undefined && lives(r.pid, r.started)) {
          codes.add(r.code)
        }
      }
      return codes
    },
    leave: () => {
      leaving = true
      // Stopped while blocked reading, a reader takes nothing more off a pipe: what a run writes after
      // waits there for the next host's.
      for (const output of outputs) {
        output.stop()
      }
    },
    release: async (name, run, asks, stop) => {
      if (leaving && lives(run.record.pid, run.record.started)) {
        const file = recordFile(name)
        const r = existsSync(file)
          ? Option.getOrNull(decodeKept(readFileSync(file, "utf-8")))
          : null
        if (asks.length > 0 && r !== null && r.run === run.record.run) {
          save(name, { ...r, asks })
        }
        return
      }
      await stop()
      clear(name, run.record.run)
    },
  }
}
