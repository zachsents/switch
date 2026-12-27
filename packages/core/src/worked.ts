// Which turns' commands are at work, as their host sees it: a command left in the background sends
// no word until it ends, so a turn waiting for one looks the same as a hung turn (supervise.ts). Once
// a minute each host sums the CPU time used by all each turn's process started, and names the works
// whose commands used some; the core records each as `turn.moved`. By CPU, not by output: a suite's
// goes to a file of its own as often as not (Dec 26). One that hangs, or only waits, uses next to none.
import { TurnMoved } from "@switch/agent"
import { EventId } from "@switch/brain"
import type { Incoming } from "@switch/brain"

/** How often a host looks. */
export const WORKED_MS = 60_000
/** CPU seconds in a look that count as work: an idle server uses under half of one a minute. */
const WORK_S = 1

export interface Process {
  readonly ppid: number
  /** CPU seconds it has used. */
  readonly cpu: number
}
export type Processes = ReadonlyMap<number, Process>

/** `ps`'s `time`: `[[dd-]hh:]mm:ss`, on a Mac with hundredths. */
const secondsOf = (time: string) => {
  const [days, clock = ""] = time.includes("-") ? time.split("-") : ["0", time]
  return clock.split(":").reduce((s, n) => s * 60 + Number(n), 0) + Number(days) * 86_400
}

/** `ps -o pid=,ppid=,time=`, by pid. */
export const processesOf = (listed: string): Processes =>
  new Map(
    listed.split("\n").flatMap((line) => {
      const [pid, ppid, time] = line.trim().split(/\s+/u)
      return time === undefined
        ? []
        : [[Number(pid), { ppid: Number(ppid), cpu: secondsOf(time) }] as const]
    }),
  )

/** The works, of `turns` (by their process), whose commands used CPU from `before` to `now`. */
export const workedIn = (
  before: Processes,
  now: Processes,
  turns: ReadonlyMap<number, string>,
): string[] => {
  const used = new Map<string, number>()
  for (const [pid, p] of now) {
    let above = p.ppid
    while (above > 1 && !turns.has(above)) {
      above = now.get(above)?.ppid ?? 0
    }
    const work = turns.get(above)
    if (work !== undefined) {
      used.set(work, (used.get(work) ?? 0) + Math.max(0, p.cpu - (before.get(pid)?.cpu ?? 0)))
    }
  }
  return [...used].filter(([, s]) => s >= WORK_S).map(([work]) => work)
}

/** The looker for this machine, called every `WORKED_MS`; its first look has nothing to compare. */
export const workers = () => {
  let before: Processes | null = null
  return async (turns: ReadonlyMap<number, string>) => {
    const ps = Bun.spawn(["ps", "-A", "-o", "pid=,ppid=,time="], {
      stdout: "pipe",
      stderr: "ignore",
    })
    const now = processesOf(await new Response(ps.stdout).text())
    const works = before === null ? [] : workedIn(before, now, turns)
    before = now
    return works
  }
}

/** A host's works as events. */
export const workedEvents = (machine: string, works: readonly string[]): Incoming[] =>
  works.map((thread) => ({
    id: EventId.make(`turn.moved:${crypto.randomUUID()}`),
    type: TurnMoved.type,
    source: `host:${machine}`,
    payload: { thread },
  }))
