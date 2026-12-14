import { expect, test } from "bun:test"
import { scopesFor } from "./connections.ts"

const gmail = "https://www.googleapis.com/auth/gmail.readonly"
const scopes = [gmail, "https://www.googleapis.com/auth/pubsub"]

test("a Workspace account, or one not known yet, goes without Google's Cloud scopes", () => {
  expect(scopesFor("google", "me@example.com", scopes)).toEqual([gmail])
  expect(scopesFor("google", undefined, scopes)).toEqual([gmail])
})
