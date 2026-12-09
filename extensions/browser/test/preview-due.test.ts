import { describe, expect, test } from "bun:test"

import { dueNow, EVERY } from "../src/preview.ts"
import type { Kept } from "../src/preview.ts"

const MIN = 60_000

const page = (url: string, over: Partial<Kept>): Kept => ({
  image: `/blobs/${url.length}`,
  url,
  title: "",
  takenAt: 0,
  width: 1280,
  signedIn: false,
  every: EVERY["5m"],
  askedAt: 0,
  triedAt: 0,
  ...over,
})

describe("dueNow", () => {
  test("a page asked for and past its interval is due", () => {
    const k = page("https://a.example/", { askedAt: 0, takenAt: 0 })
    expect(dueNow([k], 6 * MIN)).toEqual([k])
  })

  test("a page not yet past its interval isn't", () => {
    const k = page("https://a.example/", { askedAt: 0, takenAt: 2 * MIN })
    expect(dueNow([k], 6 * MIN)).toEqual([])
  })

  test("a timer firing late takes no page that stopped being asked for meanwhile", () => {
    // Asked for at 0, every 5 min: kept up until 15 min. A timer set at 12 min for its next try
    // at 15 min that fires at 21 min (the Mac asleep) takes it no more.
    const k = page("https://gone.example/", { askedAt: 0, takenAt: 10 * MIN, triedAt: 10 * MIN })
    expect(dueNow([k], 21 * MIN)).toEqual([])
  })

  test("a late timer still takes the pages asked for, each judged on its own", () => {
    const gone = page("https://gone.example/", { askedAt: 0, takenAt: 10 * MIN })
    const live = page("https://live.example/", { askedAt: 20 * MIN, takenAt: 10 * MIN })
    expect(dueNow([gone, live], 21 * MIN)).toEqual([live])
  })

  test("a page being taken isn't taken twice", () => {
    const k = page("https://a.example/", { askedAt: 0, takenAt: 0 })
    expect(dueNow([k], 6 * MIN, () => true)).toEqual([])
  })
})
