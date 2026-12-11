import { describe, expect, test } from "bun:test"

import { controlsFor } from "./board.ts"
import {
  celsius,
  degrees,
  heaterOf,
  heatRequest,
  millimeters,
  refusal,
  targetOf,
  worthTelling,
} from "./heat.ts"
import { changeFilament, extrusion } from "./payloads.ts"
import { heatersOf, mergePush, takesJson, viewOf } from "./state.ts"
import type { Raw } from "./state.ts"

// As the printers reported them, Dec 10: a P1P idle, a P2S idle, an H2C printing at 220/55.
const P1P: Raw = {
  gcode_state: "FINISH",
  nozzle_temper: 24.21875,
  nozzle_target_temper: 0,
  bed_temper: 23.53125,
  bed_target_temper: 0,
  chamber_temper: 5,
}
const P2S: Raw = {
  gcode_state: "FINISH",
  nozzle_temper: 28,
  nozzle_target_temper: 0,
  bed_temper: 23,
  bed_target_temper: 0,
  device: {
    bed_temp: 23,
    ctc: { info: { temp: 27 }, state: 0 },
    extruder: { info: [{ id: 0, temp: 28 }], state: 1 },
  },
  ams: {
    tray_now: "255",
    ams: [
      {
        id: "0",
        tray: [
          {
            id: "0",
            tray_type: "PLA",
            tray_color: "FF8000FF",
            nozzle_temp_min: "190",
            nozzle_temp_max: "230",
          },
          { id: "1", tray_type: "PLA", tray_color: "8E8E8EFF" },
          { id: "2", tray_type: "PETG", tray_color: "8E8E8EFF" },
          { id: "3" },
        ],
      },
    ],
  },
}
const H2C: Raw = {
  gcode_state: "RUNNING",
  nozzle_temper: 220,
  nozzle_target_temper: 220,
  bed_temper: 55,
  bed_target_temper: 55,
  device: {
    bed_temp: 3_604_535,
    ctc: { info: { temp: 33 }, state: 0 },
    extruder: {
      info: [
        { id: 0, temp: 14_418_140 },
        { id: 1, temp: 14_418_140 },
      ],
    },
  },
}

const view = (raw: Raw, model: string, id = "x") =>
  viewOf({ id, name: id, model }, raw, true, new Map(), 0)

describe("heaters", () => {
  test("a P1 reads its plain fields and has no chamber", () => {
    expect(heatersOf(P1P)).toEqual([
      { key: "nozzle", temp: 24, target: 0 },
      { key: "bed", temp: 24, target: 0 },
    ])
    expect(takesJson(P1P)).toBe(false)
  })

  test("a P2S unpacks its device block: one nozzle, the bed, the chamber", () => {
    expect(heatersOf(P2S)).toEqual([
      { key: "nozzle", temp: 28, target: 0 },
      { key: "bed", temp: 23, target: 0 },
      { key: "chamber", temp: 27, target: 0 },
    ])
    expect(takesJson(P2S)).toBe(true)
  })

  test("an H2C has a left and a right nozzle, each target << 16 | current", () => {
    expect(heatersOf(H2C)).toEqual([
      { key: "left", temp: 220, target: 220 },
      { key: "right", temp: 220, target: 220 },
      { key: "bed", temp: 55, target: 55 },
      { key: "chamber", temp: 33, target: 0 },
    ])
    expect(heaterOf(H2C, "nozzle")).toBe("right")
    expect(heaterOf(P2S, "left")).toBeUndefined()
  })

  test("a push with part of the device block keeps the rest", () => {
    const merged = mergePush(H2C, { device: { extruder: { info: [{ id: 1, temp: 30 }] } } })
    expect(heatersOf(merged).map((h) => [h.key, h.temp])).toEqual([
      ["left", 30],
      ["right", 220],
      ["bed", 55],
      ["chamber", 33],
    ])
  })
})

describe("commands", () => {
  test("a P1 gets G-code, the H2 and P2S Bambu's JSON", () => {
    expect(heatRequest(P1P, "nozzle", 220, "1").body).toMatchObject({
      command: "gcode_line",
      param: "M104 S220\n",
    })
    expect(heatRequest(P1P, "bed", 60, "1").body).toMatchObject({ param: "M140 S60\n" })
    expect(heatRequest(P2S, "nozzle", 50, "1").body).toEqual({
      sequence_id: "1",
      command: "set_nozzle_temp",
      extruder_index: 0,
      target_temp: 50,
    })
    expect(heatRequest(P2S, "bed", 35, "1").body).toEqual({
      sequence_id: "1",
      command: "set_bed_temp",
      temp: 35,
    })
    expect(heatRequest(H2C, "left", 0, "1").body).toMatchObject({ extruder_index: 1 })
    expect(heatRequest(H2C, "chamber", 45, "1").body).toMatchObject({
      command: "set_ctt",
      ctt_val: 45,
    })
    expect(targetOf(H2C, "bed")).toBe(55)
  })

  test("limits", () => {
    expect(refusal("chamber", 45, "P2S")).toBe("The P2S doesn't heat its chamber")
    expect(refusal("chamber", 30, "H2C")).toContain("from 40°C")
    expect(refusal("chamber", 0, "H2C")).toBeNull()
    expect(refusal("bed", 120, "P1P")).toBe("The bed goes to 110°C")
    expect(refusal("nozzle", 220, "P1P")).toBeNull()
  })

  test("the extruder and the AMS's load, as Bambu Studio sends them", () => {
    expect(extrusion("1", 0, -10).body).toMatchObject({
      command: "set_extrusion_length",
      extruder_index: 0,
      length: -10,
    })
    expect(changeFilament("1", { ams: 0, slot: 2, from: -1, to: 210 }).body).toMatchObject({
      command: "ams_change_filament",
      ams_id: 0,
      target: 2,
      slot_id: 2,
      tar_temp: 210,
    })
    // A1's tray is 0: Studio's target is then the unit.
    expect(changeFilament("1", { ams: 0, slot: 0, from: -1, to: -1 }).body).toMatchObject({
      target: 0,
    })
    expect(changeFilament("1", { ams: 0, from: 210, to: -1 }).body).toMatchObject({
      target: 255,
      slot_id: 255,
      curr_temp: 210,
    })
  })

  test("words as temperatures and lengths", () => {
    expect(degrees("Off")).toBe(0)
    expect(degrees("220")).toBe(220)
    expect(degrees("220°C")).toBe(220)
    expect(degrees("hot")).toBeUndefined()
    expect(millimeters("+10")).toBe(10)
    expect(millimeters("−5")).toBe(-5)
    expect(millimeters("x")).toBeUndefined()
    expect(celsius(220)).toBe("220°C (428°F)")
  })
})

describe("the widget's controls", () => {
  test("an idle P2S: its heaters, the chamber read only, and the AMS's load; no extruder while cold", () => {
    const cells = controlsFor(view(P2S, "P2S", "p2s"), false)
    expect(cells.map((c) => [c.title || c.label, c.label])).toEqual([
      ["Nozzle", "28°C (82°F)"],
      ["Bed", "23°C (73°F)"],
      ["Chamber", "27°C (81°F)"],
      ["Filament", "Filament"],
    ])
    expect(cells[2]?.groups).toEqual([])
    expect(cells[0]?.current).toEqual({ nozzle: "Off" })
    expect(cells[3]?.groups).toEqual([{ key: "slot", choices: ["A1", "A2", "A3"] }])
  })

  test("a hot idle nozzle offers the extruder", () => {
    const hot = mergePush(P1P, { nozzle_temper: 215, nozzle_target_temper: 215 })
    const cells = controlsFor(view(hot, "P1P"), false)
    expect(cells.map((c) => c.label)).toEqual(["215°C (419°F)", "24°C (75°F)", "Extrude"])
    expect(cells[2]?.groups).toEqual([
      { key: "mm", choices: ["−25", "−10", "−5", "+5", "+10", "+25"] },
    ])
  })

  test("heating shows where it's headed; a target off the steps is offered too", () => {
    const warming = mergePush(P1P, { bed_temper: 41, bed_target_temper: 62 })
    const [, bed] = controlsFor(view(warming, "P1P"), false)
    expect(bed?.label).toBe("41 → 62°C (144°F)")
    expect(bed?.current).toEqual({ bed: "62" })
    expect(bed?.groups[0]?.choices).toContain("62")
  })

  test("printing: only the heaters, and the H2C's chamber is settable", () => {
    const cells = controlsFor(view(H2C, "H2C"), true)
    expect(cells.map((c) => c.title)).toEqual(["Left", "Right", "Bed", "Chamber"])
    expect(cells[3]?.groups[0]?.choices).toEqual(["Off", "40", "45", "50", "55", "60", "65"])
  })

  test("offline: nothing", () => {
    expect(
      controlsFor(viewOf({ id: "x", name: "x", model: "P1P" }, P1P, false, new Map(), 0), false),
    ).toEqual([])
  })
})

const at = (temp: number, target: number) => [{ key: "nozzle" as const, temp, target }]

describe("telling the heaters", () => {
  test("a target moving, getting there, or 5° after 5 s", () => {
    expect(worthTelling(undefined, at(20, 0), 0)).toBe(true)
    expect(worthTelling({ heaters: at(20, 0), at: 0 }, at(20, 220), 100)).toBe(true)
    expect(worthTelling({ heaters: at(20, 220), at: 0 }, at(23, 220), 10_000)).toBe(false)
    expect(worthTelling({ heaters: at(20, 220), at: 0 }, at(26, 220), 1000)).toBe(false)
    expect(worthTelling({ heaters: at(20, 220), at: 0 }, at(26, 220), 6000)).toBe(true)
    expect(worthTelling({ heaters: at(210, 220), at: 0 }, at(219, 220), 1000)).toBe(true)
    expect(worthTelling({ heaters: at(219, 220), at: 0 }, at(221, 220), 9000)).toBe(false)
  })
})
