// A printer's heaters as commands: what sets each one (G-code on a P1, Bambu's JSON on the H2 and
// P2S, which refuse hand-sent G-code), the temperatures each takes, and how they read.
import { bedTemp, chamberTemp, gcode, nozzleTemp } from "./payloads.ts"
import type { Request } from "./payloads.ts"
import { heatersOf, takesJson } from "./state.ts"
import type { Heater, HeaterKey, Raw } from "./state.ts"

export const HEATERS: readonly HeaterKey[] = ["nozzle", "left", "right", "bed", "chamber"]

/** The highest target each heater is set to. */
export const MAX_C: Readonly<Record<HeaterKey, number>> = {
  nozzle: 300,
  left: 300,
  right: 300,
  bed: 110,
  chamber: 65,
}

/** A heated chamber's lowest target: below it, its heating is off (Bambu's X1E and H2 guides). */
export const CHAMBER_MIN_C = 40

/** Printers that heat their chamber: the H2 family. The P2S, X1 and P1 only read theirs, if at all. */
export const heatsChamber = (model: string) => /^H2/iu.test(model)

/** A nozzle hot enough to push filament through. */
export const MIN_EXTRUDE_C = 190

/** A temperature as given: a number, or words ("Off", "220", "220°C"); undefined if neither. */
export const degrees = (x: number | string): number | undefined => {
  if (typeof x === "number") {
    return Number.isFinite(x) ? Math.round(x) : undefined
  }
  const t = x.trim().toLowerCase()
  if (t === "off") {
    return 0
  }
  const n = Number(t.replace(/\s*°\s*c?$/u, ""))
  return t !== "" && Number.isFinite(n) ? Math.round(n) : undefined
}

/** A length as given: a number, or words ("+10", "−5", "10 mm"); undefined if neither. */
export const millimeters = (x: number | string): number | undefined => {
  if (typeof x === "number") {
    return Number.isFinite(x) ? x : undefined
  }
  const t = x
    .trim()
    .replace(/^[−–]/u, "-")
    .replace(/\s*mm$/u, "")
  const n = Number(t)
  return t !== "" && Number.isFinite(n) ? n : undefined
}

/** °C, then °F: "220°C (428°F)". */
export const celsius = (c: number) => `${c}°C (${Math.round((c * 9) / 5 + 32)}°F)`

/** The heater a name means on this printer: `nozzle` on a two-extruder printer is its main, the right. */
export const heaterOf = (raw: Raw, key: HeaterKey): HeaterKey | undefined => {
  const keys = new Set(heatersOf(raw).map((h) => h.key))
  if (keys.has(key)) {
    return key
  }
  return key === "nozzle" && keys.has("right") ? "right" : undefined
}

/** A heater's target now, as the printer reports it. */
export const targetOf = (raw: Raw, key: HeaterKey) =>
  heatersOf(raw).find((h) => h.key === key)?.target

/** Why a target can't be set on this heater, or null. */
export const refusal = (key: HeaterKey, temp: number, model: string): string | null => {
  if (key === "chamber" && !heatsChamber(model)) {
    return `The ${model} doesn't heat its chamber`
  }
  if (temp < 0 || temp > MAX_C[key]) {
    return `The ${key} goes to ${MAX_C[key]}°C`
  }
  if (key === "chamber" && temp > 0 && temp < CHAMBER_MIN_C) {
    return `The chamber heats from ${CHAMBER_MIN_C}°C; 0 turns it off`
  }
  return null
}

/**
 * The heaters asked for and their targets, each checked against this printer, or what's wrong
 * with the first that can't be.
 */
export const askedOf = (
  raw: Raw,
  printer: { readonly name: string; readonly model: string },
  given: Readonly<Partial<Record<HeaterKey, number | string>>>,
): [HeaterKey, number][] | string => {
  const asked: [HeaterKey, number][] = []
  for (const key of HEATERS) {
    const said = given[key]
    if (said === undefined) {
      continue
    }
    const t = degrees(said)
    if (t === undefined) {
      return `${key}: "${String(said)}" isn't a temperature`
    }
    const heater = heaterOf(raw, key)
    if (heater === undefined) {
      return `${printer.name} has no ${key} heater`
    }
    const why = refusal(heater, t, printer.model)
    if (why !== null) {
      return why
    }
    asked.push([heater, t])
  }
  return asked.length === 0 ? "Give a nozzle, left, right, bed or chamber temperature" : asked
}

/** What sets one heater's target. */
export const heatRequest = (raw: Raw, key: HeaterKey, temp: number, seq: string): Request => {
  const json = takesJson(raw)
  switch (key) {
    case "bed": {
      return json ? bedTemp(seq, temp) : gcode(seq, [`M140 S${temp}`])
    }
    case "chamber": {
      return chamberTemp(seq, temp)
    }
    case "left": {
      return nozzleTemp(seq, 1, temp)
    }
    case "right": {
      return nozzleTemp(seq, 0, temp)
    }
    case "nozzle": {
      return json ? nozzleTemp(seq, 0, temp) : gcode(seq, [`M104 S${temp}`])
    }
    default: {
      return key satisfies never
    }
  }
}

/** A printer's heaters as last told, and when. */
export interface Told {
  readonly heaters: readonly Heater[]
  readonly at: number
}

/** Moved this far, a heater is told again, at most every TELL_MS. */
const TELL_C = 5
const TELL_MS = 5000

const there = (x: Heater) => x.target > 0 && Math.abs(x.temp - x.target) <= 2

/** Whether a printer's heaters are worth telling: a target moved, one got there, or one moved TELL_C. */
export const worthTelling = (told: Told | undefined, heaters: readonly Heater[], at: number) =>
  told === undefined ||
  told.heaters.length !== heaters.length ||
  heaters.some((h, i) => {
    const was = told.heaters[i]
    if (was === undefined || was.key !== h.key || was.target !== h.target) {
      return true
    }
    return (
      (there(h) && !there(was)) ||
      (Math.abs(h.temp - was.temp) >= TELL_C && at - told.at >= TELL_MS)
    )
  })
