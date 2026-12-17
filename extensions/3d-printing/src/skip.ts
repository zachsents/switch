// Skipping objects mid-print: the printer stops printing the objects named and goes on with the rest
// (Bambu's skip_objects, by the identify_id each object has on the plate). The plate's objects come from
// the copy sent to the printer (lib/bambu.py objects).

import { Schema } from "effect"

import type { Request } from "./payloads.ts"
import type { Raw } from "./state.ts"

export const plateObject = Schema.Struct({
  /** 1-based, in the order the plate lists them. */
  index: Schema.Number,
  /** The identify_id skip_objects takes. */
  id: Schema.Number,
  name: Schema.String,
  x: Schema.optionalKey(Schema.Number),
  y: Schema.optionalKey(Schema.Number),
  /** Where on the plate, as seen from the printer's front: front-left ... back-right. */
  where: Schema.optionalKey(Schema.String),
})
export type PlateObject = typeof plateObject.Type

/** lib/bambu.py objects: labels is whether the G-code labels its objects, so the printer can skip them. */
export const decodePlate = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ labels: Schema.Boolean, objects: Schema.Array(plateObject) }),
  ),
)
export type Plate = ReturnType<typeof decodePlate>

/** The ids the printer reports skipped (s_obj). */
export const skippedOf = (raw: Raw): number[] =>
  Array.isArray(raw.s_obj) ? raw.s_obj.filter((x): x is number => typeof x === "number") : []

export const skipObjects = (seq: string, ids: readonly number[]): Request => ({
  section: "print",
  body: { sequence_id: seq, command: "skip_objects", obj_list: [...ids] },
})

const describe = (o: PlateObject) =>
  `${String(o.index)}. ${o.name} (id ${String(o.id)}${o.where === undefined ? "" : `, ${o.where}`})`

export const listOf = (objects: readonly PlateObject[], skipped: readonly number[]) =>
  objects.map((o) => `${describe(o)}${skipped.includes(o.id) ? ": skipped" : ""}`).join("\n")

/**
 * The plate's objects each wanted one means: its index on the plate (1, 2...), its id, its exact name, or a
 * part of a name only it has. An error names what's ambiguous or missing.
 */
export const pick = (objects: readonly PlateObject[], wanted: readonly (string | number)[]) => {
  const chosen: PlateObject[] = []
  for (const w of wanted) {
    const text = String(w).trim().toLowerCase()
    const n = Number(text)
    let found: readonly PlateObject[] = []
    if (Number.isInteger(n) && text !== "") {
      found = objects.filter((o) => o.id === n)
      if (found.length === 0) {
        found = objects.filter((o) => o.index === n)
      }
    }
    if (found.length === 0) {
      found = objects.filter((o) => o.name.toLowerCase() === text)
    }
    if (found.length === 0) {
      found = objects.filter((o) => o.name.toLowerCase().includes(text))
    }
    if (found.length === 0) {
      throw new Error(
        `No object on this plate is "${String(w)}". Its objects:\n${listOf(objects, [])}`,
      )
    }
    if (found.length > 1) {
      throw new Error(
        `"${String(w)}" could be ${String(found.length)} objects; name one by its number or id:\n${listOf(found, [])}`,
      )
    }
    const [one] = found
    if (one !== undefined && !chosen.includes(one)) {
      chosen.push(one)
    }
  }
  return chosen
}
