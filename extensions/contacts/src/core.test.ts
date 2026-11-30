import { describe, expect, test } from "bun:test"

import { googleAccountIn } from "./core.ts"

const SCOPE = "https://www.googleapis.com/auth/contacts"

describe("googleAccountIn", () => {
  test("a core that didn't answer is no answer, not no account", () => {
    expect(googleAccountIn(null, SCOPE)).toBeUndefined()
    expect(googleAccountIn({ error: "gone" }, SCOPE)).toBeUndefined()
  })

  test("the first Google account that granted the scope", () => {
    const r = {
      connections: [
        { provider: "spotify", account: "z", scopes: [SCOPE] },
        { provider: "google", account: "a@x.com", scopes: ["gmail.readonly"] },
        { provider: "google", account: "b@x.com", scopes: ["spreadsheets", SCOPE] },
        { provider: "google", account: "c@x.com", scopes: [SCOPE] },
      ],
    }
    expect(googleAccountIn(r, SCOPE)).toBe("b@x.com")
  })

  test("none granted it: null", () => {
    const r = { connections: [{ provider: "google", account: "a@x.com", scopes: [] }] }
    expect(googleAccountIn(r, SCOPE)).toBeNull()
    expect(googleAccountIn({ connections: [] }, SCOPE)).toBeNull()
  })
})
