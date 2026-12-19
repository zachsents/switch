// Which frame a point is on, in a headless Chrome of its own: a card form's box is another site's
// frame, often under a layer the page draws over it with pointer-events: none (as DoorDash's is).
import { afterAll, expect, test } from "bun:test"

import { isJson } from "../src/chrome.ts"
import { frameAt } from "../src/frame-at.ts"
import type { Send } from "../src/frame-at.ts"
import { devtools } from "./browser.ts"

const html = (body: string) =>
  new Response(`<!doctype html><html><body style="margin:0">${body}</body></html>`, {
    headers: { "content-type": "text/html" },
  })

/** The card's box, served on its own port. */
const card = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: () => html(`<input id="number" autocomplete="cc-number" style="width:280px;height:40px">`),
})

/**
 * The checkout: the card's frame at (40, 40), 300 by 50, with a layer over it the pointer passes
 * through. `localhost` is another site than `127.0.0.1`, so its frame runs in a process of its own;
 * `127.0.0.1` on another port is another origin of the same site, so its frame runs in the page's.
 */
const checkout = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (req) => {
    const host = new URL(req.url).searchParams.get("card") ?? "localhost"
    const pad = Number(new URL(req.url).searchParams.get("pad") ?? "0")
    return html(`
      <div style="height:${pad}px"></div>
      <p id="title" style="margin:0;height:40px">Payment</p>
      <div style="position:relative;width:300px;height:50px;margin-left:40px">
        <iframe id="card" src="http://${host}:${card.port}/" style="border:0;width:300px;height:50px"></iframe>
        <div style="position:absolute;inset:0;pointer-events:none;border:1px solid #ccc"></div>
      </div>`)
  },
})

afterAll(async () => {
  await Promise.all([card.stop(true), checkout.stop(true)])
})

/** The frame id Chrome gives the card's iframe element. */
const cardFrame = async (send: Send) => {
  const doc = await send("DOM.getDocument", { depth: 0 })
  const root = isJson(doc.root) ? doc.root.nodeId : null
  const { nodeId } = await send("DOM.querySelector", { nodeId: root, selector: "#card" })
  const { node } = await send("DOM.describeNode", { nodeId })
  return isJson(node) && typeof node.frameId === "string" ? node.frameId : "(none)"
}

test("a card box from another site under a pass-through layer is its frame, in a process of its own", async () => {
  const page = await devtools(`http://127.0.0.1:${checkout.port}/?card=localhost`)
  try {
    const got = await frameAt(page.send, { x: 150, y: 65 })
    expect(got).toEqual({ frameId: await cardFrame(page.send), own: true })
  } finally {
    await page.close()
  }
}, 30_000)

test("a card box from another origin of the same site under a pass-through layer is its frame, in the page's process", async () => {
  const page = await devtools(`http://127.0.0.1:${checkout.port}/?card=127.0.0.1`)
  try {
    const got = await frameAt(page.send, { x: 150, y: 65 })
    expect(got).toEqual({ frameId: await cardFrame(page.send), own: false })
  } finally {
    await page.close()
  }
}, 30_000)

test("a point on the page's own text is no frame", async () => {
  const page = await devtools(`http://127.0.0.1:${checkout.port}/?card=localhost`)
  try {
    expect(await frameAt(page.send, { x: 20, y: 20 })).toBeNull()
  } finally {
    await page.close()
  }
}, 30_000)

test("on a scrolled page, a point in the viewport's coordinates (as a click's) finds the card's frame", async () => {
  // The card's box is 1000px further down, and the page scrolled 1000px: it's where it was on screen.
  const page = await devtools(`http://127.0.0.1:${checkout.port}/?card=localhost&pad=1000`)
  try {
    await page.send("Runtime.evaluate", {
      expression: "document.body.style.height = '3000px'; scrollTo(0, 1000)",
    })
    const got = await frameAt(page.send, { x: 150, y: 65 })
    expect(got).toEqual({ frameId: await cardFrame(page.send), own: true })
  } finally {
    await page.close()
  }
}, 30_000)
