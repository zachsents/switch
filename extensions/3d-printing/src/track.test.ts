import { describe, expect, test } from "bun:test"

import type { Job } from "./jobs.ts"
import { printingMs } from "./jobs.ts"
import { viewOf } from "./state.ts"
import { CLEAR_MS, GONE_MS, LOST_MS, track } from "./track.ts"
import type { Seen, Tracked } from "./track.ts"

const MIN = 60_000
const delta = { id: "h2c", name: "Delta", model: "H2C" }
const at = (state: string, online = true) =>
  viewOf(
    delta,
    online ? { gcode_state: state, gcode_file: "plate.gcode.3mf", subtask_name: "plate" } : {},
    online,
    new Map(),
    0,
  )
const types = (t: Tracked) => t.drafts.map((d) => d.type)

/** A job started at 0, followed report by report: its seen and job carried as the app carries them. */
const follow = () => {
  let seen: Seen | undefined
  let job: Job | undefined
  const step = (state: string, now: number, heardAt = now, readingSince = 0, online = true) => {
    const out = track(seen, at(state, online), undefined, now, job, heardAt, readingSince)
    seen = out.seen ?? seen
    job = out.jobs.at(-1) ?? job
    return out
  }
  return { step, job: () => job }
}

describe("a job's time and silence", () => {
  test("paused time isn't printing time", () => {
    const f = follow()
    f.step("IDLE", 0)
    f.step("RUNNING", 1)
    f.step("PAUSE", 10 * MIN)
    f.step("PAUSE", 50 * MIN)
    const job = f.job()
    expect(job === undefined ? null : printingMs(job, 50 * MIN)).toBe(10 * MIN - 1)
    f.step("RUNNING", 60 * MIN)
    const end = f.step("FINISH", 70 * MIN)
    expect(end.drafts.find((d) => d.type === "printers.job_finished")?.payload).toMatchObject({
      minutes: 20,
    })
  })

  test("a paused job is never lost, though the printer going offline is said", () => {
    const f = follow()
    f.step("IDLE", 0)
    f.step("RUNNING", 1)
    f.step("PAUSE", MIN)
    f.step("PAUSE", 2 * MIN)
    f.step("PAUSE", 3 * MIN, 2 * MIN, 0, false)
    const later = f.step("PAUSE", 3 * MIN + GONE_MS + LOST_MS, 2 * MIN, 0, false)
    expect(types(later)).toEqual(["printers.state_changed"])
    expect(f.job()?.outcome).toBe("running")
  })

  test("a printing job gone quiet while we read is lost", () => {
    const f = follow()
    f.step("IDLE", 0)
    f.step("RUNNING", 1)
    f.step("RUNNING", MIN)
    f.step("RUNNING", 2 * MIN, MIN, 0, false)
    const later = f.step("RUNNING", MIN + LOST_MS, MIN, 0, false)
    expect(types(later)).toContain("printers.job_lost")
    expect(types(later)).toContain("printers.state_changed")
  })

  test("silence while our own reading was down isn't the printer's: no loss, no offline", () => {
    const f = follow()
    f.step("IDLE", 0)
    f.step("RUNNING", 1)
    f.step("RUNNING", MIN)
    // The machine slept 20 min; on waking the session is found dead before it's dialed again.
    const woke = 21 * MIN
    const out = f.step("RUNNING", woke, MIN, woke, false)
    expect(types(out)).toEqual([])
    expect(types(f.step("RUNNING", woke + 5000, woke + 5000, woke))).toEqual([])
    expect(f.job()?.outcome).toBe("running")
  })
})

const USB = { attr: 0x05_00_01_00, code: 0x00_03_00_07 }
const echo = (hms: unknown[]) =>
  viewOf(delta, { gcode_state: "IDLE", gcode_file: "", subtask_name: "", hms }, true, new Map(), 0)
/** The error codes told. */
const told = (t: Tracked) =>
  t.drafts.flatMap((d) =>
    d.type === "printers.error" &&
    typeof d.payload === "object" &&
    d.payload !== null &&
    "code" in d.payload
      ? [String(d.payload.code)]
      : [],
  )

describe("errors", () => {
  test("a code is told once, a report dropping it now and then aside, and again once cleared and back", () => {
    let seen: Seen | undefined
    const step = (hms: unknown[], now: number) => {
      const out = track(seen, echo(hms), undefined, now, undefined, now)
      seen = out.seen ?? seen
      return told(out)
    }
    expect(step([], 0)).toEqual([])
    expect(step([USB], MIN)).toEqual(["0500010000030007"])
    const said: unknown[] = []
    for (let i = 2; i < 60; i += 2) {
      said.push(...step([], i * MIN), ...step([USB], (i + 1) * MIN))
    }
    expect(said).toEqual([])
    expect(step([], 60 * MIN)).toEqual([])
    expect(step([], 60 * MIN + CLEAR_MS)).toEqual([])
    expect(step([USB], 61 * MIN + CLEAR_MS)).toEqual(["0500010000030007"])
  })
})
