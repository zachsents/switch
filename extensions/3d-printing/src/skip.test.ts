import { expect, test } from "bun:test"

import { listOf, pick, skipObjects, skippedOf } from "./skip.ts"

const guards = [
  { index: 1, id: 88, name: "guard-w9.60-3dot", where: "back-right" },
  { index: 2, id: 77, name: "guard-w9.50-2dot", where: "back-left" },
  { index: 3, id: 66, name: "guard-w9.40-1dot", where: "front" },
]

test("an object is named by its number, its id, its name or a part only it has", () => {
  expect(pick(guards, [2]).map((o) => o.id)).toEqual([77])
  expect(pick(guards, ["77"]).map((o) => o.id)).toEqual([77])
  expect(pick(guards, ["guard-w9.50-2dot"]).map((o) => o.id)).toEqual([77])
  expect(pick(guards, ["9.50", "1dot"]).map((o) => o.id)).toEqual([77, 66])
})

test("a name more than one object has, or none, is refused with the plate's objects", () => {
  expect(() => pick(guards, ["guard"])).toThrow(/could be 3 objects/u)
  expect(() => pick(guards, ["9.70"])).toThrow(/No object on this plate is "9.70"/u)
})

test("the request carries the whole list, and s_obj reads back", () => {
  expect(skipObjects("5", [77, 66])).toEqual({
    section: "print",
    body: { sequence_id: "5", command: "skip_objects", obj_list: [77, 66] },
  })
  expect(skippedOf({ s_obj: [77] })).toEqual([77])
  expect(skippedOf({})).toEqual([])
  expect(listOf(guards, [77])).toContain("2. guard-w9.50-2dot (id 77, back-left): skipped")
})
