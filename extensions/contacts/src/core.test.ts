import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { ModelError } from "switch-ext-kit"

import { CORE_AWAY, googleAccountsIn, tokenThrough } from "./core.ts"
import { NO_HOST } from "./heartbeat.ts"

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

/** What asking for a token comes to when the host says `token`. */
const asked = async (token: Effect.Effect<string, ModelError>) =>
  await Effect.runPromise(
    tokenThrough({ token: () => token }, "a@x.com", 50).pipe(
      Effect.catch((error) => Effect.succeed(`failed: ${error.message}`)),
    ),
  )
const fails = (message: string) => Effect.fail(new ModelError({ message }))

describe("tokenThrough", () => {
  test("a core that says nothing, or no host to ask, is the core away", async () => {
    expect(await asked(Effect.never)).toBe(`failed: ${CORE_AWAY}`)
    expect(await asked(fails(NO_HOST))).toBe(`failed: ${CORE_AWAY}`)
  })

  test("what the core answered is kept: its token, or why there's none", async () => {
    expect(await asked(Effect.succeed("t"))).toBe("t")
    expect(await asked(fails("a@x.com isn't connected"))).toBe("failed: a@x.com isn't connected")
  })
})
