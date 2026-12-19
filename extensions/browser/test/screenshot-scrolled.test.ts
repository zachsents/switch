// A screenshot of a scrolled page is of what the viewport shows, in the viewport's coordinates as
// clicks take them; a region reaches anywhere on the page, above or below the viewport.
import { inflateSync } from "node:zlib"
import { afterAll, expect, test } from "bun:test"

import { clipFor } from "../src/shot.ts"
import { devtools } from "./browser.ts"

/** Bands 500px tall down the page: red, green, blue, yellow. */
const bands = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: () =>
    new Response(
      `<!doctype html><html><body style="margin:0">${["255,0,0", "0,255,0", "0,0,255", "255,255,0"]
        .map((c) => `<div style="height:500px;background:rgb(${c})"></div>`)
        .join("")}</body></html>`,
      { headers: { "content-type": "text/html" } },
    ),
})

afterAll(async () => {
  await bands.stop(true)
})

/** The color of a PNG's first pixel: its first row's, which no filter changes. */
const firstPixel = (b64: string) => {
  const buf = Buffer.from(b64, "base64")
  const idat: Buffer[] = []
  for (let off = 8; off < buf.length;) {
    const len = buf.readUInt32BE(off)
    if (buf.toString("ascii", off + 4, off + 8) === "IDAT") {
      idat.push(buf.subarray(off + 8, off + 8 + len))
    }
    off += 12 + len
  }
  const raw = inflateSync(Buffer.concat(idat))
  return [raw[1], raw[2], raw[3]].join(",")
}

test("on a page scrolled 700px, the viewport's shot and regions anywhere show what's there", async () => {
  const page = await devtools(`http://127.0.0.1:${bands.port}/`)
  try {
    await page.send("Runtime.evaluate", { expression: "scrollTo(0, 700)" })
    const shoot = async (region: [number, number, number, number] | null) => {
      const at = clipFor(await page.send("Page.getLayoutMetrics", {}), region, 1, 1)
      const shot = await page.send("Page.captureScreenshot", {
        format: "png",
        clip: at.clip,
        captureBeyondViewport: at.beyond,
      })
      return { color: firstPixel(String(shot.data)), at }
    }
    // The viewport's top is the page's 700: green, not the page's top.
    const whole = await shoot(null)
    expect(whole.color).toBe("0,255,0")
    expect(whole.at.beyond).toBe(false)
    expect(whole.at.region).toEqual([0, 0, whole.at.viewport.width, whole.at.viewport.height])
    // Viewport y 400 is page y 1100: blue.
    const lower = await shoot([0, 400, 10, 410])
    expect(lower.color).toBe("0,0,255")
    // Below the viewport (page y 1600, yellow) and above it (page y 100, red).
    const below = await shoot([0, 900, 10, 910])
    expect(below.color).toBe("255,255,0")
    expect(below.at.beyond).toBe(true)
    const above = await shoot([0, -600, 10, -590])
    expect(above.color).toBe("255,0,0")
    // Past the page's end it's refused, saying where the page is.
    expect(() =>
      clipFor(
        {
          cssVisualViewport: { clientWidth: 100, clientHeight: 100, pageY: 700 },
          cssContentSize: { width: 100, height: 2000 },
        },
        [0, 1400, 10, 1500],
        1,
        1,
      ),
    ).toThrow("y -700–1300")
  } finally {
    await page.close()
  }
}, 30_000)
