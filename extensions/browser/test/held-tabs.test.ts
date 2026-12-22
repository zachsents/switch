// A card's live view works for as long as the card is open. Dec 21: both open cards with one were
// dead. One tab's hold had run out under its card (24 h, then Chrome's tidying closed it), the other
// was closed by hand 48 minutes after it was held; the view said "this session has no tab open" and
// browser.held went on naming a session whose tab was gone.
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { CallerError } from "../src/caller-error.ts"
import type { Json } from "../src/chrome.ts"
import { HeldTabs, startOf } from "../src/held-tabs.ts"
import type { Lost, OpenCard } from "../src/held-tabs.ts"
import { concerns, openCards } from "../src/open-cards.ts"
import { newestHeld } from "../src/session.ts"
import { fakeHands } from "./hands.ts"

const HOUR = 3_600_000
const CHECKOUT = "https://shop.example/checkout"
const CLICK = { op: "click", x: 40, y: 60 }

let dir = ""
let chrome = fakeHands()
let held = new HeldTabs(chrome.call, "")
let lost: Lost[] = []

const card = (seq: number, acts = true): OpenCard => ({
  item: "i-1",
  session: "shop",
  seq,
  acts,
})

/** What an agent does to stage a page: opens it in its session. */
const stage = async (url = CHECKOUT) => {
  await chrome.call("cdp", { session: "shop", method: "Page.navigate", params: { url } })
}

const tabNow = async () => {
  const tab = await chrome.on("shop")
  if (tab === null) {
    throw new Error("The session has no tab")
  }
  return tab
}

/** The user closes the session's tab at the Mac's screen. */
const closeByHand = async () => {
  const { id } = await tabNow()
  chrome.closeByHand(id)
}

/** Why a call in the session is refused, or null when it may go on. */
const refusal = async (args: Json, isApproval: boolean) => {
  try {
    await held.check("shop", args, isApproval)
    return null
  } catch (error) {
    return error
  }
}

const start = () => {
  const h = new HeldTabs(chrome.call, path.join(dir, "held.json"))
  h.onLost((l) => {
    lost.push(l)
  })
  return h
}

/** A card as the log's query gives it. */
const row = (seq: number, id: string, more: Record<string, string | null> = {}) => ({
  seq,
  "payload.id": id,
  "payload.portal.app": null,
  "payload.portal.session": null,
  "payload.send.app": null,
  "payload.send.args.session": null,
  ...more,
})
const portal = (session: string) => ({
  "payload.portal.app": "browser",
  "payload.portal.session": session,
})
const send = (session: string | null) => ({
  "payload.send.app": "browser",
  "payload.send.args.session": session,
})

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "held-test-"))
  chrome = fakeHands()
  lost = []
  held = start()
  await stage()
})

afterEach(async () => {
  await held.sync([])
  rmSync(dir, { recursive: true, force: true })
})

test("a hold running out under an open card closes nothing, however long the card waits", async () => {
  await held.hold("shop", Date.now() + 24 * HOUR)
  await held.sync([card(1, false)])
  await chrome.tidyIn(25 * HOUR)
  await chrome.tidyIn(90 * 24 * HOUR)
  const tab = await tabNow()
  expect(tab.url).toBe(CHECKOUT)
  expect(newestHeld()).toBe("shop")
  await held.view("shop")
  expect(await tabNow()).toHaveProperty("id", tab.id)
  expect(lost).toEqual([])
})

test("a card needs no hold of the agent's, and lets the tab go once it's answered or closed", async () => {
  await held.sync([card(1)])
  await chrome.tidyIn(100 * HOUR)
  expect(await chrome.on("shop")).not.toBeNull()
  await held.sync([])
  expect(newestHeld()).toBeNull()
  // The work its answer wakes finds the tab there; then it goes as any idle one does.
  await chrome.tidyIn(HOUR / 3)
  expect(await chrome.on("shop")).not.toBeNull()
  await chrome.tidyIn(HOUR)
  expect(await chrome.on("shop")).toBeNull()
  await held.look()
  expect(lost).toEqual([])
})

test("an agent's own hold still ends at its time", async () => {
  await held.hold("shop", Date.now() + 2 * HOUR)
  await chrome.tidyIn(HOUR)
  expect(await chrome.on("shop")).not.toBeNull()
  await chrome.tidyIn(3 * HOUR)
  expect(await chrome.on("shop")).toBeNull()
})

test("a tab closed by hand is said once, with the cards that need it, and isn't held", async () => {
  await held.sync([card(1)])
  expect(newestHeld()).toBe("shop")
  await closeByHand()
  await held.look()
  await held.look()
  expect(lost).toEqual([{ session: "shop", items: ["i-1"], url: CHECKOUT, title: CHECKOUT }])
  expect(newestHeld()).toBeNull()
})

test("opening the view of a tab closed by hand brings its page back, held again", async () => {
  await held.sync([card(1, false)])
  const { id } = await tabNow()
  chrome.closeByHand(id)
  // Before anything here has looked: the view finds it gone itself.
  await held.view("shop")
  const tab = await tabNow()
  expect(tab.id).not.toBe(id)
  expect(tab.url).toBe(CHECKOUT)
  expect(tab.active).toBe(true)
  expect(lost).toHaveLength(1)
  expect(newestHeld()).toBe("shop")
  await chrome.tidyIn(100 * HOUR)
  expect(await tabNow()).toHaveProperty("id", tab.id)
  await held.view("shop")
  expect(await tabNow()).toHaveProperty("id", tab.id)
})

test("two views opened at once bring back one tab", async () => {
  await held.sync([card(1, false)])
  await closeByHand()
  await Promise.all([held.view("shop"), held.view("shop")])
  expect(chrome.tabs.size).toBe(1)
})

test("the page comes back where it last was, after a restart too", async () => {
  await held.sync([card(1, false)])
  await stage("https://shop.example/pay")
  await held.look()
  await closeByHand()
  held = start()
  await held.view("shop")
  expect(await tabNow()).toHaveProperty("url", "https://shop.example/pay")
})

test("an Approve clicks nothing once its tab closed: not in its place, nor on the page a view opened again", async () => {
  await held.sync([card(1)])
  expect(await held.check("shop", CLICK, true)).toBeNull()
  await closeByHand()
  expect(await refusal(CLICK, true)).toBeInstanceOf(CallerError)
  expect(await chrome.on("shop")).toBeNull()
  await held.view("shop")
  expect(await refusal(CLICK, true)).toBeInstanceOf(CallerError)
  // As the approval lands the card has left the queue: it's still refused.
  await held.sync([])
  expect(await refusal(CLICK, true)).toBeInstanceOf(CallerError)
})

test("an Approve acts again only once the agent redid the page and revised the card", async () => {
  await held.sync([card(1)])
  await closeByHand()
  await held.view("shop")
  // Revised without redoing the page: still the one the view opened.
  await held.sync([card(2)])
  expect(await refusal(CLICK, true)).toBeInstanceOf(CallerError)
  // Being redone, the card as it was: half a form.
  await held.check("shop", { op: "navigate", url: CHECKOUT }, false)
  await stage()
  expect(await refusal(CLICK, true)).toBeInstanceOf(CallerError)
  await held.sync([card(3)])
  expect(await held.check("shop", CLICK, true)).toBeNull()
})

test("an agent's own call never opens the page again: it's told, until it starts over", async () => {
  await held.sync([card(1)])
  await closeByHand()
  const before = chrome.sent.length
  expect(String(await refusal({ op: "look" }, false))).toMatch(/was closed.*Navigate there/u)
  expect(await chrome.on("shop")).toBeNull()
  expect(chrome.sent).toHaveLength(before)
  expect(await held.check("shop", { op: "navigate", url: CHECKOUT }, false)).toBeNull()
  await stage()
  expect(await held.check("shop", { op: "look" }, false)).toBeNull()
  // Its new tab is held as the last one was.
  await held.look()
  await chrome.tidyIn(100 * HOUR)
  expect(await chrome.on("shop")).not.toBeNull()
})

test("on a page a view opened again, an agent hears what was in it is gone", async () => {
  await held.sync([card(1)])
  await closeByHand()
  await held.view("shop")
  expect(await held.check("shop", { op: "look" }, false)).toContain("filled in is gone")
})

test("a send that opens its own page needs no tab kept for it", async () => {
  await held.sync([card(1)])
  await closeByHand()
  const steps = [{ op: "navigate", url: CHECKOUT }, CLICK]
  expect(await held.check("shop", { op: "steps", steps }, true)).toBeNull()
})

test("a session released under an open card keeps its view, and its Approve comes back", async () => {
  await held.sync([card(1)])
  const { items } = await held.release(
    "shop",
    async () => await chrome.call("release", { session: "shop", keepOpen: false }),
  )
  expect(items).toEqual(["i-1"])
  await held.look()
  expect(lost).toEqual([])
  expect(newestHeld()).toBeNull()
  expect(await refusal(CLICK, true)).toBeInstanceOf(CallerError)
  await held.view("shop")
  expect(await tabNow()).toHaveProperty("url", CHECKOUT)
})

test("a session nothing is held in is left alone", async () => {
  expect(await held.check("shop", CLICK, true)).toBeNull()
  await closeByHand()
  await held.look()
  expect(await held.check("shop", { op: "look" }, false)).toBeNull()
  expect(lost).toEqual([])
})

test("what a call starts from", () => {
  expect(startOf({ op: "navigate", url: "x" })).toBe("afresh")
  expect(startOf({ op: "click" })).toBe("page")
  expect(startOf({ op: "tabs" })).toBe("aside")
  expect(startOf({ steps: [{ op: "tabs" }, { op: "click" }] })).toBe("page")
  expect(startOf({ op: "click", steps: [{ x: 1, y: 2 }] })).toBe("page")
  expect(startOf({ goal: "buy it", url: "x" })).toBe("afresh")
  expect(startOf({ goal: "buy it" })).toBe("page")
})

test("the open cards are read from the log: whose view or Approve is on this browser", async () => {
  const put = [
    row(10, "i-view", portal("a")),
    row(20, "i-both", { ...portal("b"), ...send("c") }),
    row(30, "i-send", send(null)),
    row(40, "i-gone", portal("d")),
  ]
  const read = async (query: Readonly<Record<string, unknown>>) => {
    const said = JSON.stringify(query)
    if (said.includes("item.closed")) {
      return await Promise.resolve([row(41, "i-gone"), row(5, "i-view")])
    }
    // The last one the agent put up as ready, before the user's or the core's touch of it.
    return await Promise.resolve(
      said.includes("payload.revising") ? put.map((r) => ({ ...r, seq: r.seq - 1 })) : put,
    )
  }
  expect(await openCards(read, "browser")).toEqual([
    { item: "i-view", session: "a", seq: 9, acts: false },
    { item: "i-both", session: "b", seq: 19, acts: false },
    { item: "i-both", session: "c", seq: 19, acts: true },
    { item: "i-send", session: "browser", seq: 29, acts: true },
  ])
  expect(concerns("browser", { id: "i", portal: { app: "browser", session: "a" } })).toBe(true)
  expect(concerns("browser", { id: "i", send: { app: "scripts" } })).toBe(false)
})
