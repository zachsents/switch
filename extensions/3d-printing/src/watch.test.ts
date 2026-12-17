import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import type { PlateObject } from "./skip.ts"
import { JUDGE, promptOf, SCREEN, SECOND, verdictOf, verdicts, Watch, WATCH_MS } from "./watch.ts"
import type { Card, Caught, Host, Running } from "./watch.ts"

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])
const say = (verdict: string, confidence = 0.9, object: number | null = null) =>
  JSON.stringify({
    view: "clear",
    verdict,
    kind: verdict === "ok" ? "none" : "spaghetti",
    where: "back-left",
    object,
    confidence,
    why: "a tangle grows",
  })

const objects: PlateObject[] = [
  { index: 1, id: 66, name: "guard-9.40", where: "front-center" },
  { index: 2, id: 77, name: "guard-9.50", where: "back-left" },
]

let dir: string
let clock = Date.now()
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "watch-"))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

// The fake host answers at once, as the real one answers later.
// oxlint-disable require-await
/** A fake host whose models answer `screen` and `judge` per look, and that records what was done. */
const fake = (
  screen: string[],
  judge: string[],
  plate: PlateObject[] | null = null,
  second: string[] = [],
) => {
  const done = {
    skipped: [] as number[][],
    paused: 0,
    cards: [] as Card[],
    caught: [] as Caught[],
    seen: [] as string[],
  }
  const host: Host = {
    see: async (model) => {
      done.seen.push(model)
      const queue = { [SCREEN]: screen, [SECOND]: second }[model] ?? judge
      const text = queue.shift() ?? say("ok")
      return { text, ms: 1, cost: model === SCREEN ? 0.001 : 0.01 }
    },
    frame: async () => ({ jpeg: JPEG, at: clock, live: true }),
    objects: async () => plate,
    skip: async (_p, ids) => {
      done.skipped.push([...ids])
      return "skipped"
    },
    pause: async () => {
      done.paused += 1
    },
    card: async (c) => {
      done.cards.push(c)
      return `item-${String(done.cards.length)}`
    },
    closeCard: async () => {},
    blob: async () => "sha256:x",
    caught: (c) => {
      done.caught.push(c)
    },
    log: () => {},
  }
  return { host, done }
}

const running = (over: Partial<Running> = {}): Running => ({
  id: "h2c",
  name: "Delta",
  model: "H2C",
  state: "RUNNING",
  file: "guards",
  layer: 40,
  layers: 150,
  job: "h2c-1",
  skipped: [],
  ...over,
})

/** `n` looks, WATCH_MS apart, each finished before the next. */
const looks = async (w: Watch, n: number, over: Partial<Running> = {}): Promise<void> => {
  if (n === 0) {
    return
  }
  clock += WATCH_MS
  w.look(running(over), clock)
  await w.drained()
  await looks(w, n - 1, over)
}

describe("verdicts", () => {
  test("an answer that isn't JSON is unknown, never a failure", () => {
    expect(verdictOf("I think it's fine").verdict).toBe("unknown")
    expect(verdictOf(`Sure: ${say("failure", 0.95, 2)}`)).toMatchObject({
      verdict: "failure",
      confidence: 0.95,
      object: 2,
    })
  })
  test("the prompt names the plate's objects and what was skipped", () => {
    const p = promptOf(
      {
        name: "Delta",
        model: "H2C",
        file: "guards",
        layer: 40,
        layers: 150,
        objects,
        skipped: [77],
        resumed: false,
        note: "a white strip at the back",
      },
      4,
    )
    expect(p).toContain("2. guard-9.50, back-left (skipped")
    expect(p).toContain("a white strip at the back")
  })
})

describe("the watcher", () => {
  test("a cheap screen only, while it looks fine", async () => {
    const { host, done } = fake([], [])
    const w = new Watch(host, dir)
    await looks(w, 5)
    expect(done.seen.every((m) => m === SCREEN)).toBe(true)
    expect(done.seen.length).toBe(3)
    expect(verdicts(dir).length).toBe(3)
  })
  test("one sure failure isn't enough: it acts on the second in a row, and pauses a one-object plate", async () => {
    const { host, done } = fake([say("failure"), say("failure")], [say("failure"), say("failure")])
    const w = new Watch(host, dir)
    await looks(w, 3)
    expect(done.paused).toBe(0)
    await looks(w, 1)
    expect(done.paused).toBe(1)
    expect(done.cards).toHaveLength(1)
    expect(done.cards[0]?.urgent).toBe(true)
    expect(done.caught[0]?.action).toBe("paused")
  })
  test("a failure the judge names on a plate of several objects skips that one, and the card isn't urgent", async () => {
    const { host, done } = fake(
      [say("watch"), say("watch")],
      [say("failure", 0.9, 2), say("failure", 0.9, 2)],
      objects,
    )
    const w = new Watch(host, dir)
    await looks(w, 4)
    expect(done.skipped).toEqual([[77]])
    expect(done.paused).toBe(0)
    expect(done.cards[0]?.urgent).toBe(false)
  })
  test("the judge unsure, or the screen fine, never acts", async () => {
    const { host, done } = fake(
      [say("failure"), say("failure"), say("failure")],
      [say("failure", 0.5), say("watch"), say("failure", 0.6)],
    )
    const w = new Watch(host, dir)
    await looks(w, 5)
    expect(done.paused + done.skipped.length + done.cards.length).toBe(0)
    expect(done.seen.filter((m) => m === JUDGE)).toHaveLength(3)
  })
  test("the judge sure and the second opinion agreeing acts on the first check", async () => {
    const { host, done } = fake([say("watch")], [say("failure")], null, [say("failure", 0.7)])
    const w = new Watch(host, dir)
    await looks(w, 3)
    expect(done.paused).toBe(1)
    expect(done.caught[0]?.kind).toBe("spaghetti")
  })
  test("the view hidden or a stale frame: no check", async () => {
    const { host, done } = fake([], [])
    const w = new Watch(
      { ...host, frame: async () => ({ jpeg: JPEG, at: clock - 10 * 60_000, live: false }) },
      dir,
    )
    await looks(w, 4)
    expect(done.seen).toHaveLength(0)
  })
})
