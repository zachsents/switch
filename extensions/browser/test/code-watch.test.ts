// Dec 25: a code card opened though the code's mail had come, and once it was up nothing looked again,
// so only the user could answer it. While a card is up the sources are read on, and a code that comes
// late goes in and closes it.
/* oxlint-disable require-await -- stand-ins answer at once */
import { describe, expect, test } from "bun:test"

import { watchForCode } from "../src/code-watch.ts"
import type { Applied } from "../src/code-watch.ts"
import { findCode, lookedSaid, siteSources } from "../src/codes.ts"

/** A card that's up, its sources answering `codes` look by look (null: none yet). */
const card = (codes: readonly (string | null)[], applies: readonly Applied[]) => {
  const state = {
    open: true,
    looks: 0,
    put: [] as string[],
    closed: [] as string[],
    kept: [] as string[],
  }
  const run = async (onLook: (n: number) => void = () => {}) => {
    await watchForCode({
      sources: [{ app: "google", tool: "authentication_code", input: { site: "example.com" } }],
      since: Date.now() - 60_000,
      wait: 600_000,
      open: () => state.open,
      sleep: async () => {},
      caller: async () => {
        const code = codes[state.looks] ?? null
        state.looks += 1
        onLook(state.looks)
        if (state.looks > 50) {
          state.open = false
        }
        return code === null ? { found: false } : { found: true, code }
      },
      keep: (code) => {
        state.kept.push(code)
      },
      apply: async (code) => {
        state.put.push(code)
        return applies[state.put.length - 1] ?? "connected"
      },
      close: async (status) => {
        state.closed.push(status)
        state.open = false
      },
    })
  }
  return { state, run }
}

describe("a code card that's up", () => {
  test("is answered and closed by a code that comes late", async () => {
    const { state, run } = card([null, null, null, "604213"], ["connected"])
    await run()
    expect(state).toMatchObject({ looks: 4, put: ["604213"], closed: ["done"] })
  })

  test("stays for the next code when the page refuses one", async () => {
    const { state, run } = card(["111111", null, "604213"], ["refused", "connected"])
    await run()
    expect(state).toMatchObject({ put: ["111111", "604213"], closed: ["done"] })
  })

  test("closes as moot once its page is gone", async () => {
    const { state, run } = card(["604213"], ["gone"])
    await run()
    expect(state.closed).toEqual(["dismissed"])
  })

  test("stops once answered elsewhere, keeping a code it had just taken", async () => {
    const { state, run } = card([null, "604213"], [])
    await run((n) => {
      state.open = n < 2
    })
    expect(state).toMatchObject({ looks: 2, put: [], closed: [], kept: ["604213"] })
  })
})

describe("a look that finds nothing", () => {
  test("says why, by source, and never what a message said", async () => {
    const { code, looked } = await findCode({
      sources: siteSources("example.com", ["macos-air", "macos-mini"]),
      since: Date.now(),
      wait: 0,
      caller: async (app) => {
        if (app === "macos-air") {
          throw new Error("asleep")
        }
        return app === "google"
          ? { found: false, checked: { listed: 2, no_code: 2, words: "secret 604213" } }
          : { found: false }
      },
    })
    expect(code).toBeNull()
    expect(lookedSaid(looked)).toBe(
      "google: listed 2, no_code 2; macos-air: didn't answer; macos-mini: none came",
    )
  })

  test("asks no source further back than it takes, however long the card is up", async () => {
    const asked: number[] = []
    await findCode({
      sources: siteSources("example.com", []),
      since: Date.now() - 15 * 60_000,
      wait: 0,
      caller: async (_app, _name, args) => {
        asked.push(Number(args.since))
        return { found: false }
      },
    })
    expect(asked[0]).toBeGreaterThan(Date.now() - 10 * 60_000)
  })
})
