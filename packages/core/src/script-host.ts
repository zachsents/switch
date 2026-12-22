// The scripts a machine's host runs for the core (scripts.ts). Each runs apart from the host, in a
// session of its own, its output straight to a log in its folder, under a shell that writes its exit
// code there when it ends. So a deploy or a host's restart (launchd stopping the core or the host)
// leaves it running, and the next host takes it up: the process table is its record (the shell's
// command line names the run), the rest is the core's (each spec's pid and restarts), so a host that
// dies just after a start never starts it twice. One a reboot or a kill stopped before it ended,
// with no exit code, is started again from the top. Its log is bounded as an extension's is
// (host.ts): past 5 MB it moves to `log.1`.
// On Linux a session isn't apart enough: a host systemd runs is ended with its whole cgroup, whatever
// the session, so each run is a scope of its own beside the host's unit. (To Dec 21 every script on
// the core's machine was killed at each release swap and began again from the top, 151 times in
// eight days, and one that waited out two swaps never could.)
// A script runs one copy at a time. All a run starts carries its mark (`SWITCH_RUN`, its id and
// set), so what outlives its shell is still known as its own: a child that ignores its parent's
// end, left when the shell alone was stopped (a signal to its pid: on Nov 24 every shell went so,
// the host started each script again, and a daily check's old Python fired beside its new one),
// or one that left the run's group. Stopping a run ends its group and all that carries its mark;
// it's started again, or another set of it started, once nothing of the copy before runs.
// On macOS a run is kept only within the login session its host runs in (its audit session): one
// started in a session since ended (a logout, a host that ran with no one logged in) runs on, but
// what the session gave it is gone, and with it the lookup of its own user (on Dec 8 a logout left
// every script so, and a backup's ssh failed with "No user exists for uid 501" for 42 hours, the
// next host keeping them as they were). Each run's session is kept beside it (`session.<gen>`);
// the host stops one from another session, or with none kept, and starts it again in its own.
import { dlopen, FFIType, ptr } from "bun:ffi"
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  truncateSync,
  watch,
} from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { yielding } from "@switch/agent"
import { endJob, intoJob, jobPids, posixShell, startedAt, terminate } from "@switch/agent/windows"
import { keepFile, writeFileAtomic } from "@switch/brain/files"
import { Option, Schema } from "effect"
import { removeWithin } from "switch-ext-kit"

import { scriptSpec } from "./link.ts"
import { shellSyntax, vet } from "./script-vet.ts"
import type { ScriptSpec, ToCore } from "./link.ts"
import type { Vetted } from "./script-vet.ts"

const MAX_LOG = 5 * 1024 * 1024
const STOP_GRACE_MS = 10_000
/** The lines of output `script.ended` carries. */
const ENDED_LINES = 20
/** How much of a log's end a tail reads. */
const TAIL_BYTES = 256 * 1024

// `$1` is the script, `$2` where its exit code goes once it ends on its own.
const WRAP = '"$1"; code=$?; printf %s "$code" > "$2.tmp"; mv "$2.tmp" "$2"'

// On Windows a run is its job (windows.ts): the shell waits for a line on stdin, sent once it's in
// its job, so nothing it starts is outside it. The job is what a process group and the mark are
// elsewhere: all the run started, found by name after the host that started it is gone, and ended
// whole. Its shell's pid and start are kept in the script's folder (`shell.<gen>`). The shell opens
// the log itself (`$3`): a file Windows opens to append can't be handed to a child.
const WINDOWS = process.platform === "win32"
const WRAP_WINDOWS = `read -r _; exec >>"$3" 2>&1; ${WRAP}`

/**
 * A script's file. A sh script (no `#!` of its own) gets `switch` as a shell function first, calling
 * the CLI by its path ($SWITCH_CLI): a script that sets its own PATH (`export PATH=/opt/homebrew/bin:…`)
 * would otherwise lose the host's bin, and with it every `switch event` it fires.
 */
export const runText = (run: string): string =>
  run.startsWith("#!")
    ? run
    : `#!/bin/sh\nswitch() { if [ -n "\${SWITCH_CLI:-}" ]; then "$SWITCH_CLI" "$@"; else command switch "$@"; fi; }\n${run}`

/** A run's exit code file, by its path under the scripts' folder. */
const CODE = /(?:^|[\\/])code\.\d+$/u

/** A run of a script: one per set. */
const runOf = (s: ScriptSpec) => `${s.id}:${s.gen}`

/** Starts a command in a systemd scope of its own; exec'd in place, so its pid is the one spawned. */
const SCOPE = ["systemd-run", "--user", "--scope", "--quiet", "--collect"]

/**
 * What a run's command starts with to live apart from this host: a scope, where the host is a systemd
 * service (its cgroup says so) and one can be made; else nothing, a session being enough. A systemd
 * that has the flag (254) is told to leave the command's `$1` alone, which it warns of otherwise.
 */
const scoped = (): readonly string[] => {
  if (
    process.platform !== "linux" ||
    !/\.service$/mu.test(readFileSync("/proc/self/cgroup", "utf-8"))
  ) {
    return []
  }
  const works = [
    [...SCOPE, "--expand-environment=no", "--"],
    [...SCOPE, "--"],
  ].find((argv) => {
    try {
      return Bun.spawnSync([...argv, "true"], { stdout: "ignore", stderr: "ignore" }).success
    } catch {
      return false
    }
  })
  return works ?? []
}

const decodeWant = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(scriptSpec)))

/** The mark a run gives all it starts: `<id>:<gen>`. */
const MARK = "SWITCH_RUN"

/** A process: its group, and its command line with its environment after it, where it shows. */
interface Seen {
  readonly pgid: number
  readonly command: string
}
type Table = ReadonlyMap<number, Seen>

// macOS shows a program's environment to its user, though not a platform binary's (sh, sleep);
// Linux shows every one's.
const PS =
  process.platform === "darwin"
    ? ["ps", "-A", "-E", "-ww", "-o", "pid=,pgid=,command="]
    : ["ps", "axeww", "-o", "pid=,pgid=,command="]

/** `ps`'s table, by pid. */
const tableOf = (listed: string): Table => {
  const out = new Map<number, Seen>()
  for (const row of listed.split("\n")) {
    const m = /^\s*(?<pid>\d+)\s+(?<pgid>\d+)\s+(?<command>.+?)\s*$/u.exec(row)
    if (m?.groups) {
      out.set(Number(m.groups.pid), {
        pgid: Number(m.groups.pgid),
        command: m.groups.command ?? "",
      })
    }
  }
  return out
}

/** Every process, by pid, read as the thread waits; on Windows none: runs are found by their jobs. */
const processes = (): Table => (WINDOWS ? new Map() : tableOf(Bun.spawnSync(PS).stdout.toString()))

/**
 * Every process, by pid, the thread free while `ps` runs. A host's look each tick ran it
 * synchronously on the core's thread (the core's own host is in its process): with the machine
 * busy, part of a 1.3 s stall (Dec 19 12:43).
 */
const processesLater = async (): Promise<Table> => {
  if (WINDOWS) {
    return new Map()
  }
  const ps = Bun.spawn(PS, { stdout: "pipe", stderr: "ignore" })
  const [listed] = await Promise.all([new Response(ps.stdout).text(), ps.exited])
  return tableOf(listed)
}

/** The number a command line gives after `at`. */
const numberAt = (command: string, at: number) => Number(/^\d+/u.exec(command.slice(at))?.[0])

/** A process of a script's, with the set it's from, and the group it's ended with, if it's in one. */
interface Copy {
  readonly pid: number
  readonly gen: number
  readonly group: number | null
  /** On Windows, the run's job it's in. */
  readonly job?: string
}

const signalGroup = (pid: number, sig: NodeJS.Signals) => {
  try {
    process.kill(-pid, sig)
  } catch {
    // Already gone.
  }
}

/** Each group whole, each copy in none by its pid. On Windows, each job whole, at once. */
const signal = (copies: readonly Copy[], sig: NodeJS.Signals) => {
  if (WINDOWS) {
    for (const job of new Set(copies.flatMap((c) => (c.job === undefined ? [] : [c.job])))) {
      endJob(job)
    }
    for (const c of copies.filter((x) => x.job === undefined)) {
      terminate(c.pid)
    }
    return
  }
  for (const group of new Set(copies.flatMap((c) => (c.group === null ? [] : [c.group])))) {
    signalGroup(group, sig)
  }
  for (const c of copies.filter((x) => x.group === null)) {
    try {
      process.kill(c.pid, sig)
    } catch {
      // Already gone.
    }
  }
}

/** `struct auditinfo_addr` (bsm/audit.h): its size, and where its session id (`ai_asid`) is. */
const AUDITINFO_BYTES = 48
const ASID_AT = 36

/**
 * The login session this process runs in, as macOS audits it (what `launchctl print gui/<uid>`
 * calls the domain's handle); null elsewhere, or if it can't be read.
 */
export const loginSession = (): string | null => {
  if (process.platform !== "darwin") {
    return null
  }
  try {
    const lib = dlopen("/usr/lib/libbsm.0.dylib", {
      getaudit_addr: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    })
    try {
      const info = new Uint8Array(AUDITINFO_BYTES)
      if (lib.symbols.getaudit_addr(ptr(info), AUDITINFO_BYTES) !== 0) {
        return null
      }
      return String(new DataView(info.buffer).getInt32(ASID_AT, true))
    } finally {
      lib.close()
    }
  } catch {
    return null
  }
}

/** The last `n` lines of a file, or "" without one. */
const lastLines = (file: string, n: number) => {
  if (!existsSync(file)) {
    return ""
  }
  const { size } = statSync(file)
  const fd = openSync(file, "r")
  try {
    const length = Math.min(size, TAIL_BYTES)
    const buf = Buffer.alloc(length)
    readSync(fd, buf, 0, length, size - length)
    return buf.toString("utf-8").trimEnd().split("\n").slice(-n).join("\n")
  } finally {
    closeSync(fd)
  }
}

export const makeScripts = (options: {
  /** The host's own folder: scripts keep theirs in `<root>/scripts/<id>`. */
  readonly root: string
  /** Each script's environment, before what the core gives it. */
  readonly env: () => Readonly<Record<string, string>>
  readonly emit: (m: ToCore) => void
  /** The login session runs belong to (loginSession); null keeps every run whatever its session. */
  readonly session?: string | null
}) => {
  const session = options.session === undefined ? loginSession() : options.session
  const dir = path.join(options.root, "scripts")
  mkdirSync(dir, { recursive: true })
  const wantFile = path.join(dir, "want.json")
  const wanted = new Map<string, ScriptSpec>()
  let apart = scoped()

  const folderOf = (id: string) => path.join(dir, id)
  const runFile = (id: string) => path.join(folderOf(id), "run")
  // One per run it was set for: a replaced run's end never reads as the next one's.
  const codeFile = (id: string, gen: number) => path.join(folderOf(id), `code.${gen}`)
  const logFile = (id: string) => path.join(folderOf(id), "log")
  /** A log's last lines, from the one it moved past its bound too: a log just moved is empty. */
  const lastOf = (id: string, lines: number) =>
    [lastLines(`${logFile(id)}.1`, lines), lastLines(logFile(id), lines)]
      .filter((t) => t !== "")
      .join("\n")
      .split("\n")
      .slice(-lines)
      .join("\n")
  const sessionFile = (id: string, gen: number) => path.join(folderOf(id), `session.${gen}`)
  /** A run from a login session other than this host's, or from before sessions were kept. */
  const strayOf = (s: ScriptSpec) =>
    session !== null &&
    (!existsSync(sessionFile(s.id, s.gen)) ||
      readFileSync(sessionFile(s.id, s.gen), "utf-8").trim() !== session)
  // This host's own starts and reported ends, each by run: what the core may not have heard yet.
  const starts = new Map<string, { readonly pid: number; readonly restarts: number }>()
  const told = new Set<string>()
  // Scripts with a stop under way: what's left of each is killed once the grace is up.
  const stopping = new Set<string>()

  // On Windows: each run's job, by the folder it's for, and its shell as `shell.<gen>` has it.
  const jobOf = (id: string, gen: number) =>
    `switch-run-${createHash("sha256").update(folderOf(id)).digest("hex").slice(0, 32)}-${gen}`
  const shellsOf = (id: string) => {
    const out: { readonly pid: number; readonly gen: number; readonly started: string }[] = []
    for (const name of existsSync(folderOf(id)) ? readdirSync(folderOf(id)) : []) {
      const gen = /^shell\.(?<gen>\d+)$/u.exec(name)?.groups?.gen
      if (gen !== undefined) {
        const [pid = "", started = ""] = readFileSync(path.join(folderOf(id), name), "utf-8").split(
          " ",
        )
        out.push({ pid: Number(pid), gen: Number(gen), started })
      }
    }
    return out
  }

  /** The shells running script `id`, each with the run it's for: by the command line WRAP gives it. */
  const runsOf = (id: string, procs: Table) => {
    if (WINDOWS) {
      return shellsOf(id).filter((r) => r.started !== "" && startedAt(r.pid) === r.started)
    }
    const named = `/bin/sh -c ${WRAP} script ${runFile(id)} ${path.join(folderOf(id), "code.")}`
    const out: { readonly pid: number; readonly gen: number }[] = []
    for (const [pid, p] of procs) {
      // As it starts, its scope's command still comes first (`apart`).
      const at = p.command.startsWith(SCOPE.join(" ")) ? p.command.indexOf(named) : 0
      if (at !== -1 && p.command.startsWith(named, at)) {
        out.push({ pid, gen: numberAt(p.command, at + named.length) })
      }
    }
    return out
  }
  const liveOf = (s: ScriptSpec, procs: Table) => runsOf(s.id, procs).find((r) => r.gen === s.gen)

  /** Its last pid and restarts: this host's start, else the core's record; null if never started. */
  const heldOf = (s: ScriptSpec) =>
    starts.get(runOf(s)) ?? (s.pid === undefined ? null : { pid: s.pid, restarts: s.restarts ?? 0 })

  const report = (s: ScriptSpec, pid: number, restarts: number, code?: number) => {
    options.emit({
      t: "script",
      id: s.id,
      gen: s.gen,
      pid,
      restarts,
      ...(code !== undefined && { code, tail: lastOf(s.id, ENDED_LINES) }),
    })
  }

  const start = (s: ScriptSpec, restarts: number) => {
    const folder = folderOf(s.id)
    // A new run starts clean; one started again keeps its log.
    if (restarts === 0) {
      removeWithin(dir, folder)
    }
    mkdirSync(folder, { recursive: true })
    const run = runFile(s.id)
    writeFileAtomic(run, runText(s.run), { mode: 0o700 })
    if (session !== null) {
      writeFileAtomic(sessionFile(s.id, s.gen), session)
    }
    if (WINDOWS) {
      startOnWindows(s, restarts, run)
      return
    }
    const out = openSync(logFile(s.id), "a")
    const code = codeFile(s.id, s.gen)
    const within = apart
    const child = Bun.spawn(
      [...within, ...yielding(["/bin/sh", "-c", WRAP, "script", run, code])],
      {
        cwd: folder,
        env: { ...options.env(), SWITCH_SCRIPT: s.name, [MARK]: runOf(s), ...s.env },
        detached: true,
        stdio: ["ignore", out, out],
      },
    )
    closeSync(out)
    child.unref()
    starts.set(runOf(s), { pid: child.pid, restarts })
    started += 1
    report(s, child.pid, restarts)
    const seen = async () => {
      await child.exited
      // No scope could be made for it (its shell writes a code whenever it ends): the next goes without.
      if (within.length > 0 && child.signalCode === null && !existsSync(code)) {
        apart = []
      }
      // Its end is seen at once, not at the next look.
      await settleSoon()
    }
    void seen()
  }

  const startOnWindows = (s: ScriptSpec, restarts: number, run: string) => {
    const shell = posixShell()
    if (shell === null) {
      appendFileSync(logFile(s.id), "No POSIX shell: Git for Windows isn't installed\n")
      writeFileAtomic(codeFile(s.id, s.gen), "127")
      report(s, 0, restarts)
      return
    }
    const child = Bun.spawn(
      [shell, "-c", WRAP_WINDOWS, "script", run, codeFile(s.id, s.gen), logFile(s.id)],
      {
        cwd: folderOf(s.id),
        env: { ...options.env(), SWITCH_SCRIPT: s.name, [MARK]: runOf(s), ...s.env },
        detached: true,
        stdio: ["pipe", "ignore", "ignore"],
      },
    )
    intoJob(jobOf(s.id, s.gen), child.pid)
    writeFileAtomic(
      path.join(folderOf(s.id), `shell.${s.gen}`),
      `${child.pid} ${startedAt(child.pid)}`,
    )
    void child.stdin.write("go\n")
    void child.stdin.end()
    child.unref()
    starts.set(runOf(s), { pid: child.pid, restarts })
    started += 1
    report(s, child.pid, restarts)
    void child.exited.then(settleSoon)
  }

  /**
   * Every process of script `id`, with its set: its runs' shells and their groups, what carries a
   * run's mark (in a group of its own or not), and the group of its last shell, `last`, once that
   * shell is gone and what it started isn't. No pid is given again while a group of that number
   * lives, so a group without its leader that holds a script's (its run, or what carries a
   * script's name, as a run from before the mark does) is still the one it led.
   */
  const copiesOf = (
    id: string,
    procs: Table,
    last?: { readonly pid: number; readonly gen: number },
  ) => {
    if (WINDOWS) {
      return shellsOf(id).flatMap((r) =>
        jobPids(jobOf(id, r.gen)).map((pid) => ({
          pid,
          gen: r.gen,
          group: null,
          job: jobOf(id, r.gen),
        })),
      )
    }
    const groups = new Map(runsOf(id, procs).map((r) => [r.pid, r.gen]))
    const mark = ` ${MARK}=${id}:`
    const run = ` ${runFile(id)}`
    if (
      last !== undefined &&
      !procs.has(last.pid) &&
      [...procs.values()].some(
        (p) =>
          p.pgid === last.pid && (p.command.includes(run) || p.command.includes(" SWITCH_SCRIPT=")),
      )
    ) {
      groups.set(last.pid, last.gen)
    }
    const out: Copy[] = []
    for (const [pid, p] of procs) {
      const inGroup = groups.get(p.pgid)
      const at = p.command.indexOf(mark)
      if (inGroup !== undefined) {
        out.push({ pid, gen: inGroup, group: p.pgid })
      } else if (at !== -1) {
        out.push({ pid, gen: numberAt(p.command, at + mark.length), group: null })
      }
    }
    return out
  }

  /**
   * What runs of script `id` beside `s`'s live run: another set's, and what its run left when the
   * shell alone was stopped. What a run that ended on its own left goes with the next set or the
   * script's retirement; without `s` (no longer wanted), all of it.
   */
  const leftOf = (id: string, procs: Table, s: ScriptSpec | undefined) => {
    if (s === undefined) {
      return copiesOf(id, procs)
    }
    const held = heldOf(s)
    // Its live run is cut too when it's from another login session.
    const live = liveOf(s, procs) !== undefined
    const cut = (live ? strayOf(s) : s.ended !== true) && !existsSync(codeFile(id, s.gen))
    return copiesOf(id, procs, held === null ? undefined : { pid: held.pid, gen: s.gen }).filter(
      (c) => c.gen !== s.gen || cut,
    )
  }

  /** Asks what's left of script `id` to end, and kills what still is after the grace. */
  const stop = (id: string, left: readonly Copy[]) => {
    if (left.length === 0 || stopping.has(id)) {
      return
    }
    stopping.add(id)
    signal(left, "SIGTERM")
    setTimeout(() => {
      void processesLater().then((procs) => {
        stopping.delete(id)
        signal(leftOf(id, procs, wanted.get(id)), "SIGKILL")
        return null
      })
    }, STOP_GRACE_MS)
  }

  /** One script as it stands: ended on its own, still running, or started again. */
  const settleOne = (s: ScriptSpec, procs: Table) => {
    const left = leftOf(s.id, procs, s)
    stop(s.id, left)
    if (s.ended === true || liveOf(s, procs) !== undefined) {
      return
    }
    const held = heldOf(s)
    const code = codeFile(s.id, s.gen)
    if (existsSync(code)) {
      if (!told.has(runOf(s))) {
        told.add(runOf(s))
        report(s, held?.pid ?? 0, held?.restarts ?? 0, Number(readFileSync(code, "utf-8")))
      }
      return
    }
    // Started once nothing of the copy before it runs: never two at once.
    if (left.length > 0) {
      return
    }
    start(s, held === null ? 0 : held.restarts + 1)
  }

  const settle = (procs: Table) => {
    for (const s of wanted.values()) {
      settleOne(s, procs)
    }
  }

  /** Runs started by this host: a table read from before one doesn't show it. */
  let started = 0
  let settling: Promise<void> | null = null
  let again = false
  /**
   * Every script settled against a table read off the thread, one look at a time; a look asked for
   * meanwhile is one more after it, and a table a start came during is read again.
   */
  const settleSoon = async (): Promise<void> => {
    if (settling !== null) {
      again = true
      await settling
      return
    }
    const look = async (): Promise<void> => {
      again = false
      const at = started
      const procs = await processesLater()
      if (started !== at) {
        again = true
      } else if (wanted.size > 0) {
        settle(procs)
      }
      if (again) {
        await look()
      }
    }
    settling = look().finally(() => {
      settling = null
    })
    await settling
  }

  // A run's shell writes its exit code as it ends (`WRAP`): that file landing is the end of a run
  // this host didn't start (one from the host before it), seen at once as a spawned one's is.
  const ends = watch(dir, { recursive: true }, (_, name) => {
    if (typeof name === "string" && CODE.test(name) && wanted.size > 0) {
      void settleSoon()
    }
  })
  ends.on("error", () => {
    ends.close()
  })

  /** Each tick: what ended or stopped with no word (a kill, a reboot), and logs past their bound. */
  const tick = async () => {
    if (wanted.size === 0) {
      return
    }
    await settleSoon()
    for (const s of wanted.values()) {
      const log = logFile(s.id)
      if (existsSync(log) && statSync(log).size > MAX_LOG) {
        copyFileSync(log, `${log}.1`)
        truncateSync(log, 0)
      }
    }
  }

  /** What the core wants run (or kept): the rest stop and go; each one's state goes back to it. */
  const want = (specs: readonly ScriptSpec[]) => {
    const procs = processes()
    const ids = new Set(specs.map((s) => s.id))
    for (const id of readdirSync(dir)) {
      if (id !== "want.json" && !ids.has(id)) {
        stop(id, leftOf(id, procs, undefined))
        removeWithin(dir, folderOf(id))
      }
    }
    wanted.clear()
    told.clear()
    for (const s of specs) {
      wanted.set(s.id, s)
    }
    keepFile(wantFile, JSON.stringify(specs))
    settle(procs)
    for (const s of specs) {
      const live = liveOf(s, procs)
      if (live !== undefined) {
        report(s, live.pid, heldOf(s)?.restarts ?? 0)
      }
    }
  }

  const tail = (id: string, lines: number) => (existsSync(folderOf(id)) ? lastOf(id, lines) : null)

  // What the core last wanted, before it's reached: a script that ended or stopped while no host
  // ran is seen to now. One that won't read is no list: nothing is stopped until the core says.
  if (existsSync(wantFile)) {
    const last = decodeWant(readFileSync(wantFile, "utf-8"))
    if (Option.isSome(last)) {
      want(last.value)
    }
  }

  /** What's wrong with a script with this run, here (script-vet.ts); nothing on Windows. */
  const vetRun = async (run: string): Promise<Vetted> => {
    if (WINDOWS) {
      return { problems: [], kills: null }
    }
    const env = options.env()
    return await vet(run, {
      home: env.HOME ?? process.env.HOME ?? "/",
      which: (name) => Bun.which(name, { PATH: env.PATH ?? "/usr/bin:/bin" }),
      syntax: shellSyntax,
    })
  }

  return {
    want,
    tick,
    tail,
    vet: vetRun,
    close: () => {
      ends.close()
    },
  }
}
