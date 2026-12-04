import { describe, expect, test } from "bun:test"

import { due, newWatch, settle, signsOf, take } from "./approach.ts"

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

const MIN = 60_000

describe("approach check", () => {
  test("a slow build run again and again is a sign", () => {
    const w = newWatch()
    let t = 1_796_000_000_000
    for (let i = 0; i < 4; i += 1) {
      take(
        w,
        row(i * 2, t, "tool", {
          id: `b${String(i)}`,
          name: "Bash",
          command: "python3 build_v5.py",
        }),
      )
      t += 70_000
      take(w, row(i * 2 + 1, t, "result", { id: `b${String(i)}`, said: "ok" }))
    }
    expect(signsOf(w, t).map((s) => s.key)).toContain("slow:build_v#.py:2")
    expect(due(w, t + 11 * MIN)).toBe(true)
  })

  test("a space's messages are each a new ask, not corrections", () => {
    const w = newWatch(true)
    for (let i = 0; i < 12; i += 1) {
      take(w, row(i, i * MIN, "user", { said: `ask ${String(i)}` }))
    }
    expect(signsOf(w, 12 * MIN)).toEqual([])
  })

  test("a call the work moved past isn't in flight, and a stopped turn isn't held", () => {
    const w = newWatch()
    take(w, row(1, 0, "tool", { id: "cut", name: "Bash", command: "curl -s x" }))
    take(w, row(2, 2 * MIN, "tool", { id: "next", name: "Bash", command: "ls" }))
    take(w, row(3, 2 * MIN, "result", { id: "next", said: "a" }))
    take(w, row(4, 2 * MIN, "text", { said: "done" }))
    expect(signsOf(w, 40 * MIN).map((s) => s.key)).toEqual(["held:120000"])
    w.last = 40 * MIN
    settle(new Map([["task-x", w]]), new Set(), 41 * MIN)
    expect(signsOf(w, 50 * MIN)).toEqual([])
  })

  test("repeated reactions aren't polling", () => {
    const w = newWatch()
    for (let i = 0; i < 5; i += 1) {
      take(w, row(i, i * 10_000, "tool", { id: `r${String(i)}`, name: "brain_react", input: "{}" }))
    }
    expect(signsOf(w, MIN).filter((s) => s.key.startsWith("poll"))).toEqual([])
  })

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
