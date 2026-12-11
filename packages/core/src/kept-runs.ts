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

/** Whether a process of this pid runs (or waits to be reaped). */
const exists = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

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
  /** A run's end, as the host lets it go: left running if the host leaves, its record cleared otherwise. */
  readonly release: (name: string, run: KeptRun, stop: () => Promise<void>) => Promise<void>
}

export const keptRuns = (
  root: string,
  options: {
    readonly session: string | null
    readonly host?: string
    /** On a Mac, the host's code: this one's, and whether another's is still on disk. */
    readonly code?: { readonly id: string; readonly present: (id: string) => boolean }
  },
): KeptRuns => {
  const dir = path.join(root, "kept")
  const supported = process.platform === "darwin"
  const self = options.host ?? hostOf(process.pid)
  const recordFile = (name: string) => path.join(dir, `${name}.json`)
  // Each is in the host's process records too (localMachine's), which this host clears for those it
  // takes up before it reaps: a host from before kept runs, as a rollback brings back, stops them as
  // left behind, rather than starting each again beside it.
  const procFile = (pid: number) => path.join(root, "procs", `${pid}.json`)
  const pipesOf = (name: string, run: number) => ({
    input: path.join(dir, `${name}.${run}.in`),
    output: path.join(dir, `${name}.${run}.out`),
  })
  let leaving = false
  /** Each attached run's relay off its output pipe, stopped as the host leaves. */
  const relays = new Set<ReturnType<typeof Bun.spawn>>()

  const clear = (name: string, run: number) => {
    const p = pipesOf(name, run)
    rmSync(p.input, { force: true })
    rmSync(p.output, { force: true })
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
    const sink = Bun.file(pipes.input).writer()
    // Its output pipe is read by a `cat` of the host's own: Bun's stream of a named pipe stalls once
    // a write fills the pipe (an extension's tool list does), and node's ReadStream holds a thread
    // of a pool of four per pipe, so a fifth run's output never comes. A child's stdout pipe has neither.
    const relay = Bun.spawn(["/bin/cat", pipes.output], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    })
    relays.add(relay)
    void relay.exited.then(() => relays.delete(relay))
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
      stdout: relay.stdout,
      stderr: new ReadableStream<Uint8Array>({
        start: (c) => {
          c.close()
        },
      }),
      exited: exited.then((code) => {
        open = false
        relay.kill()
        void toPipe((): number | Promise<number> => sink.end())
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
  const ending = async (record: Kept, looks = 0): Promise<number> => {
    // A signal 0 each look, cheap; its start (a `ps`) only now and then, for a pid given again.
    const here = looks % CHECK_EVERY === 0 ? lives(record.pid, record.started) : exists(record.pid)
    if (!here) {
      return -1
    }
    // gap-filler: a run taken up from a host before isn't this one's child, so nothing tells its end.
    await Bun.sleep(LOOK_MS)
    return await ending(record, looks + 1)
  }

  // What a host before left: runs still going, in this login session, from a host that's gone.
  const left = new Map<string, Kept>()
  /** Runs whose pipes stay: those left here, and another live host's. */
  const kept = new Map<string, Kept>()
  if (supported) {
    mkdirSync(dir, { recursive: true })
    // A host that ended without leaving left its relays blocked on a run's pipe, orphaned: each would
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
      [...kept].flatMap(([name, r]) => [`${name}.${r.run}.in`, `${name}.${r.run}.out`]),
    )
    for (const f of readdirSync(dir).filter((x) => /\.(?:in|out)$/u.test(x) && !named.has(x))) {
      rmSync(path.join(dir, f), { force: true })
    }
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
      // Both ways read and write, so neither pipe ends with the host's end of it.
      const input = openSync(pipes.input, constants.O_RDWR)
      const output = openSync(pipes.output, constants.O_RDWR)
      const err = openSync(o.log, "a")
      let child: ReturnType<typeof Bun.spawn>
      try {
        child = Bun.spawn(launched(argv, o.urgent), {
          cwd: o.cwd,
          env: { ...o.env },
          detached: true,
          stdio: [input, output, err],
        })
      } finally {
        closeSync(input)
        closeSync(output)
        closeSync(err)
      }
      const record: Kept = {
        pid: child.pid,
        started: startOf(child.pid),
        run: o.run,
        spec: o.spec,
        commit: o.commit,
        session: options.session,
        host: self,
        follows: [],
        ...(options.code !== undefined && { code: options.code.id }),
      }
      writeFileAtomic(recordFile(name), JSON.stringify(record))
      mkdirSync(path.dirname(procFile(child.pid)), { recursive: true })
      writeFileAtomic(
        procFile(child.pid),
        JSON.stringify({ pid: child.pid, started: record.started }),
      )
      return { proc: attach(name, record, child.exited), record }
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
      left.delete(name)
      const record = { ...r, host: self }
      writeFileAtomic(recordFile(name), JSON.stringify(record))
      writeFileAtomic(procFile(r.pid), JSON.stringify({ pid: r.pid, started: r.started }))
      return { proc: attach(name, record, ending(record)), record }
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
        writeFileAtomic(file, JSON.stringify({ ...r, follows: types }))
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
      // Stopped while blocked reading, a relay takes nothing more off a pipe: what a run writes after
      // waits there for the next host's.
      for (const relay of relays) {
        relay.kill()
      }
    },
    release: async (name, run, stop) => {
      if (leaving && lives(run.record.pid, run.record.started)) {
        return
      }
      await stop()
      clear(name, run.record.run)
    },
  }
}
