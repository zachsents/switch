// What the page script finds on a local fixture: elements outside the viewport, or across its edge,
// count as much as ones in it, and acting on one scrolls it into view first.
import { expect, test } from "bun:test"

import { isJson } from "../src/chrome.ts"
import { probe } from "./browser.ts"

/** The numbered element whose line has these words, as `collect` lists it. */
const FIND = `
  const find = (words) =>
    __switch.collect({ limit: 2000, outline: false }).elements.find((e) => e.label.includes(words)) ?? null
`

test("an element across the bottom of the viewport is found", async () => {
  const got = await probe(
    "checkout.html",
    `${FIND}
    const r = document.querySelector("#place").getBoundingClientRect()
    return { scrollY, across: r.top < innerHeight && r.bottom > innerHeight, found: find("Place Order") }`,
  )
  expect(got).toMatchObject({ scrollY: 0, across: true, found: { label: "Place Order $9.99" } })
})

test("an element below the viewport is found, and one covered in view is not", async () => {
  const got = await probe(
    "checkout.html",
    `${FIND}
    const below = find("Contact Us")
    return { below: below && below.offscreen.startsWith("below"), covered: find("Hidden behind") }`,
  )
  expect(got).toEqual({ below: true, covered: null })
})

test("acting on an element scrolls it into view first", async () => {
  const got = await probe(
    "checkout.html",
    `${FIND}
    return ["Place Order", "Contact Us"].map((words) => {
      const at = __switch.point(find(words).n)
      return {
        scrolled: at.scrolled,
        inView: at.y > 0 && at.y < innerHeight,
        hits: document.elementFromPoint(at.x, at.y)?.closest("button")?.innerText,
      }
    })`,
  )
  expect(got).toMatchObject([
    { scrolled: true, inView: true, hits: "Place Order $9.99" },
    { scrolled: true, inView: true, hits: "Contact Us" },
  ])
})

test("set says why it can't fill a textbox, as a refusal the caller can act on", async () => {
  const got = await probe(
    "textboxes.html",
    `${FIND}
    return ["hi", "Bare widget", "Locked", "Off"].map((words) => __switch.set(find(words).n, undefined, "x"))`,
  )
  expect(got).toMatchObject([
    { type: true },
    {
      refused: expect.stringContaining("isn't something set fills: click it, or type into a field"),
    },
    { refused: expect.stringContaining("read-only") },
    { refused: expect.stringContaining("disabled") },
  ])
})

test("a code page's trust-this-device box is ticked once, and no other box", async () => {
  const got = await probe(
    "verify-code.html",
    `const kinds = __switch.signin().map((f) => f.kind)
    const first = __switch.trustDevice()
    const again = __switch.trustDevice()
    return { kinds, first, again, trust: document.querySelector("#trust").checked, news: document.querySelector("#news").checked }`,
  )
  expect(got).toMatchObject({
    kinds: ["code"],
    again: null,
    trust: true,
    news: false,
  })
  expect(isJson(got) ? String(got.first) : "").toContain("Trust this device for 60 days")
})

test("a code box nothing names is found by the heading over it, and a digits box elsewhere isn't", async () => {
  // documentportal.info's code page (Dec 19): one unnamed "000000" box under "Enter verification
  // code", so the sign-in saw no code field and browser_challenge refused.
  const got = await probe("unnamed-code.html", `return __switch.signin().map((f) => f.kind)`)
  expect(got).toEqual(["code"])
})
