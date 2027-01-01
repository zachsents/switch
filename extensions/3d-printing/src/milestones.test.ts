import { describe, expect, test } from "bun:test"

import type { Frame } from "./camera.ts"
import { Dark, shoot } from "./frames.ts"
import type { Job } from "./jobs.ts"
import {
  CAMERA_MS,
  endOf,
  FIRST_MS,
  milestones,
  PAUSE_MS,
  serious,
  STALL_MS,
  watchFor,
} from "./milestones.ts"
import type { Around, Due, Follow } from "./milestones.ts"
import { viewOf } from "./state.ts"
import recorded from "./testdata/recorded.json"
import { LOST_MS, track } from "./track.ts"
import type { Seen } from "./track.ts"

const MIN = 60_000
const bambu = { id: "h2c", name: "H2C", model: "H2C" }

interface Report {
  readonly state: string
  readonly layer?: number
  readonly percent?: number
  readonly left?: number
  readonly file?: string
  readonly codes?: readonly string[]
  readonly online?: boolean
}

const viewOn = (r: Report) => {
  const codes = r.codes ?? []
  const raw = {
    gcode_state: r.state,
    subtask_name: r.file ?? "plate",
    layer_num: r.layer ?? 0,
    total_layer_num: 100,
    mc_percent: r.percent ?? 0,
    mc_remaining_time: r.left ?? 0,
    hms: codes
      .filter((c) => c.length === 16)
      .map((c) => ({
        attr: Number.parseInt(c.slice(0, 8), 16),
        code: Number.parseInt(c.slice(8), 16),
      })),
    print_error: Number.parseInt(codes.find((c) => c.length === 8) ?? "0", 16),
  }
  return viewOf(bambu, raw, r.online ?? true, new Map(), 0)
}

/** A printer followed as the extension does: its job and what was told kept, the rest lost in a restart. */
const printer = () => {
  let seen: Seen | undefined
  let follow: Follow | undefined
  let job: Job | undefined
  let heardAt = 0
  let readingSince = 0
  const told: Due[] = []
  return {
    told,
    whats: () => told.map((d) => d.what),
    restart: (now: number) => {
      // What outlives it is jobs.json.
      job = job === undefined ? undefined : structuredClone(job)
      seen = undefined
      follow = undefined
      heardAt = 0
      readingSince = now
    },
    report: (r: Report, now: number, more: Partial<Around> = {}) => {
      const v = viewOn(r)
      if (v.online) {
        heardAt = now
      }
      const before = seen
      const out = track(before, v, undefined, now, job, heardAt || now, readingSince)
      seen = out.seen ?? seen
      for (const j of out.jobs.slice(0, -1)) {
        const end = j.id === out.jobs.at(-1)?.id ? null : endOf(j)
        if (end !== null) {
          told.push(end)
        }
      }
      job = out.jobs.at(-1) ?? job
      if (job === undefined) {
        return
      }
      const errors = before === undefined ? [] : v.errors.filter((x) => !before.errors.has(x.code))
      const around = { heardAt, readingSince, recovering: false, errors, darkSince: null, ...more }
      const look = milestones(follow, v, job, now, around)
      const { due, back } = look
      ;({ follow } = look)
      told.push(...due)
      const kept = (job.told ?? []).filter((k) => !back.includes(k))
      job = { ...job, told: [...kept, ...due.map((d) => d.key)] }
    },
  }
}

/** One printing, its first layer going down since minute 1. */
const begun = () => {
  const p = printer()
  p.report({ state: "IDLE" }, 0)
  p.report({ state: "RUNNING" }, 1000)
  p.report({ state: "RUNNING", layer: 1, percent: 1 }, MIN)
  return p
}

const replay = (id: keyof typeof recorded, restartEvery = Infinity) => {
  const p = printer()
  p.report({ state: "IDLE" }, 0)
  const rows = recorded[id]
  for (const [i, row] of rows.entries()) {
    const [at, state, percent, layer, , left, n, codes] = row
    if (
      typeof at !== "number" ||
      typeof state !== "string" ||
      typeof percent !== "number" ||
      typeof layer !== "number" ||
      typeof left !== "number"
    ) {
      throw new TypeError(`row ${i}`)
    }
    const next = rows[i + 1]?.[0]
    const until = typeof next === "number" ? next : at + 3600
    const r = {
      state,
      percent,
      layer,
      left,
      file: `plate-${String(n)}`,
      codes: Array.isArray(codes) ? codes : [],
    }
    let t = at
    while (t < until) {
      p.report(r, t * 1000)
      t += 30
    }
    if (i % restartEvery === restartEvery - 1) {
      p.restart(until * 1000 - 500)
    }
  }
  return p
}

describe("recorded prints, each report again every 30 s until the next", () => {
  const whole: Due["what"][] = ["started", "first_layer", "finished"]

  for (const id of ["p1s", "p1p", "p1p-2", "p2s"] as const) {
    test(`${id}: a good print tells its start, first layers and end, and nothing of its steady progress`, () => {
      expect(replay(id).whats()).toEqual(whole)
    })
    test(`${id}: restarted after every 7th report, each is still told once`, () => {
      expect(replay(id, 7).whats()).toEqual(whole)
    })
  }

  test("h2c: a homing fault at the start, then a jam that pauses and fails, upkeep codes aside", () => {
    const p = replay("h2c")
    expect(p.whats()).toEqual([...whole, "started", "failed", "started", "paused", "failed"])
    const paused = p.told.find((d) => d.what === "paused")
    expect(paused?.reason).toContain("0300801E")
    expect(new Set(p.told.map((d) => d.id)).size).toBe(p.told.length)
  })
})

describe("each milestone once", () => {
  test("first layers: not on the last job's layer count, nor before its sender has its watch set", () => {
    const p = printer()
    p.report({ state: "FINISH", layer: 90, file: "old" }, 0)
    p.report({ state: "RUNNING", layer: 90 }, 1000)
    p.report({ state: "RUNNING", layer: 90 }, 10 * MIN)
    expect(p.whats()).toEqual(["started"])
    p.report({ state: "RUNNING", layer: 1 }, 11 * MIN)
    p.report({ state: "RUNNING", layer: 3 }, 12 * MIN)
    expect(p.whats()).toEqual(["started"])
    p.report({ state: "RUNNING", layer: 5 }, 11 * MIN + FIRST_MS)
    p.report({ state: "RUNNING", layer: 6 }, 15 * MIN)
    expect(p.whats()).toEqual(["started", "first_layer"])
    expect(p.told.at(-1)?.frames).toBe(2)
  })

  test("a pause that holds, again only for another pause, and none a restart tells again", () => {
    const p = begun()
    p.report({ state: "PAUSE", layer: 1, codes: ["0300801E"] }, 2 * MIN)
    p.report({ state: "RUNNING", layer: 1 }, 2 * MIN + PAUSE_MS / 2)
    expect(p.whats()).toEqual(["started"])
    p.report({ state: "PAUSE", layer: 1, codes: ["0300801E"] }, 3 * MIN)
    p.report({ state: "PAUSE", layer: 1, codes: ["0300801E"] }, 4 * MIN)
    p.restart(5 * MIN)
    p.report({ state: "PAUSE", layer: 1, codes: ["0300801E"] }, 5 * MIN)
    p.report({ state: "PAUSE", layer: 1, codes: ["0300801E"] }, 6 * MIN)
    expect(p.whats()).toEqual(["started", "paused"])
    p.report({ state: "RUNNING", layer: 1 }, 7 * MIN)
    p.report({ state: "PAUSE", layer: 1 }, 8 * MIN)
    p.report({ state: "PAUSE", layer: 1 }, 9 * MIN)
    expect(p.whats()).toEqual(["started", "paused", "paused"])
  })

  test("a pause or stop the extension is recovering is not told, one it couldn't is", () => {
    const p = begun()
    p.report({ state: "PAUSE" }, 2 * MIN, { recovering: true })
    p.report({ state: "PAUSE" }, 3 * MIN, { recovering: true })
    p.report({ state: "FAILED" }, 4 * MIN, { recovering: true })
    expect(p.whats()).toEqual(["started"])
    p.report({ state: "FAILED" }, 5 * MIN)
    p.report({ state: "FAILED" }, 6 * MIN)
    expect(p.whats()).toEqual(["started", "failed"])
  })

  test("a serious error still printing, never upkeep", () => {
    const p = begun()
    const codes = ["0501040000030002", "0500010000030007"]
    p.report({ state: "RUNNING", layer: 1, codes }, 2 * MIN)
    expect(p.whats()).toEqual(["started"])
    p.report({ state: "RUNNING", layer: 1, codes: [...codes, "0300120000020001"] }, 2 * MIN + 1)
    p.report({ state: "RUNNING", layer: 1, codes: [...codes, "0300120000020001"] }, 3 * MIN)
    expect(p.whats()).toEqual(["started", "error"])
    expect(["0300A60000010001", "03008008", "0300970000030001"].map(serious)).toEqual([
      true,
      true,
      false,
    ])
  })

  test("stalled: no layer, percent or minute left moved; a slow layer's minutes are progress", () => {
    const p = begun()
    for (let m = 2; m < 40; m += 1) {
      p.report({ state: "RUNNING", layer: 1, percent: 1, left: 100 - m }, m * MIN)
    }
    expect(p.whats()).toEqual(["started"])
    const still = { state: "RUNNING", layer: 1, percent: 1, left: 61 }
    p.report(still, 39 * MIN + STALL_MS)
    p.report(still, 40 * MIN + STALL_MS)
    expect(p.whats()).toEqual(["started", "stalled"])
    p.restart(60 * MIN)
    p.report(still, 60 * MIN)
    p.report(still, 61 * MIN + STALL_MS)
    expect(p.whats()).toEqual(["started", "stalled"])
  })

  test("paused or off, nothing stalls", () => {
    const p = begun()
    p.report({ state: "PAUSE", layer: 1 }, 2 * MIN)
    p.report({ state: "PAUSE", layer: 1 }, 200 * MIN)
    p.report({ state: "RUNNING", layer: 1, percent: 1 }, 201 * MIN)
    expect(p.whats()).toEqual(["started", "paused"])
  })

  test("offline once an outage, a paused job's too, through a restart; silence of our own isn't", () => {
    const p = begun()
    const off = { state: "RUNNING", online: false }
    p.report(off, 2 * MIN)
    p.report(off, MIN + LOST_MS)
    p.report(off, 2 * MIN + LOST_MS)
    p.restart(10 * MIN)
    p.report(off, 11 * MIN)
    p.report(off, 20 * MIN)
    expect(p.whats()).toEqual(["started", "offline"])
    p.report({ state: "RUNNING", layer: 1 }, 21 * MIN)
    p.report({ state: "PAUSE", layer: 1 }, 22 * MIN)
    p.report({ state: "PAUSE", layer: 1 }, 22 * MIN + PAUSE_MS)
    p.report(off, 23 * MIN)
    p.report(off, 30 * MIN)
    expect(p.whats()).toEqual(["started", "offline", "paused", "offline"])
    const q = begun()
    q.restart(60 * MIN)
    q.report(off, 61 * MIN)
    expect(q.whats()).toEqual(["started"])
    q.report(off, 60 * MIN + LOST_MS)
    expect(q.whats()).toEqual(["started", "offline"])
  })

  test("ended while the extension was down, told once it's back", () => {
    const p = begun()
    p.restart(50 * MIN)
    p.report({ state: "FINISH", layer: 100 }, 50 * MIN)
    p.report({ state: "FINISH", layer: 100 }, 51 * MIN)
    p.restart(52 * MIN)
    p.report({ state: "FINISH", layer: 100 }, 52 * MIN)
    expect(p.whats()).toEqual(["started", "finished"])
  })

  test("ended while the extension was down, the printer since turned off and on, told once", () => {
    const p = begun()
    p.restart(50 * MIN)
    p.report({ state: "IDLE", file: "" }, 50 * MIN)
    p.restart(52 * MIN)
    p.report({ state: "IDLE", file: "" }, 52 * MIN)
    expect(p.whats()).toEqual(["started", "failed"])
    expect(p.told.at(-1)?.reason).toBe("stopped: its end wasn't seen")
  })

  test("replaced before its end was seen: its end, then the next's start", () => {
    const p = begun()
    p.report({ state: "RUNNING", file: "next" }, 5 * MIN)
    expect(p.whats()).toEqual(["started", "failed", "started"])
  })

  test("a camera dark ten minutes, once", () => {
    const p = begun()
    p.report({ state: "RUNNING", layer: 1, left: 9 }, 11 * MIN, { darkSince: 2 * MIN })
    expect(p.whats()).toEqual(["started"])
    p.report({ state: "RUNNING", layer: 1, left: 8 }, 2 * MIN + CAMERA_MS, { darkSince: 2 * MIN })
    p.report({ state: "RUNNING", layer: 1, left: 7 }, 20 * MIN, { darkSince: 2 * MIN })
    expect(p.whats()).toEqual(["started", "camera"])
  })
})

const shot = (at: number, source: Frame["source"] = "live"): Frame => ({
  jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
  at,
  source,
})

const eyes = (give: (now: number) => Frame | undefined) => {
  let now = 0
  return {
    frame: async () => await Promise.resolve(give(now)),
    problem: () => "No route to host",
    blob: async () => await Promise.resolve("sha256:abc"),
    wait: async (ms: number) => {
      now += ms
      await Promise.resolve()
    },
    now: () => now,
  }
}

describe("frames", () => {
  test("two apart, none old, and why when there are none", async () => {
    const two = await shoot(eyes(shot), "p1s", 2)
    expect(two.attachments?.map((a) => a.name)).toEqual(["p1s-1.jpg", "p1s-2.jpg"])
    const late = await shoot(
      eyes((now) => (now < 30_000 ? shot(0, "kept") : shot(now))),
      "p1s",
      2,
    )
    expect(late.attachments).toHaveLength(2)
    const none = await shoot(
      eyes(() => shot(0, "kept")),
      "p1s",
      2,
    )
    expect(none).toEqual({ camera: "No picture: No route to host" })
  })

  test("a camera's silence counts from its first empty look, and a picture ends it", async () => {
    const gives: Frame[] = []
    const d = new Dark(async () => await Promise.resolve(gives[0]))
    d.look(true, MIN)
    await Bun.sleep(1)
    d.look(true, 3 * MIN)
    await Bun.sleep(1)
    expect(d.since).toBe(MIN)
    gives.push(shot(5 * MIN))
    d.look(true, 5 * MIN)
    await Bun.sleep(1)
    expect(d.since).toBeNull()
  })
})

test("the watch print answers with names its printer and file, and ends with the print", () => {
  const w = watchFor("p1s", "Shop", "plate")
  expect(w.when.where).toContainEqual({ field: "payload.file", op: "==", value: "plate" })
  expect(w.check.where.at(-1)?.value).toEqual(["finished", "failed"])
})
