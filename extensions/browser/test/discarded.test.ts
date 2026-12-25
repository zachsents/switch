// A background tab Chrome dropped to save memory comes back in one with no size, whose page draws
// nothing. Dec 25: a watch went on reading its inbox in one, where no row was ever drawn, and failed
// each time until its tab was closed.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"

import * as chrome from "../src/chrome.ts"
import type { Json } from "../src/chrome.ts"
import { withTab } from "../src/tab.ts"
import { fakeHands } from "./hands.ts"
import { relay, until } from "./relay.ts"

setDefaultTimeout(30_000)

const INBOX = "https://mail.example/inbox"
const hands = fakeHands()
let link: ReturnType<typeof relay> | null = null

const take = async (call: Json) => {
  try {
    const params = chrome.isJson(call.params) ? call.params : {}
    link?.reply(call, { result: await hands.call(String(call.method), params) })
  } catch (error) {
    link?.reply(call, { error: String(error) })
  }
}

beforeAll(async () => {
  chrome.serve()
  link = relay(process.pid, (call) => {
    void take(call)
  })
  await until(chrome.hasHands)
})

afterAll(async () => {
  link?.end()
  await until(() => !chrome.connected())
})

const navigate = async (session: string) => {
  await withTab(session, null, async (tab) => {
    await tab.navigate(INBOX)
  })
  const tab = await hands.on(session)
  if (tab === null) {
    throw new Error("The session has no tab")
  }
  return tab
}

test("a session whose tab Chrome dropped goes on in a new one, with a size", async () => {
  const first = await navigate("watch")
  expect(await navigate("watch")).toBe(first)
  await hands.discard(first.id)
  expect(await hands.on("watch")).toMatchObject({ url: INBOX, width: 0 })
  const now = await navigate("watch")
  expect(now).toMatchObject({ url: INBOX, width: 1200 })
  // The one with no size is closed, and the page was loaded in none but the new one.
  expect([...hands.tabs.values()]).toEqual([now])
  const loads = hands.sent.filter((c) => c.method === "Page.navigate").map((c) => c.tab)
  expect(loads).toEqual([first.id, first.id, now.id])
})

test("a tab the user gave a session is never closed for having none", async () => {
  const theirs = hands.openByHand("https://news.example/", 0)
  await hands.call("adopt", { session: "theirs", tabId: theirs })
  expect(await navigate("theirs")).toMatchObject({ id: theirs, url: INBOX })
})
