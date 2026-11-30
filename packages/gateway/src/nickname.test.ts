// Agents named a Mac by a short name of their own (`macos@<short>`) where its instance goes by the
// machine's full name, and got "No app macos-<short>" (Nov 30). A per-machine instance answers to
// any run of its machine's words that fits only it.
import { expect, test } from "bun:test"

import { byNickname } from "./gateway.ts"

const instances = [
  ["macos-attic-tower-small", { extension: "macos", machine: "attic-tower-small" }],
  ["macos-attic-laptop-thin", { extension: "macos", machine: "attic-laptop-thin" }],
  ["macos-box-pi", { extension: "macos", machine: "box-pi" }],
  ["printer-attic-tower-small", { extension: "printer", machine: "attic-tower-small" }],
] as const

test("a nickname that fits one machine names its instance", () => {
  expect(byNickname("macos-small", instances)).toBe("macos-attic-tower-small")
  expect(byNickname("macos-tower-small", instances)).toBe("macos-attic-tower-small")
  expect(byNickname("macos-thin", instances)).toBe("macos-attic-laptop-thin")
  expect(byNickname("macos-pi", instances)).toBe("macos-box-pi")
  expect(byNickname("printer-small", instances)).toBe("printer-attic-tower-small")
})

test("one that fits several, or none, or a part of a word, names nothing", () => {
  expect(byNickname("macos-attic", instances)).toBeUndefined()
  expect(byNickname("macos-studio", instances)).toBeUndefined()
  expect(byNickname("macos-smal", instances)).toBeUndefined()
  expect(byNickname("printer-thin", instances)).toBeUndefined()
  expect(byNickname("small", instances)).toBeUndefined()
})
