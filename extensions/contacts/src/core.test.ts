import { describe, expect, test } from "bun:test"

import { googleAccountsIn } from "./core.ts"

const SCOPE = "https://www.googleapis.com/auth/contacts"

describe("googleAccountsIn", () => {
  test("a core that didn't answer is no answer, not no account", () => {
    expect(googleAccountsIn(null, SCOPE)).toBeUndefined()
    expect(googleAccountsIn({ error: "gone" }, SCOPE)).toBeUndefined()
  })

  test("every Google account that granted the scope, in order", () => {
    const r = {
      connections: [
        { provider: "spotify", account: "z", scopes: [SCOPE] },
        { provider: "google", account: "a@x.com", scopes: ["gmail.readonly"] },
        { provider: "google", account: "b@x.com", scopes: ["spreadsheets", SCOPE] },
        { provider: "google", account: "c@x.com", scopes: [SCOPE] },
      ],
    }
    expect(googleAccountsIn(r, SCOPE)).toEqual(["b@x.com", "c@x.com"])
  })

  test("none granted it: empty", () => {
    const r = { connections: [{ provider: "google", account: "a@x.com", scopes: [] }] }
    expect(googleAccountsIn(r, SCOPE)).toEqual([])
    expect(googleAccountsIn({ connections: [] }, SCOPE)).toEqual([])
  })
})
