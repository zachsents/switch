// A printer's camera cut off while its status connection stays up: every new camera connection
// failing with "No route to host" (or the like) for minutes on end while the MQTT session to the same
// printer carries on, until the extension restarts. Its records on Dec 12 showed one cause: macOS's
// Local Network privacy refusing ffmpeg once the host that started this extension had left for a
// swap, as ffmpeg was judged by that host; each run is now a launchd job of its own (the host's
// kept-runs.ts). This only watches and records: once such a streak passes AFTER_MS while the
// printer's status is up, it records one printers.camera_unreachable with what tells the causes apart (this process and the one responsible
// for it, whether a fresh connection from this process, from a process it spawns and from one launchd
// starts outside it gets through, and the system log's lines about it), and one
// printers.camera_unreachable_ended when the streak ends. It never retries, restarts or hides anything,
// and its probes only open a TCP connection to the camera port and close it: nothing is sent.
import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"

/** A streak this long, with the status connection up, is an episode. */
export const AFTER_MS = 120_000
/** An open episode whose camera hasn't tried for this long has ended (no one holds the camera). */
export const IDLE_MS = 120_000
const PROBE_MS = 5000
const LOG_LINES = 40

/** A failure that says the camera's address can't be reached at all, as opposed to a refusal or a timeout. */
export const isUnreachable = (problem: string) =>
  /no route to host|ehostunreach|host is down|ehostdown|network is unreachable|enetunreach|operation not permitted|eperm\b/iu.test(
    problem,
  )

export interface Probe {
  readonly ok: boolean
  readonly detail: string
}

export interface ProcessFacts {
  readonly pid: number
  readonly ppid: number
  readonly parent: string | null
  /** The process macOS holds responsible for this one (its permissions, Local Network among them). */
  readonly responsible: number | null
  readonly responsibleAlive: boolean | null
  readonly responsibleCommand: string | null
}

export interface Diagnosis {
  readonly process: ProcessFacts
  readonly probes: {
    readonly extension: Probe
    readonly child: Probe
    readonly outside: Probe
  }
  readonly log: readonly string[]
}

export interface Probes {
  readonly process: () => Promise<ProcessFacts>
  /** A new connection from this process. */
  readonly extension: (host: string, port: number) => Promise<Probe>
  /** A new connection from a process this one spawns. */
  readonly child: (host: string, port: number) => Promise<Probe>
  /** A new connection from a process launchd starts, outside this one's tree. */
  readonly outside: (host: string, port: number) => Promise<Probe>
  /** The system log's last lines naming these pids from the Local Network side. */
  readonly log: (pids: readonly number[], sinceMs: number) => Promise<readonly string[]>
}

const words = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Runs a command to its end (or `ms`), with its exit code and output. */
const run = async (cmd: string, args: readonly string[], ms: number) => {
  const { promise, resolve } = Promise.withResolvers<{ code: number | null; out: string }>()
  let out = ""
  const child = spawn(cmd, [...args], { stdio: ["ignore", "pipe", "pipe"] })
  const timer = setTimeout(() => {
    child.kill("SIGKILL")
  }, ms)
  child.stdout.on("data", (c: Buffer) => {
    out = (out + c.toString("utf-8")).slice(-20_000)
  })
  child.stderr.on("data", (c: Buffer) => {
    out = (out + c.toString("utf-8")).slice(-20_000)
  })
  child.on("error", (error) => {
    clearTimeout(timer)
    resolve({ code: null, out: words(error) })
  })
  child.on("close", (code) => {
    clearTimeout(timer)
    resolve({ code, out })
  })
  return await promise
}

const psLine = async (pid: number) => {
  const r = await run("/bin/ps", ["-o", "lstart=,command=", "-p", String(pid)], 5000)
  const line = r.out.trim()
  return r.code === 0 && line !== "" ? line.slice(0, 500) : null
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: there, someone else's.
    return error instanceof Error && "code" in error && error.code === "EPERM"
  }
}

/** The responsible pid, from libsystem's responsibility_get_pid_responsible_for_pid (macOS only). */
const responsibleFor = async (pid: number): Promise<number | null> => {
  if (process.platform !== "darwin") {
    return null
  }
  try {
    const { dlopen, FFIType } = await import("bun:ffi")
    const lib = dlopen("/usr/lib/libSystem.B.dylib", {
      responsibility_get_pid_responsible_for_pid: { args: [FFIType.i32], returns: FFIType.i32 },
    })
    const r = lib.symbols.responsibility_get_pid_responsible_for_pid(pid)
    lib.close()
    return r > 0 ? r : null
  } catch {
    return null
  }
}

const ncProbe = (r: { code: number | null; out: string }): Probe => ({
  ok: r.code === 0,
  detail: (r.out.trim() || (r.code === null ? "no answer" : `exit ${r.code}`)).slice(0, 500),
})

const ncArgs = (host: string, port: number) => [
  "-z",
  "-v",
  "-G",
  String(PROBE_MS / 1000),
  "-w",
  String(PROBE_MS / 1000),
  host,
  String(port),
]

const esc = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

export const realProbes: Probes = {
  process: async () => {
    const { pid, ppid } = process
    const responsible = await responsibleFor(pid)
    return {
      pid,
      ppid,
      parent: await psLine(ppid),
      responsible,
      responsibleAlive: responsible === null ? null : alive(responsible),
      responsibleCommand: responsible === null ? null : await psLine(responsible),
    }
  },
  extension: async (host, port) => {
    const { promise, resolve } = Promise.withResolvers<Probe>()
    const socket = net.connect({ host, port })
    socket.setTimeout(PROBE_MS)
    socket.on("connect", () => {
      socket.destroy()
      resolve({ ok: true, detail: "connected" })
    })
    socket.on("timeout", () => {
      socket.destroy()
      resolve({ ok: false, detail: "timed out" })
    })
    socket.on("error", (error: NodeJS.ErrnoException) => {
      resolve({
        ok: false,
        detail:
          error.code === undefined || error.code === ""
            ? error.message
            : `${error.code}: ${error.message}`,
      })
    })
    return await promise
  },
  child: async (host, port) => ncProbe(await run("/usr/bin/nc", ncArgs(host, port), PROBE_MS * 3)),
  outside: async (host, port) => {
    // A one-shot launchd job in this user's domain: launchd its parent, itself responsible.
    const dir = mkdtempSync(path.join(tmpdir(), "printers-reach-"))
    const label = `switch.printers.reach.${process.pid}.${Date.now()}`
    const out = path.join(dir, "out")
    const plist = path.join(dir, `${label}.plist`)
    const script = `/usr/bin/nc ${ncArgs(host, port).join(" ")} 2>&1; echo "exit=$?"`
    writeFileSync(
      plist,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${esc(label)}</string>
<key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>${esc(script)}</string></array>
<key>StandardOutPath</key><string>${esc(out)}</string>
<key>StandardErrorPath</key><string>${esc(out)}</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><false/>
</dict></plist>
`,
    )
    const uid = process.getuid?.() ?? 0
    let domain = ""
    let loaded = ""
    try {
      for (const d of [`gui/${uid}`, `user/${uid}`]) {
        // One domain, then the other: sequential on purpose.
        // oxlint-disable-next-line no-await-in-loop
        const r = await run("/bin/launchctl", ["bootstrap", d, plist], 10_000)
        loaded = r.out.trim()
        if (r.code === 0) {
          domain = d
          break
        }
      }
      if (domain === "") {
        return { ok: false, detail: `launchd job didn't start: ${loaded}`.slice(0, 500) }
      }
      const until = Date.now() + PROBE_MS * 3
      let text = ""
      while (Date.now() < until) {
        try {
          text = readFileSync(out, "utf-8")
        } catch {
          text = ""
        }
        const m = /exit=(?<code>\d+)/u.exec(text)
        if (m?.groups?.code !== undefined) {
          return ncProbe({
            code: Number(m.groups.code),
            out: text.replace(/exit=\d+\s*$/u, ""),
          })
        }
        // A wait for the job's own output, bounded by `until`.
        // oxlint-disable-next-line no-await-in-loop
        await Bun.sleep(200)
      }
      return { ok: false, detail: `launchd job gave no answer: ${text.trim()}`.slice(0, 500) }
    } finally {
      if (domain !== "") {
        await run("/bin/launchctl", ["bootout", `${domain}/${label}`], 10_000)
      }
      rmSync(dir, { recursive: true, force: true })
    }
  },
  log: async (pids, sinceMs) => {
    if (process.platform !== "darwin") {
      return []
    }
    // A pid as a whole number in the message ("signing identifier for 65227", "pid=65227").
    const named = pids.map((p) => String.raw`eventMessage MATCHES "(?s).*\b${p}\b.*"`).join(" OR ")
    const own = pids.map((p) => `processID == ${p}`).join(" OR ")
    const from =
      'subsystem BEGINSWITH "com.apple.networkextension" OR process == "nehelper" OR process == "UserEventAgent" OR subsystem == "com.apple.runningboard"'
    const r = await run(
      "/usr/bin/log",
      [
        "show",
        "--style",
        "compact",
        "--last",
        `${Math.max(60, Math.ceil(sinceMs / 1000))}s`,
        "--predicate",
        `((${named}) AND (${from})) OR ${own}`,
      ],
      90_000,
    )
    if (r.code !== 0) {
      return [`log show failed: ${r.out.trim().slice(0, 300)}`]
    }
    return collapse(r.out.split("\n").filter((l) => /^\d{4}-\d\d-\d\d /u.test(l)))
      .slice(-LOG_LINES)
      .map((l) => l.slice(0, 400))
  },
}

/**
 * Log lines with the same message (the same process saying the same thing, every few seconds) as
 * one, at its last time, with how many there were.
 */
const logKey = (l: string) => l.replace(/^\S+ \S+ \S+ (?<who>[^[]*)\[\d+:[0-9a-f]+\]/u, "$<who>")
export const collapse = (lines: readonly string[]) => {
  const counts = new Map<string, number>()
  for (const l of lines) {
    counts.set(logKey(l), (counts.get(logKey(l)) ?? 0) + 1)
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const l of lines.toReversed()) {
    const k = logKey(l)
    if (!seen.has(k)) {
      seen.add(k)
      const n = counts.get(k) ?? 1
      out.push(n > 1 ? `${l} (x${n})` : l)
    }
  }
  return out.toReversed()
}

/** How long before an episode's detection the log is read. */
const LOG_BACK_MS = 300_000

export interface Began {
  readonly printer: string
  readonly name: string
  readonly ip: string
  readonly port: number
  readonly error: string
  readonly since: number
  readonly forMs: number
  readonly failures: number
  readonly diagnosis: Diagnosis
}
export interface Ended {
  readonly printer: string
  readonly name: string
  readonly ip: string
  readonly port: number
  readonly error: string
  readonly since: number
  readonly forMs: number
  readonly failures: number
  readonly reason: string
}

export interface ReachOptions {
  readonly printer: string
  readonly name: () => string
  readonly host: () => string
  readonly port: number
  /** Whether its status connection is up now. */
  readonly online: () => boolean
  readonly began: (b: Began) => void
  readonly ended: (e: Ended) => void
  readonly probes?: Probes
  readonly afterMs?: number
  readonly idleMs?: number
  readonly now?: () => number
}

/** One printer's camera, watched for an unreachable streak while its status is up. */
export class Reach {
  private readonly o: ReachOptions
  private since: number | undefined
  private last = 0
  private failures = 0
  private problem = ""
  /** The episode recorded (or being diagnosed), until it ends. */
  private open: { ip: string; diagnosing: Promise<void> } | undefined

  constructor(o: ReachOptions) {
    this.o = o
  }

  private now() {
    return this.o.now?.() ?? Date.now()
  }

  /** What the camera's latest attempt gave: null for a frame, else its problem. */
  saw(problem: string | null) {
    if (problem === null || !isUnreachable(problem)) {
      this.end(problem === null ? "camera works again" : `camera fails otherwise now: ${problem}`)
      return
    }
    const now = this.now()
    this.since ??= now
    this.last = now
    this.failures += 1
    this.problem = problem
    this.check()
  }

  /** On each of the printer's reports and connection changes. */
  tick() {
    const now = this.now()
    if (this.since !== undefined && now - this.last > (this.o.idleMs ?? IDLE_MS)) {
      this.end("camera stopped trying")
      return
    }
    if (this.since !== undefined && !this.o.online()) {
      this.end("status connection down too")
      return
    }
    this.check()
  }

  /** The printer dropped or the extension stopping: nothing more is recorded. */
  close() {
    this.since = undefined
    this.open = undefined
  }

  private check() {
    const now = this.now()
    if (
      this.open !== undefined ||
      this.since === undefined ||
      now - this.since < (this.o.afterMs ?? AFTER_MS) ||
      !this.o.online()
    ) {
      return
    }
    let ip: string
    try {
      ip = this.o.host()
    } catch (error) {
      console.error(`${this.o.printer} camera diagnosis: ${words(error)}`)
      return
    }
    const { port } = this.o
    const at = { since: this.since, failures: this.failures, error: this.problem }
    const probes = this.o.probes ?? realProbes
    const diagnose = async (): Promise<Diagnosis> => {
      const facts = await probes.process()
      const [extension, child, outside] = await Promise.all([
        probes.extension(ip, port).catch((error: unknown) => ({ ok: false, detail: words(error) })),
        probes.child(ip, port).catch((error: unknown) => ({ ok: false, detail: words(error) })),
        probes.outside(ip, port).catch((error: unknown) => ({ ok: false, detail: words(error) })),
      ])
      const pids = [facts.pid, ...(facts.responsible === null ? [] : [facts.responsible])]
      const log = await probes
        .log([...new Set(pids)], now - at.since + LOG_BACK_MS)
        .catch((error: unknown) => [`log: ${words(error)}`])
      return { process: facts, probes: { extension, child, outside }, log }
    }
    const record = async () => {
      const diagnosis = await diagnose()
      this.o.began({
        printer: this.o.printer,
        name: this.o.name(),
        ip,
        port,
        error: at.error,
        since: at.since,
        forMs: now - at.since,
        failures: at.failures,
        diagnosis,
      })
    }
    const diagnosing = (async () => {
      try {
        await record()
      } catch (error) {
        console.error(`${this.o.printer} camera diagnosis: ${words(error)}`)
      }
    })()
    this.open = { ip, diagnosing }
  }

  private end(reason: string) {
    const { since, open } = this
    const facts = {
      failures: this.failures,
      error: this.problem,
      forMs: since === undefined ? 0 : this.now() - since,
    }
    this.since = undefined
    this.failures = 0
    this.problem = ""
    this.open = undefined
    if (open === undefined || since === undefined) {
      return
    }
    // Ended after its start is recorded, even when it ends while being diagnosed.
    void (async () => {
      await open.diagnosing
      this.o.ended({
        printer: this.o.printer,
        name: this.o.name(),
        ip: open.ip,
        port: this.o.port,
        since,
        reason,
        ...facts,
      })
    })()
  }
}
