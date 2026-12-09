import { expect, test } from "bun:test"
import { scopesFor } from "./connections.ts"

const gmail = "https://www.googleapis.com/auth/gmail.readonly"
const scopes = [gmail, "https://www.googleapis.com/auth/pubsub"]

test("a Workspace account, or one not known yet, goes without Google's Cloud scopes", () => {
  expect(scopesFor("google", "me@example.com", scopes)).toEqual([gmail])
  expect(scopesFor("google", undefined, scopes)).toEqual([gmail])
})

test("a Gmail account keeps them", () => {
  expect(scopesFor("google", "someone@gmail.com", scopes)).toEqual(scopes)
  expect(scopesFor("google", "Someone@GoogleMail.com", scopes)).toEqual(scopes)
})

test("another provider's scopes are as asked", () => {
  expect(scopesFor("spotify", undefined, scopes)).toEqual(scopes)
})
