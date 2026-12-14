import { describe, expect, test } from "bun:test"

import { newWatch, take } from "./approach.ts"

const row = (seq: number, time: number, kind: string, extra: Record<string, string> = {}) => ({
  seq,
  time,
  kind,
  id: extra.id ?? null,
  name: extra.name ?? null,
  inner: null,
  command: extra.command ?? null,
  path: null,
  input: extra.input ?? null,
  said: extra.said ?? null,
})

describe("approach check", () => {
  test("only the guard's own stop of what ran counts, not a search quoting one", () => {
    const w = newWatch()
    const guard = "mesh-python: stopped the script at 5.4 GB: past the 5 GB one may use on this Mac"
    take(w, row(1, 0, "tool", { id: "g", name: "Bash", command: "grep -r killed logs/" }))
    take(w, row(2, 1, "result", { id: "g", said: `${guard}\n${guard}` }))
    take(w, row(3, 2, "wake", { said: "Approach check: solids.py was killed at 8.1 GB" }))
    expect(w.memoryStops).toBe(0)
    for (const id of ["a", "b"]) {
      take(w, row(4, 3, "tool", { id, name: "Bash", command: "python3 solids.py" }))
      take(w, row(5, 4, "result", { id, said: guard }))
    }
    expect(w.memoryStops).toBe(2)
  })
})
