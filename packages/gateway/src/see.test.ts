import { describe, expect, test } from "bun:test"

import { seeImages } from "./gateway.ts"

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString("base64")
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString("base64")

describe("models/see pictures", () => {
  test("JPEGs and PNGs pass as bytes", () => {
    const out = seeImages([jpeg, png])
    expect(Array.isArray(out) && out.length).toBe(2)
  })
  test("none, too many, or another kind of file is refused with why", () => {
    expect(seeImages([])).toBe("1 to 8 pictures")
    expect(seeImages(Array.from({ length: 9 }, () => jpeg))).toBe("1 to 8 pictures")
    expect(seeImages([jpeg, Buffer.from("GIF89a").toString("base64")])).toBe(
      "Picture 2 isn't a JPEG or PNG under 4 MB",
    )
  })
})
