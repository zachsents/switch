// Jobs on this machine, by name: one it started (`start`), detached so it outlives the extension,
// with its output in a log and its exit code in a file beside it; or one already running that it
// was told to watch (`adopt`), by pid or by words in its command line. Each is known by its pid and
// that process's start time, so a reused pid is never taken for it. What it knows is kept in its
// folder (jobs.json); a job's own files live outside it, as the job outlives the extension.
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  closeSync,
  rmSync,
  statSync,
} from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { writeFileAtomic } from "switch-ext-kit"

import { run } from "./probe.ts"

const STATE = "jobs.json"
/** Where the jobs it starts keep their logs and exit codes. */
const HOME = path.join(homedir(), ".local", "state", "switch-hosts")
/** An ended job is listed this long, then forgotten (and a started one's files removed). */
const KEEP_MS = 3 * 24 * 3_600_000
const TAIL_BYTES = 256 * 1024

export interface Ended {
  readonly at: number
  /** Its exit code, when it was started here; null when it was adopted, as no one is told. */
  readonly exit: number | null
  readonly tail: readonly string[]
}

export interface Job {
  readonly name: string
  readonly pid: number
  /** Its process's start time as ps says it: the pid is this job's only while it matches. */
  readonly started: string
  readonly startedAt: number
  readonly command: string
  readonly cwd: string | null
  readonly log: string | null
  readonly exitFile: string | null
  readonly by: "start" | "adopt"
  readonly work: string | null
  /** The space a turn is woken in when it ends; null for none. */
  readonly space: string | null
  readonly notify: boolean
  ended?: Ended
}

const NAME = /^[\w.-]{1,64}$/u

const load = (): Job[] => {
  try {
    const kept: unknown = JSON.parse(readFileSync(STATE, "utf-8"))
    // Its own file, written by `save` alone.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return Array.isArray(kept) ? (kept as Job[]) : []
  } catch {
    return []
  }
}

let jobs: Job[] = load()

const save = () => {
  writeFileAtomic(STATE, `${JSON.stringify(jobs, null, 2)}\n`)
}

export const all = (): readonly Job[] => jobs
export const named = (name: string) => jobs.find((j) => j.name === name)

/** A process's start time, or null when there's no such process. */
const startOf = (pid: number) => {
  const started = run(["ps", "-o", "lstart=", "-p", String(pid)])?.trim() ?? ""
  return started === "" ? null : started
}

export const alive = (j: Job) => startOf(j.pid) === j.started

export interface Proc {
  readonly pid: number
  readonly ppid: number
  readonly elapsedS: number
  readonly cpuPct: number
  readonly memoryMb: number
  readonly command: string
}

/** `[[dd-]hh:]mm:ss` in seconds. */
const seconds = (etime: string) => {
  const [days, rest] = etime.includes("-") ? etime.split("-") : ["0", etime]
  const parts = (rest ?? "").split(":").map(Number).toReversed()
  return Number(days) * 86_400 + (parts[0] ?? 0) + (parts[1] ?? 0) * 60 + (parts[2] ?? 0) * 3600
}

/** Every process, as ps lists them on Linux and macOS alike. */
export const processes = (): Proc[] => {
  const out = run(["ps", "-A", "-o", "pid=,ppid=,etime=,pcpu=,rss=,args="])
  if (out === null) {
    return []
  }
  return out.split("\n").flatMap((line) => {
    const m =
      /^\s*(?<pid>\d+)\s+(?<ppid>\d+)\s+(?<etime>\S+)\s+(?<cpu>[\d.]+)\s+(?<rss>\d+)\s+(?<args>.*)$/u.exec(
        line,
      )
    const g = m?.groups
    if (g === undefined) {
      return []
    }
    return [
      {
        pid: Number(g.pid),
        ppid: Number(g.ppid),
        elapsedS: seconds(g.etime ?? "0"),
        cpuPct: Number(g.cpu),
        memoryMb: Math.round(Number(g.rss) / 1024),
        command: (g.args ?? "").slice(0, 300),
      },
    ]
  })
}

/** Processes whose command line holds every word of `words`, not this extension's own looking. */
export const matching = (words: string, procs = processes()) => {
  const want = words
    .toLowerCase()
    .split(/\s+/u)
    .filter((w) => w !== "")
  return procs.filter(
    (p) =>
      p.pid !== process.pid &&
      !p.command.startsWith("ps -A -o") &&
      want.every((w) => p.command.toLowerCase().includes(w)),
  )
}

// A terminal's colours and cursor moves.
// oxlint-disable-next-line no-control-regex
const ANSI = /\u001B\[[\d;?]*[A-Za-z]/gu

/** A log the caller named that can't be read (no such file, a folder): theirs to fix, not this extension failing. */
export class Unreadable extends Error {}

const NOT_A_LOG = new Set(["ENOENT", "ENOTDIR", "EISDIR", "EACCES"])

/** A file's last `lines` lines, as a terminal would have left them (a progress bar's last state). */
export const tail = (file: string, lines: number): string[] => {
  let fd: number | null = null
  try {
    const { size } = statSync(file)
    const start = Math.max(0, size - TAIL_BYTES)
    const buf = Buffer.alloc(size - start)
    fd = openSync(file, "r")
    readSync(fd, buf, 0, buf.length, start)
    const got = buf
      .toString("utf-8")
      .replaceAll(ANSI, "")
      .split("\n")
      .map((l) => l.slice(l.lastIndexOf("\r", l.length - 2) + 1).trimEnd())
    if (got.at(-1) === "") {
      got.pop()
    }
    return got.slice(-lines)
  } catch (error) {
    const why = `can't read ${file}: ${error instanceof Error ? error.message : String(error)}`
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    throw code !== undefined && NOT_A_LOG.has(code)
      ? new Unreadable(why, { cause: error })
      : new Error(why, { cause: error })
  } finally {
    if (fd !== null) {
      closeSync(fd)
    }
  }
}

const expand = (p: string) => (p.startsWith("~/") ? path.join(homedir(), p.slice(2)) : p)

/** The folder a job runs in: the one given, else the home folder. */
export const folderOf = (cwd: string | null) => expand(cwd ?? homedir())

const free = (name: string) => {
  if (!NAME.test(name)) {
    throw new Error(`a job's name is letters, digits, . _ or -, at most 64: ${name}`)
  }
  const was = named(name)
  if (was !== undefined && was.ended === undefined && alive(was)) {
    throw new Error(`${name} is already running (pid ${was.pid})`)
  }
}

interface Asked {
  readonly work: string | null
  readonly space: string | null
  readonly notify: boolean
}

const keep = (j: Job) => {
  jobs = [...jobs.filter((x) => x.name !== j.name), j]
  save()
  return j
}

// The job runs in a subshell left in the background, which the shell that started it leaves to
// init as it exits: the host's stop of this extension (its process tree) never reaches it. At a
// lower priority than what serves the user: utility QoS on a Mac, nice 10 on Linux.
const LAUNCH = `cd "$1" || exit 1
( ${process.platform === "darwin" ? "/usr/sbin/taskpolicy -c utility" : "nice -n 10"} sh -c "$2"; echo $? > "$4" ) >>"$3" 2>&1 </dev/null &
echo $!`

/** Starts `command` in `cwd` as the job `name`. */
export const start = (name: string, command: string, cwd: string | null, asked: Asked): Job => {
  free(name)
  const dir = folderOf(cwd)
  if (!existsSync(dir)) {
    throw new Error(`no such folder: ${dir}`)
  }
  const files = path.join(HOME, `${name}-${Date.now()}`)
  mkdirSync(files, { recursive: true })
  const log = path.join(files, "log")
  const exitFile = path.join(files, "exit")
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) {
      env[k] = v
    }
  }
  // Its mark: the work it ran for, which a Mac's runaway stopper and the load tools know it by.
  if (asked.work !== null) {
    env.SWITCH_WORK = asked.work
  }
  const p = Bun.spawnSync(["sh", "-c", LAUNCH, "sh", dir, command, log, exitFile], {
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  })
  const pid = Number(p.stdout.toString().trim())
  if (p.exitCode !== 0 || !Number.isInteger(pid) || pid <= 0) {
    throw new Error(`it didn't start: ${p.stderr.toString().trim() || `exit ${p.exitCode}`}`)
  }
  // Gone already when started is null: what it said is in its log, and the check tells of its end.
  return keep({
    name,
    pid,
    started: startOf(pid) ?? "",
    startedAt: Date.now(),
    command,
    cwd: dir,
    log,
    exitFile,
    by: "start",
    ...asked,
  })
}

/** Watches a process already running as the job `name`: by `pid`, or the one `match` finds. */
export const adopt = (
  name: string,
  by: { readonly pid?: number; readonly match?: string },
  log: string | null,
  asked: Asked,
): Job => {
  free(name)
  const procs = processes()
  let proc: Proc | undefined
  if (by.pid !== undefined) {
    proc = procs.find((p) => p.pid === by.pid)
    if (proc === undefined) {
      throw new Error(`no process ${by.pid}`)
    }
  } else if (by.match === undefined) {
    throw new Error("give a pid or a match")
  } else {
    const found = matching(by.match, procs)
    // The tree's top: what a match's children also match (sh -c, then the program) is one job.
    const pids = new Set(found.map((p) => p.pid))
    const tops = found.filter((p) => !pids.has(p.ppid))
    if (tops.length !== 1) {
      const which = tops.map((p) => `${p.pid} ${p.command.slice(0, 100)}`).join("; ")
      throw new Error(
        tops.length === 0
          ? `no process matches ${by.match}`
          : `${tops.length} processes match, give a pid: ${which}`,
      )
    }
    ;[proc] = tops
  }
  if (proc === undefined) {
    throw new Error("no such process")
  }
  const started = startOf(proc.pid)
  if (started === null) {
    throw new Error(`process ${proc.pid} has ended`)
  }
  const file = log === null ? null : expand(log)
  if (file !== null && !existsSync(file)) {
    throw new Error(`no such log: ${file}`)
  }
  return keep({
    name,
    pid: proc.pid,
    started,
    startedAt: Date.now() - proc.elapsedS * 1000,
    command: proc.command,
    cwd: null,
    log: file,
    exitFile: null,
    by: "adopt",
    ...asked,
  })
}

const exitOf = (j: Job) => {
  if (j.exitFile === null) {
    return null
  }
  const code = Math.trunc(
    Number(
      (() => {
        try {
          return readFileSync(j.exitFile, "utf-8")
        } catch {
          return ""
        }
      })(),
    ),
  )
  return Number.isNaN(code) ? null : code
}

/** When a job started here ended: its exit file's time, as the look may come a moment after. */
const endOf = (j: Job) => {
  try {
    return j.exitFile === null ? null : statSync(j.exitFile).mtimeMs
  } catch {
    return null
  }
}

const lastLines = (j: Job, n: number) => {
  if (j.log === null) {
    return []
  }
  try {
    return tail(j.log, n)
  } catch {
    return []
  }
}

/** Looks at each running job: those that ended since, and forgets the long ended. */
export const check = (): Job[] => {
  const now = Date.now()
  const ended: Job[] = []
  for (const j of jobs) {
    if (j.ended === undefined && !alive(j)) {
      j.ended = { at: endOf(j) ?? now, exit: exitOf(j), tail: lastLines(j, 15) }
      ended.push(j)
    }
  }
  const old = jobs.filter((j) => j.ended !== undefined && now - j.ended.at > KEEP_MS)
  for (const j of old) {
    // Only a job's own folder in HOME, whatever the state file says its log is.
    if (j.by === "start" && j.log !== null && path.dirname(path.dirname(j.log)) === HOME) {
      rmSync(path.dirname(j.log), { recursive: true, force: true })
    }
  }
  if (ended.length > 0 || old.length > 0) {
    jobs = jobs.filter((j) => !old.includes(j))
    save()
  }
  return ended
}

/** Stops a running job (SIGTERM to it and what it started), or forgets an ended one. */
export const forget = (name: string, stop: boolean) => {
  const j = named(name)
  if (j === undefined) {
    throw new Error(`no job ${name}`)
  }
  if (j.ended === undefined && alive(j)) {
    if (!stop) {
      throw new Error(`${name} is running (pid ${j.pid}): stop: true ends it`)
    }
    // It and all it started, the deepest first.
    const procs = processes()
    const tree = [j.pid]
    // Grows as it goes: each one's children join the end.
    for (const parent of tree) {
      tree.push(...procs.filter((p) => p.ppid === parent).map((p) => p.pid))
    }
    for (const pid of tree.toReversed()) {
      try {
        process.kill(pid, "SIGTERM")
      } catch {
        // Gone already.
      }
    }
    return { name, stopped: j.pid }
  }
  jobs = jobs.filter((x) => x.name !== name)
  save()
  return { name, forgotten: true }
}

/** How long, said short. */
export const took = (ms: number) => {
  const s = Math.round(ms / 1000)
  if (s < 120) {
    return `${s} s`
  }
  if (s < 7200) {
    return `${Math.round(s / 60)} min`
  }
  return `${Math.round(s / 360) / 10} h`
}
