// A printer's leftover FAILED or FINISH never holds a print: only a job on it, or a start on its way,
// does (an H2C read FAILED with 030002000001000B from its last job and a send was held on it).
import { describe, expect, test } from "bun:test"

import { busyWhy, faultAfterSend } from "./sending.ts"
import type { Sending } from "./sending.ts"
import { codesOf, Start } from "./start.ts"
import type { Hands } from "./start.ts"
import { parseMessage, viewOf } from "./state.ts"
import type { Raw } from "./state.ts"
import { Judge } from "./wait.ts"

const H2C = { id: "h2c", name: "Lab", model: "H2C" }
/** An H2C as one read: FAILED, its last job's print error and HMS 0300_0200_0001_000B. */
const failed: Raw = {
  gcode_state: "FAILED",
  print_error: 0x03_00_40_0b,
  hms: [{ attr: 0x03_00_02_00, code: 0x00_01_00_0b }],
  subtask_name: "last-job",
  layer_num: 12,
  total_layer_num: 300,
  mc_percent: 4,
}
const running: Raw = {
  gcode_state: "RUNNING",
  subtask_name: "figure",
  layer_num: 40,
  total_layer_num: 400,
  mc_percent: 10,
}
const view = (raw: Raw) => viewOf(H2C, raw, true, new Map(), 0)

describe("a print's send", () => {
  test("goes to a printer left FAILED with an old error", () => {
    expect(busyWhy(view(failed), undefined, false, 0)).toBeNull()
  })

  test("goes to a printer left FINISH", () => {
    expect(
      busyWhy(view({ ...failed, gcode_state: "FINISH", print_error: 0 }), undefined, false, 0),
    ).toBeNull()
  })

  test("is refused while a job runs, pauses or prepares on it", () => {
    expect(busyWhy(view(running), undefined, false, 0)).toContain("Lab is already printing figure")
    expect(busyWhy(view({ ...running, gcode_state: "PAUSE" }), undefined, false, 0)).toContain(
      "paused on",
    )
    expect(
      busyWhy(view({ ...running, gcode_state: "PREPARE" }), undefined, false, 0),
    ).not.toBeNull()
  })

  test("is refused while another start is on its way or short of its first layer", () => {
    const going: Sending = {
      file: "a.gcode.3mf",
      total: 10,
      since: 0,
      stage: "uploading",
      bytes: 1,
    }
    expect(busyWhy(view(failed), going, false, 0)).toContain("already has a start on its way")
    expect(busyWhy(view(failed), undefined, true, 0)).toContain("hasn't reached its first layer")
  })
})

describe("the status of a leftover state", () => {
  test("FAILED says it's the last job's and sendable", () => {
    const v = view(failed)
    expect(v.sendable).toBe(true)
    expect(v.lastJob).toContain("left over from the last job")
    expect(v.lastJob).toContain("030002000001000B")
    expect(v.lastJob).toContain("sendable")
  })

  test("a running job isn't sendable and has no leftover", () => {
    const v = view(running)
    expect(v.sendable).toBe(false)
    expect(v.lastJob).toBeUndefined()
  })

  test("an offline printer isn't sendable", () => {
    expect(viewOf(H2C, failed, false, new Map(), 0).sendable).toBe(false)
  })
})

describe("a fault on send", () => {
  const before = new Set(codesOf(failed))

  test("the old error alone isn't one", () => {
    expect(faultAfterSend(before, failed)).toBeNull()
  })

  test("FAILED with a new code is, with that code", () => {
    expect(faultAfterSend(before, { ...failed, print_error: 0x05_00_40_04 })).toEqual(["05004004"])
  })

  test("a job on the printer is never one", () => {
    expect(faultAfterSend(before, { ...running, print_error: 0x05_00_40_04 })).toBeNull()
  })

  test("a refusal keeps the printer's reply as it sent it", () => {
    const said = {
      print: { command: "project_file", sequence_id: "7", result: "fail", reason: "busy" },
    }
    const m = parseMessage(JSON.stringify(said))
    expect(m.reply?.ok).toBe(false)
    expect(m.reply?.said).toBe(JSON.stringify(said.print))
  })
})

describe("waiting on a start from a leftover FAILED", () => {
  test("the old FAILED doesn't stop a wait for it to start", () => {
    const judge = new Judge("started", 0, failed)
    expect(judge.look(failed, true)).toBeNull()
    expect(
      judge.look({ ...failed, gcode_state: "PREPARE", print_error: 0, hms: [] }, true),
    ).toEqual({
      reached: true,
    })
  })

  test("a FAILED after the job showed does", () => {
    const judge = new Judge("printing", 0, failed)
    judge.look({ ...running, layer_num: 0, gcode_state: "PREPARE" }, true)
    expect(judge.look({ ...failed, print_error: 0x05_00_40_04 }, true)).toEqual({
      reached: false,
      why: "failed",
    })
  })

  test("a start that never showed holds nothing; one on the printer does", () => {
    let raw: Raw = failed
    const hands: Hands = {
      raw: () => raw,
      online: () => true,
      now: () => 0,
      stop: async () => {},
      again: async () => {},
      resume: async () => {},
      recovered: () => {},
      unrecovered: () => {},
      until: async () => await Promise.resolve(false),
      wait: async () => {},
      note: () => {},
      file: "figure",
    }
    const start = new Start(hands)
    start.look()
    expect(start.holding).toBe(false)
    raw = { ...running, gcode_state: "PREPARE", layer_num: 0 }
    start.look()
    expect(start.holding).toBe(true)
  })
})
