// What the core's thread waited on in the kernel through a stall, on Linux: its state and wait
// channel (`/proc/<pid>/task/<pid>/stat`, `wchan`), sampled from a thread of its own (stall-kernel.ts)
// so the samples go on while the core's thread is held. The loop sample (stall-sample.ts) names
// the JavaScript a stall ran in; this, what it waited on underneath: a lock, the journal, a page.
// Dec 19, 13:34-13:54: 23 stalls of 1-4 s, each in one small brain write, whose JavaScript was
// SQLite's insert and whose process read almost nothing from disk. A page's wait alone doesn't say
// whose: a file read on this thread and its own code faulted back in both show
// folio_wait_bit_common (Dec 21, 22:02:19, 4.5 s), so what it was doing is kept too (`doingOf`).
import { readFileSync, readlinkSync } from "node:fs"
import path from "node:path"

/** How often the core's thread is looked at. */
export const EVERY_MS = 20
/** How far back the samples go: past the longest stall worth naming. */
export const KEEP_MS = 10_000

export interface Sample {
  readonly at: number
  /** R running, S sleeping, D in uninterruptible wait, … */
  readonly state: string
  /** The kernel function it sleeps in; "0" when running. */
  readonly wchan: string
  /** What it was doing: a page fault, or a system call and the kind of file it was on. */
  readonly doing: string
}

/** The thread's state from its `stat` line: after the name, which may hold spaces and ")". */
export const stateOf = (stat: string) => stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] ?? "?"

/** A file of /proc's, or nothing when it can't be read. */
const read = (file: string) => {
  try {
    return readFileSync(file, "utf-8")
  } catch {
    return ""
  }
}

/** The calls that wait on a file's pages, by x86-64's numbers, with which argument is the file. */
const FILE_CALLS = new Map<string, readonly [name: string, file: number]>([
  ["0", ["read", 1]],
  ["1", ["write", 1]],
  ["17", ["pread", 1]],
  ["18", ["pwrite", 1]],
  ["40", ["sendfile", 2]],
  ["74", ["fsync", 1]],
  ["75", ["fdatasync", 1]],
])

/** A file by its kind alone, never its name or folder: ".db-wal", ".log", "socket", else "file". */
const kindOf = (target: string) => {
  if (/^(?:socket|pipe):/u.test(target)) {
    return target.slice(0, target.indexOf(":"))
  }
  const ext = path.extname(target)
  return /^\.[a-z0-9-]{1,10}$/u.test(ext) ? ext : "file"
}

/**
 * What a thread is doing from its `syscall` line (proc_pid_syscall(5)): "running"; "fault" when it's
 * blocked outside any call (-1), which is a page of its own memory or code read back in; else the
 * call, with the kind of file it's on. `fileOf` gives where a descriptor leads.
 */
export const doingOf = (line: string, fileOf: (fd: number) => string, arch = process.arch) => {
  const said = line.trim().split(" ")
  const nr = said[0] ?? ""
  if (nr === "running") {
    return nr
  }
  if (nr === "-1") {
    return "fault"
  }
  if (!/^\d+$/u.test(nr)) {
    return "?"
  }
  const call = arch === "x64" ? FILE_CALLS.get(nr) : undefined
  if (call === undefined) {
    return `call ${nr}`
  }
  try {
    return `${call[0]} ${kindOf(fileOf(Number(said[call[1]])))}`
  } catch {
    return call[0]
  }
}

/** A look at thread `tid` of process `pid` now, or null when it can't be read. */
export const look = (pid: number, tid: number, at: number): Sample | null => {
  try {
    const base = `/proc/${pid}/task/${tid}`
    return {
      at,
      state: stateOf(readFileSync(`${base}/stat`, "utf-8")),
      wchan: readFileSync(`${base}/wchan`, "utf-8").trim() || "0",
      doing: doingOf(read(`${base}/syscall`), (fd) => readlinkSync(`/proc/${pid}/fd/${fd}`)),
    }
  } catch {
    return null
  }
}

/** A wait channel is a kernel function's name only: nothing else a sample could hold. */
const NAME = /^[A-Za-z0-9_.]{1,64}$/u

/** What the samples from `from` through `to` show, the most seen first. */
export const summary = (samples: readonly Sample[], from: number, to: number) => {
  const counts = new Map<string, number>()
  let n = 0
  for (const s of samples) {
    if (s.at >= from && s.at <= to) {
      n += 1
      const key = `${s.state} ${NAME.test(s.wchan) ? s.wchan : "?"} ${s.doing}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }
  return { samples: n, top: [...counts].toSorted((a, b) => b[1] - a[1]).slice(0, 8) }
}

/** The machine's IO pressure and its dirty and writeback memory, kB, now. */
export const machine = () => {
  const pressure = /full avg10=(?<full>[\d.]+)/u.exec(read("/proc/pressure/io"))?.groups?.full
  const kb = (name: string) =>
    Number(new RegExp(`^${name}:\\s+(\\d+)`, "mu").exec(read("/proc/meminfo"))?.[1] ?? -1)
  return {
    ioFullAvg10: pressure === undefined ? null : Number(pressure),
    dirtyKb: kb("Dirty"),
    writebackKb: kb("Writeback"),
  }
}
