// close_tab goes back from a tab the page opened. Dec 26: the browser had the Chrome Web Store's 1.3,
// older than close_tab, and the call failed with only "the extension has no back_tab". And Chrome
// named the tab in front as the new one's opener, so a session behind it never moved to it.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import { Rejected } from "switch-ext-kit"

import * as chrome from "../src/chrome.ts"
import type { Json } from "../src/chrome.ts"
import { act } from "../src/ops.ts"
import { withTab } from "../src/tab.ts"
import { fakeHands } from "./hands.ts"
import { relay, until } from "./relay.ts"

setDefaultTimeout(30_000)

const LIST = "https://shop.example/list"
const ITEM = "https://shop.example/item"
const hands = fakeHands()
let link: ReturnType<typeof relay> | null = null
let isOld = false

const take = async (call: Json) => {
  const method = String(call.method)
  if (isOld && method === "back_tab") {
    link?.reply(call, { error: `the extension has no ${method}` })
    return
  }
  try {
    const params = chrome.isJson(call.params) ? call.params : {}
    link?.reply(call, { result: await hands.call(method, params) })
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

/** The user's own tab, in front all along. */
const theirs = hands.openByHand("https://news.example/")
hands.show(theirs)

const decide = async () => await Promise.reject(new Error("no model here"))
const closeTab = async (session: string) =>
  await withTab(session, null, async (tab) => await act(tab, { op: "close_tab" }, decide))

/** A session on a tab its page opened from the list. */
const moved = async (session: string) => {
  await withTab(session, null, async (tab) => {
    await tab.navigate(LIST)
  })
  const from = await hands.on(session)
  if (from === null) {
    throw new Error("The session has no tab")
  }
  const opened = await hands.openFrom(from.id, ITEM)
  expect(await hands.on(session)).toMatchObject({ id: opened })
  expect(hands.tabs.get(theirs)?.active).toBe(true)
  return { from: from.id, opened }
}

test("close_tab closes the tab the page opened and goes back to the one before it", async () => {
  const { from, opened } = await moved("shop")
  await closeTab("shop")
  expect(hands.tabs.has(opened)).toBe(false)
  expect(await hands.on("shop")).toMatchObject({ id: from, url: LIST })
})

test("an extension older than close_tab is a refusal saying what to do, and closes nothing", async () => {
  const { from, opened } = await moved("older")
  isOld = true
  const error: unknown = await closeTab("older").catch((error_: unknown) => error_)
  isOld = false
  expect(error).toBeInstanceOf(Rejected)
  if (error instanceof Rejected) {
    expect(error.reason).toContain("release ends the session")
  }
  expect(hands.tabs.has(from) && hands.tabs.has(opened)).toBe(true)
})

test("a tab the user opens from one in front of a session's moves no session", async () => {
  await withTab("behind", null, async (tab) => {
    await tab.navigate(LIST)
  })
  const before = await hands.on("behind")
  await hands.openFrom(theirs, "https://news.example/story")
  expect(await hands.on("behind")).toBe(before)
})
