import { describe, expect, test } from "bun:test"
import { Heartbeat } from "./events.ts"
import { GRACE_MS, heartbeat } from "./vitals.ts"
import type { Standing } from "./vitals.ts"

const beatOf = (printers: readonly Standing[], others: readonly string[]) => {
  const { draft, failing } = heartbeat(printers, others)
  return { beat: Heartbeat.decode(draft.payload), failing }
}

const printer = (name: string, problem: string, over: Partial<Standing> = {}): Standing => ({
  id: name.toLowerCase(),
  name,
  online: false,
  problem,
  downFor: GRACE_MS * 5,
  errors: [],
  ...over,
})

describe("heartbeat", () => {
  test("printers powered off or unreachable are offline, not the sense failing", () => {
    // Nov 29, 4:45 AM: all five lost power together, refused and timed out by turns.
    const { beat, failing } = beatOf(
      [
        printer("Delta", "Can't connect: connect ECONNREFUSED 192.168.1.118:8883"),
        printer("Alpha", "Can't connect: connack timeout"),
        printer("Bravo", "Can't connect: connect EHOSTDOWN 192.168.1.247:8883"),
        printer("Charlie", "Can't connect: connect EHOSTUNREACH 192.168.1.205:8883"),
        printer("Echo", "No answer"),
        printer("Foxtrot", "Connection lost"),
      ],
      [],
    )
    expect(failing).toBeNull()
    expect(beat.facts.failing).toBeNull()
    expect(beat.facts.printers.every((p) => p.state === "off")).toBe(true)
    expect(beat.summary).toContain("6 off")
    expect(beat.summary).toContain("Delta offline: Can't connect: connect ECONNREFUSED")
    expect(beat.summary).toContain("Alpha offline: Can't connect: connack timeout")
  })

  test("a session refused for another reason is the sense failing", () => {
    const { beat } = beatOf(
      [
        printer("Delta", "Can't connect: Connection refused: Not authorized"),
        printer("Alpha", "Can't connect: connack timeout"),
      ],
      [],
    )
    expect(beat.facts.failing).toBe("Delta: Can't connect: Connection refused: Not authorized")
    expect(beat.facts.printers.map((p) => p.state)).toEqual(["down", "off"])
    expect(beat.summary).toContain("Alpha offline")
  })

  test("a missing config, work that throws and a failed search are the sense failing", () => {
    const { failing } = beatOf(
      [
        printer("Delta", "ENOENT: no such file or directory, open 'printers/h2c.env'"),
        printer("Alpha", "", { online: true, downFor: 0, errors: ["reports failed: boom"] }),
      ],
      ["Finding moved printers: listen exited 1"],
    )
    expect(failing).toBe(
      "Delta: ENOENT: no such file or directory, open 'printers/h2c.env'; Alpha: reports failed: boom; Finding moved printers: listen exited 1",
    )
  })

  test("all online is nothing failing, and a fresh drop is still connecting", () => {
    const { beat } = beatOf(
      [
        printer("Delta", "", { online: true, downFor: 0 }),
        printer("Alpha", "Can't connect: Not authorized", { downFor: 1000 }),
      ],
      [],
    )
    expect(beat.facts.failing).toBeNull()
    expect(beat.summary).toBe("1 online, 1 connecting")
  })
})
