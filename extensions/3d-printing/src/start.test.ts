import { describe, expect, test } from "bun:test"

import { BUSY, CANCEL_MS, HOMING, MARKER, RETRY_MS, SETTLE_MS, Start } from "./start.ts"
import { Judge } from "./wait.ts"
import type { Hands, Recovery } from "./start.ts"
import { RefusedError } from "./state.ts"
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
  const unrecovered: string[] = []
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
    again: async (ready) => {
      ready()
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
    unrecovered: (problem) => {
      unrecovered.push(problem)
    },
    until: async (holds) => {
      await Promise.resolve()
      return holds(state.raw)
    },
    wait: async (ms) => {
      state.now += ms
      await Promise.resolve()
    },
    note: () => {},
    file,
  }
  return {
    state,
    did,
    recovered,
    unrecovered,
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
    expect(p.unrecovered).toHaveLength(1)
    expect(p.unrecovered[0]).toContain("No answer")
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

const failed: Raw = { ...homing, gcode_state: "FAILED", print_error: 0 }
const busy: Raw = { ...failed, print_error: Number.parseInt(BUSY, 16) }

/**
 * A printer on its own clock, as an H2C did it twice: the stop shows FAILED after `failedAt` ms, its cancel
 * 0300400C at `canceledAt`, and a plate sent before `freeAt` is refused and then reported as 05004004.
 * `jobs` are the starts it took.
 */
const cancelling = (t: {
  readonly failedAt: number
  readonly canceledAt: number
  readonly freeAt: number
  /** What a start it takes does, instead of showing its job. */
  readonly taken?: (p: { readonly show: (after: number, raw: Raw) => void }) => void
  /** Run on each send, before the command. */
  readonly uploading?: () => void
}) => {
  const state = { raw: pausedHoming, online: true, now: 0 }
  const due: { at: number; raw: Raw }[] = []
  const sends: number[] = []
  const jobs: number[] = []
  const recovered: Recovery[] = []
  const unrecovered: string[] = []
  const notes: string[] = []
  const show = (after: number, raw: Raw) => {
    due.push({ at: state.now + after, raw })
    due.sort((a, b) => a.at - b.at)
  }
  /** Time passes to `to`, or until `holds` does for a report on the way. */
  const pass = async (to: number, holds: (raw: Raw) => boolean = () => false) => {
    await Promise.resolve()
    while (!holds(state.raw)) {
      const [next] = due
      if (next === undefined || next.at > to) {
        state.now = to
        return false
      }
      due.shift()
      state.now = next.at
      state.raw = next.raw
    }
    return true
  }
  const hands: Hands = {
    raw: () => state.raw,
    online: () => state.online,
    now: () => state.now,
    stop: async () => {
      show(t.failedAt, failed)
      show(t.canceledAt, stopped)
      await pass(30_000, (r) => r.gcode_state === "FAILED")
    },
    again: async (ready) => {
      t.uploading?.()
      await pass(state.now + 1000)
      ready()
      sends.push(state.now)
      if (state.now < t.freeAt) {
        show(1000, busy)
        show(2200, stopped)
        throw new RefusedError("Refused. The printer answered: fail")
      }
      jobs.push(state.now)
      if (t.taken) {
        t.taken({ show })
      } else {
        show(3000, restarted)
      }
      if (!(await pass(state.now + 240_000, (r) => r.gcode_state === "PREPARE"))) {
        throw new Error("It didn't show the job sent again")
      }
    },
    resume: async () => {},
    recovered: (r) => {
      recovered.push(r)
    },
    unrecovered: (problem) => {
      unrecovered.push(problem)
    },
    until: async (holds, ms) => await pass(state.now + ms, holds),
    wait: async (ms) => {
      await pass(state.now + ms)
    },
    note: (words) => {
      notes.push(words)
    },
    file,
  }
  return { state, sends, jobs, recovered, unrecovered, notes, hands, show }
}

/** Jan 1 2027, from the pause at 9:29:06.6 PM: FAILED 1.1 s on, the cancel at 4.5 s. */
const jan1 = { failedAt: 1078, canceledAt: 4517, freeAt: 4517 }

describe("a plate sent again after a homing pause", () => {
  test("Jan 1: it waits for the cancel 0300400C, not FAILED, and one send starts the print", async () => {
    const p = cancelling(jan1)
    const s = new Start(p.hands)
    s.look()
    await settle()
    expect(p.sends).toEqual([4517 + SETTLE_MS + 1000])
    expect(p.jobs).toHaveLength(1)
    expect(p.recovered.map((r) => [r.code, r.action])).toEqual([[HOMING, "restarted"]])
    expect(p.unrecovered).toEqual([])
    p.state.raw = firstLayer
    s.look()
    expect(await s.settled).toMatchObject({ outcome: "printing" })
  })

  test("Dec 11: FAILED 1.1 s on, the cancel at 5.7 s, the same", async () => {
    const p = cancelling({ failedAt: 1061, canceledAt: 5658, freeAt: 5658 })
    new Start(p.hands).look()
    await settle()
    expect(p.sends).toHaveLength(1)
    expect(p.jobs).toHaveLength(1)
    expect(p.recovered).toHaveLength(1)
  })

  test("still busy after the cancel (05004004), it's sent again until the printer takes it, once", async () => {
    const p = cancelling({ ...jan1, freeAt: 30_000 })
    new Start(p.hands).look()
    await settle()
    expect(p.sends.length).toBe(3)
    expect(p.jobs).toHaveLength(1)
    expect(p.notes.every((n) => n.includes(BUSY))).toBe(true)
    expect(p.recovered).toHaveLength(1)
    expect(p.unrecovered).toEqual([])
  })

  test("busy throughout, it stops after its retries and says so", async () => {
    const p = cancelling({ ...jan1, freeAt: Infinity })
    const s = new Start(p.hands)
    s.look()
    await settle()
    expect(p.sends).toHaveLength(RETRY_MS.length + 1)
    expect(p.jobs).toEqual([])
    const r = await s.settled
    expect(r.outcome).toBe("unrecovered")
    expect(p.recovered).toEqual([])
    expect(p.unrecovered).toEqual([r.problem ?? ""])
    expect(r.problem).toContain(HOMING)
    expect(r.problem).toContain(`still busy (${BUSY})`)
  })

  test("a job showing before a retry is never sent over: its own is followed", async () => {
    const p = cancelling({ ...jan1, freeAt: Infinity })
    const { again } = p.hands
    const s = new Start({
      ...p.hands,
      again: async (ready) => {
        // The printer says busy, yet the plate starts while the retry waits.
        p.show(6000, homing)
        await again(ready)
      },
    })
    s.look()
    await settle()
    expect(p.sends).toHaveLength(1)
    expect(p.recovered).toHaveLength(1)
    expect(s.done).toBe(false)
  })

  test("another job showing before a retry ends it, unrecovered", async () => {
    const p = cancelling({ ...jan1, freeAt: Infinity })
    const { again } = p.hands
    const s = new Start({
      ...p.hands,
      again: async (ready) => {
        p.show(6000, { ...homing, subtask_name: "another" })
        await again(ready)
      },
    })
    s.look()
    await settle()
    expect(p.sends).toHaveLength(1)
    expect(p.unrecovered[0]).toContain("PREPARE another")
  })

  test("a job that starts during the upload holds the start command back", async () => {
    const p = cancelling({
      ...jan1,
      uploading: () => {
        p.show(500, { ...homing, subtask_name: "another" })
      },
    })
    new Start(p.hands).look()
    await settle()
    expect(p.sends).toEqual([])
    expect(p.unrecovered[0]).toContain("PREPARE another")
  })

  test("a send that got no answer and shows no job isn't sent twice", async () => {
    const p = cancelling({ ...jan1, taken: () => {} })
    const s = new Start(p.hands)
    s.look()
    await settle()
    expect(p.sends).toHaveLength(1)
    expect(await s.settled).toMatchObject({ outcome: "unrecovered" })
    expect(p.unrecovered[0]).toContain("didn't show the job")
  })

  test("a refusal that isn't busy isn't retried", async () => {
    const p = cancelling(jan1)
    new Start({
      ...p.hands,
      again: async (ready) => {
        ready()
        p.sends.push(p.state.now)
        await Promise.reject(new RefusedError("Refused: file not found"))
      },
    }).look()
    await settle()
    expect(p.sends).toHaveLength(1)
    expect(p.unrecovered[0]).toContain("file not found")
  })

  test("a stop that didn't take sends nothing over the paused job", async () => {
    const p = cancelling({ failedAt: Infinity, canceledAt: Infinity, freeAt: 0 })
    new Start(p.hands).look()
    await settle()
    expect(p.sends).toEqual([])
    expect(p.unrecovered[0]).toContain(`PAUSE ${file}`)
  })

  test("a printer that never says the cancel is sent the plate once the wait is up", async () => {
    const p = cancelling({ failedAt: 1000, canceledAt: 1e9, freeAt: 0 })
    new Start(p.hands).look()
    await settle()
    expect(p.sends).toEqual([1000 + CANCEL_MS + SETTLE_MS + 1000])
    expect(p.jobs).toHaveLength(1)
  })

  test("offline when the plate would go, nothing is sent and it says so", async () => {
    const p = cancelling(jan1)
    const s = new Start({
      ...p.hands,
      stop: async () => {
        await p.hands.stop()
        p.state.online = false
      },
    })
    s.look()
    await settle()
    expect(p.sends).toEqual([])
    expect(p.unrecovered[0]).toContain("offline")
  })

  test("a print stopped by hand while it waits isn't sent again, and isn't told as a failure", async () => {
    const p = cancelling(jan1)
    const s: Start = new Start({
      ...p.hands,
      wait: async (ms) => {
        s.giveUp()
        await p.hands.wait(ms)
      },
    })
    s.look()
    await settle()
    expect(p.sends).toEqual([])
    expect(p.unrecovered).toEqual([])
    expect(s.recovering).toBe(false)
    expect(await s.settled).toMatchObject({ outcome: "ended" })
  })
})

describe("the last job's layer count", () => {
  // Jan 1 2027, 6:11 PM: RUNNING showed with the last job's layer 11, the watch ended as printing, and
  // the homing pause 41 s on was left as it was.
  test("isn't this job's first layer: a homing pause after it is still recovered", async () => {
    const p = fakePrinter({ ...homing, gcode_state: "RUNNING", layer_num: 11 })
    const s = new Start(p.hands)
    s.look()
    expect(s.done).toBe(false)
    p.state.raw = { ...homing, gcode_state: "RUNNING" }
    s.look()
    p.state.raw = pausedHoming
    s.look()
    await settle()
    expect(p.did).toEqual(["stop", "again"])
    expect(p.recovered).toHaveLength(1)
  })

  test("once it has moved, the same number is this job's", async () => {
    const p = fakePrinter({ ...homing, layer_num: 1 })
    const s = new Start(p.hands)
    s.look()
    p.state.raw = homing
    s.look()
    p.state.raw = firstLayer
    s.look()
    expect(await s.settled).toMatchObject({ outcome: "printing" })
  })
})
