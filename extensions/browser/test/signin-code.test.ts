// A sign-in that reaches a page asking for a texted or emailed one-time code reads it from the
// user's texts and mail itself (codes.ts), and only says a code is still needed when none came.
// A stand-in tab plays the page; the core is out of reach, so the vault isn't used.
/* oxlint-disable require-await -- stand-ins answer at once */
import { beforeAll, describe, expect, test } from "bun:test"

import { findCode, siteSources } from "../src/codes.ts"
import type { Json } from "../src/chrome.ts"
import { signIn } from "../src/signin.ts"
import type { Tab } from "../src/tab.ts"

beforeAll(() => {
  process.env.SWITCH_URL = "http://127.0.0.1:9"
})

/** A code page: one field, gone once a code is put in and sent. */
const codePage = (trust: string | null = null) => {
  const state = { filled: null as string | null, sent: false, trusted: false }
  const field = { n: 3, fp: "otp", kind: "code", boxes: 1, length: 0, line: '[3] textbox "Code"' }
  const tab = {
    log: { dialog: null, chooser: null, moved: false },
    info: async () => ({ url: "https://accounts.example.com/login/verify", title: "Verify" }),
    page: async (call: string) => {
      if (call === "trustDevice()") {
        state.trusted = trust !== null && !state.sent
        return state.trusted ? trust : null
      }
      if (call !== "signin()") {
        return null
      }
      return state.sent ? [] : [{ ...field, length: state.filled?.length ?? 0 }]
    },
    fillHidden: async (_n: number, text: string) => {
      state.filled = text
      return text.length
    },
    press: async () => {
      state.sent = true
    },
    settle: async () => null,
    point: async () => ({ x: 1, y: 1 }),
    clickAt: async () => null,
    keystrokes: async () => null,
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return { tab: tab as unknown as Tab, state }
}

describe("sign_in and texted codes", () => {
  test("fills the code the site texted or emailed, without asking", async () => {
    const { tab, state } = codePage()
    const asked: { site: string; since: number }[] = []
    const result = await signIn(tab, {}, async (site, since) => {
      asked.push({ site, since })
      return { code: "482913", looked: {} }
    })
    expect(asked).toHaveLength(1)
    expect(asked[0]?.site).toBe("accounts.example.com")
    expect(asked[0]?.since).toBeLessThan(Date.now() - 5 * 60_000)
    expect(state.filled).toBe("482913")
    expect(state.sent).toBe(true)
    expect(result.text).not.toContain("482913")
    expect(result.text).not.toContain("verification code is required")
  }, 20_000)

  test("ticks the page's trust-this-device box with the code", async () => {
    const { tab, state } = codePage('the "Trust this device for 60 days?" box')
    const result = await signIn(tab, {}, async () => ({ code: "482913", looked: {} }))
    expect(state.trusted).toBe(true)
    expect(state.sent).toBe(true)
    expect(result.text).toContain("Trust this device for 60 days")
  }, 20_000)

  test("boxes the page sends itself at the last one are filled, not empty, and nothing else is pressed", async () => {
    const { tab, state } = codePage()
    const typed: string[] = []
    const pressed: number[] = []
    Object.assign(tab, {
      page: async (call: string) => {
        if (call !== "signin()") {
          return null
        }
        return state.sent
          ? []
          : [{ n: 3, fp: "otp", kind: "code", boxes: 6, length: 0, line: '[3] textbox "Code"' }]
      },
      keystrokes: async (text: string) => {
        typed.push(text)
        state.sent = true
      },
      press: async () => {
        pressed.push(1)
      },
    })
    const result = await signIn(tab, { otp: "482913" })
    expect(typed).toEqual(["482913"])
    expect(pressed).toEqual([])
    expect(result.text).toContain("which the page sent on itself")
  }, 20_000)

  test("says a code is still needed only when none came", async () => {
    const { tab, state } = codePage()
    let looks = 0
    const result = await signIn(tab, {}, async () => {
      looks += 1
      return { code: null, looked: { google: "listed 2, no_code 2" } }
    })
    expect(looks).toBe(1)
    expect(state.filled).toBeNull()
    expect(result.text).toContain("none from this site was found")
    expect(result.text).toContain("google: listed 2, no_code 2")
  }, 20_000)
})

describe("findCode", () => {
  test("asks every Mac and Gmail by the site, and takes the first code any has", async () => {
    const calls: { app: string; args: Json }[] = []
    const since = Date.now() - 60_000
    const { code } = await findCode({
      sources: siteSources("accounts.example.com", ["macos-air", "macos-mini"]),
      since,
      wait: 0,
      caller: async (app, _name, args) => {
        calls.push({ app, args })
        if (app === "google") {
          throw new Error("offline")
        }
        return app === "macos-air" ? { found: true, code: "771204" } : { found: false }
      },
    })
    expect(code).toBe("771204")
    expect(calls.map((c) => c.app).toSorted()).toEqual(["google", "macos-air", "macos-mini"])
    expect(
      calls.every((c) => c.args.site === "accounts.example.com" && c.args.since === since),
    ).toBe(true)
  })

  test("looks again until the wait is up, then answers none", async () => {
    let n = 0
    const { code } = await findCode({
      sources: siteSources("example.com", []),
      since: 1,
      wait: 7000,
      sleep: async () => {},
      caller: async () => {
        n += 1
        return n === 2 ? { found: true, code: "5521" } : { found: false }
      },
    })
    expect(code).toBe("5521")
  })
})
