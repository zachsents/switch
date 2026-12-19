// What the core's thread waited on in the kernel through a stall, on Linux: its state and wait
// channel (`/proc/<pid>/task/<pid>/stat`, `wchan`), sampled from a thread of its own (stall-kernel.ts)
// so the samples go on while the core's thread is held. The loop sample (stall-sample.ts) names
// the JavaScript a stall ran in; this, what it waited on underneath: a lock, the journal, a page.
// Dec 19, 13:34-13:54: 23 stalls of 1-4 s, each in one small brain write, whose JavaScript was
// SQLite's insert and whose process read almost nothing from disk.
import { readFileSync } from "node:fs"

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
}

/** The thread's state from its `stat` line: after the name, which may hold spaces and ")". */
export const stateOf = (stat: string) => stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] ?? "?"

/** A look at thread `tid` of process `pid` now, or null when it can't be read. */
export const look = (pid: number, tid: number, at: number): Sample | null => {
  try {
    const base = `/proc/${pid}/task/${tid}`
    return {
      at,
      state: stateOf(readFileSync(`${base}/stat`, "utf-8")),
      wchan: readFileSync(`${base}/wchan`, "utf-8").trim() || "0",
    }
  } catch {
    return null
  }
}

/** The kernel function names only: nothing else a sample could hold. */
const NAME = /^[A-Za-z0-9_.]{1,64}$/u

/** What the samples from `from` through `to` show, the most seen first. */
export const summary = (samples: readonly Sample[], from: number, to: number) => {
  const counts = new Map<string, number>()
  let n = 0
  for (const s of samples) {
    if (s.at >= from && s.at <= to) {
      n += 1
      const key = `${s.state} ${NAME.test(s.wchan) ? s.wchan : "?"}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }
  return { samples: n, top: [...counts].toSorted((a, b) => b[1] - a[1]).slice(0, 8) }
}

/** A file of /proc's, or nothing when it can't be read. */
const read = (file: string) => {
  try {
    return readFileSync(file, "utf-8")
  } catch {
    return ""
  }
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
