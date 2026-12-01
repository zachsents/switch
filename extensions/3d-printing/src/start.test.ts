import { describe, expect, test } from "bun:test"

import { HOMING, MARKER, Start } from "./start.ts"
import { Judge } from "./wait.ts"
import type { Hands, Recovery } from "./start.ts"
import type { Raw } from "./state.ts"

// Delta (H2C), Dec 1 2026, ~2:05 AM: the J-CS77 elbow sent, homing, then paused on 0500809C with
// nothing printed. A printers_wait {until: printing, minutes: 30} sat on that pause.
const homingError = Number.parseInt(HOMING, 16)
const markerError = Number.parseInt(MARKER, 16)
const canceled = 0x03_00_40_0c
const file = "J-CS77-elbow-third-pahtcf-R-asa-L-delta-textured"
const idle: Raw = { gcode_state: "FINISH", print_error: 0, layer_num: 331, mc_percent: 100 }
const homing: Raw = {
  gcode_state: "PREPARE",
  stg_cur: 13,
  print_error: 0,
  layer_num: 0,
  subtask_name: file,
}
const pausedHoming: Raw = { ...homing, gcode_state: "PAUSE", print_error: homingError }
const stopped: Raw = { ...homing, gcode_state: "FAILED", print_error: canceled }
const restarted: Raw = { ...homing, print_error: canceled }
const firstLayer: Raw = {
  ...homing,
  gcode_state: "RUNNING",
  stg_cur: 0,
  print_error: 0,
  layer_num: 1,
}
const pausedMarker: Raw = { ...homing, gcode_state: "PAUSE", stg_cur: 16, print_error: markerError }

describe("wait's judge", () => {
  test("until printing answers at once when the start pauses on 0500809C", () => {
    const j = new Judge("printing", 0, homing)
    expect(j.look(homing, true)).toBeNull()
    expect(j.look(pausedHoming, true)).toEqual({ reached: false, why: "paused" })
  })

  test("a pause already there when the wait begins answers at once", () => {
    expect(new Judge("printing", 0, pausedHoming).look(pausedHoming, true)).toEqual({
      reached: false,
      why: "paused",
    })
  })

  test("printing is reached on the first layer", () => {
    const j = new Judge("printing", 0, homing)
    expect(j.look(firstLayer, true)).toEqual({ reached: true })
  })

  test("every goal short of an end stops on a pause, a failure, a cancel, going offline", () => {
    for (const goal of ["started", "printing", "layer", "percent"] as const) {
      expect(new Judge(goal, 50, homing).look(pausedHoming, true)).toEqual({
        reached: false,
        why: "paused",
      })
      expect(new Judge(goal, 50, homing).look(stopped, true)).toEqual({
        reached: false,
        why: "cancelled",
      })
      expect(
        new Judge(goal, 50, homing).look(
          { ...homing, gcode_state: "FAILED", print_error: homingError },
          true,
        ),
      ).toEqual({ reached: false, why: "failed" })
      expect(new Judge(goal, 50, homing).look(homing, false)).toEqual({
        reached: false,
        why: "offline",
      })
    }
  })

  test("done stops on a pause, and is reached by a failure as by a finish", () => {
    const running = { ...firstLayer, layer_num: 100 }
    expect(new Judge("done", 0, running).look(pausedHoming, true)).toEqual({
      reached: false,
      why: "paused",
    })
    expect(new Judge("done", 0, running).look(stopped, true)).toEqual({ reached: true })
    expect(new Judge("done", 0, running).look(idle, true)).toEqual({ reached: true })
  })

  test("a new HMS code mid-print stops a wait; one there before doesn't", () => {
    const hms = { hms: [{ attr: 0x03_00_01_00, code: 0x00_01_00_01 }] }
    const running = { ...firstLayer, layer_num: 10 }
    expect(new Judge("done", 0, running).look({ ...running, ...hms }, true)).toEqual({
      reached: false,
      why: "error",
    })
    expect(
      new Judge("done", 0, { ...running, ...hms }).look({ ...running, ...hms }, true),
    ).toBeNull()
  })

  test("the cancel a stop left on an idle printer doesn't count as a new error", () => {
    const j = new Judge("started", 0, { ...idle, print_error: canceled })
    expect(j.look(restarted, true)).toEqual({ reached: true })
  })

  test("layer and percent stop as ended, not reached, when the job finishes short", () => {
    const running = { ...firstLayer, layer_num: 10, mc_percent: 5 }
    expect(new Judge("layer", 200, running).look(idle, true)).toEqual({
      reached: false,
      why: "ended",
    })
    expect(new Judge("percent", 90, running).look(idle, true)).toEqual({
      reached: false,
      why: "ended",
    })
    expect(new Judge("layer", 200, running).look({ ...running, layer_num: 200 }, true)).toEqual({
      reached: true,
    })
  })

  test("printing doesn't end on the plate before's finish while the job hasn't shown", () => {
    expect(new Judge("printing", 0, idle).look(idle, true)).toBeNull()
  })
})

/** A printer that plays the reports it's given, and the commands the watch sent. */
const fakePrinter = (start: Raw) => {
  const state = { raw: start, online: true, now: 0 }
  const did: string[] = []
  const recovered: Recovery[] = []
  let onStop: () => void = () => {
    state.raw = stopped
  }
  let onAgain: () => void = () => {
    state.raw = restarted
  }
  const hands: Hands = {
    raw: () => state.raw,
    online: () => state.online,
    now: () => state.now,
    stop: async () => {
      did.push("stop")
      onStop()
      await Promise.resolve()
    },
    again: async () => {
      did.push("again")
      onAgain()
      await Promise.resolve()
    },
    resume: async () => {
      did.push("resume")
      state.raw = { ...state.raw, gcode_state: "RUNNING", print_error: 0 }
      await Promise.resolve()
    },
    recovered: (r) => {
      recovered.push(r)
    },
  }
  return {
    state,
    did,
    recovered,
    hands,
    failStop: () => {
      onStop = () => {
        throw new Error("No answer")
      }
    },
    setAgain: (f: () => void) => {
      onAgain = f
    },
  }
}

const settle = async () => {
  await Bun.sleep(5)
}

describe("a print's start", () => {
  test("Dec 1: paused homing on 0500809C, it stops, sends again once, and follows to the first layer", async () => {
    const p = fakePrinter(homing)
    const s = new Start(p.hands)
    s.look()
    expect(s.done).toBe(false)
    p.state.raw = pausedHoming
    expect(s.recovering).toBe(true)
    s.look()
    await settle()
    expect(p.did).toEqual(["stop", "again"])
    expect(p.recovered.map((r) => [r.code, r.action])).toEqual([[HOMING, "restarted"]])
    expect(s.recovering).toBe(false)
    p.state.raw = firstLayer
    s.look()
    const r = await s.settled
    expect(r.outcome).toBe("printing")
    expect(r.recoveries).toHaveLength(1)
  })

  test("0500809C again after its one restart ends the watch, paused, with the code", async () => {
    const p = fakePrinter(homing)
    p.setAgain(() => {
      p.state.raw = homing
    })
    const s = new Start(p.hands)
    p.state.raw = pausedHoming
    s.look()
    await settle()
    p.state.raw = pausedHoming
    expect(s.recovering).toBe(false)
    s.look()
    const r = await s.settled
    expect(r).toMatchObject({ outcome: "paused", state: "PAUSE", layer: 0, errors: [HOMING] })
    expect(p.did).toEqual(["stop", "again"])
  })

  test("the plate marker pause before the first layer is resumed once", async () => {
    const p = fakePrinter(homing)
    const s = new Start(p.hands)
    p.state.raw = pausedMarker
    s.look()
    await settle()
    expect(p.did).toEqual(["resume"])
    p.state.raw = firstLayer
    s.look()
    const r = await s.settled
    expect(r.recoveries.map((x) => x.action)).toEqual(["resumed"])
  })

  test("any other pause before the first layer ends the watch with it", async () => {
    const p = fakePrinter(homing)
    const s = new Start(p.hands)
    p.state.raw = { ...homing, gcode_state: "PAUSE", stg_cur: 6, print_error: 0x07_00_80_11 }
    s.look()
    expect(await s.settled).toMatchObject({ outcome: "paused", errors: ["07008011"] })
    expect(p.did).toEqual([])
  })

  test("a restart that fails says so", async () => {
    const p = fakePrinter(homing)
    p.failStop()
    const s = new Start(p.hands)
    p.state.raw = pausedHoming
    s.look()
    const r = await s.settled
    expect(r.outcome).toBe("unrecovered")
    expect(r.problem).toContain("No answer")
  })

  test("a job stopped by someone else ends the watch", async () => {
    const p = fakePrinter(homing)
    const s = new Start(p.hands)
    s.look()
    p.state.raw = stopped
    s.look()
    const r = await s.settled
    expect(r.outcome).toBe("ended")
  })
})
