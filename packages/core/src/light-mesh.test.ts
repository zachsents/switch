// A USDZ in a chat, as a viewer gets it: `switch light` makes its light copy a GLB of its meshes in
// their colours, in metres and Y up. The desktop's model3d.rs reads fixtures/supports.light.glb as
// it would this copy, under the USDZ's name, so the two ends stay one.
import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"

import { light } from "./light-mesh.ts"
import { isUsdz } from "./light-size.ts"

const fixture = (name: string) => readFileSync(new URL(`fixtures/${name}`, import.meta.url))

/** A GLB's JSON chunk. */
const gltfOf = (glb: Uint8Array): unknown => {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength)
  expect(view.getUint32(0, true)).toBe(0x46_54_6c_67)
  expect(view.getUint32(8, true)).toBe(glb.byteLength)
  const length = view.getUint32(12, true)
  const gltf: unknown = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + length)))
  return gltf
}

const near = (v: number): unknown => expect.closeTo(v, 3)

test("a USDZ is told from a 3MF and an STL by its head", () => {
  expect(isUsdz(fixture("supports.usdz"))).toBe(true)
  const threeMf = new Uint8Array(64)
  threeMf.set([0x50, 0x4b, 0x03, 0x04])
  const name = new TextEncoder().encode("[Content_Types].xml")
  threeMf[26] = name.length
  threeMf.set(name, 30)
  expect(isUsdz(threeMf)).toBe(false)
  expect(isUsdz(new Uint8Array(84))).toBe(false)
})

test("a USDZ's light copy is a GLB of its meshes in their colours, in metres and Y up", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "light-usdz-"))
  try {
    const copy = path.join(dir, "copy.gz")
    await light([fileURLToPath(new URL("fixtures/supports.usdz", import.meta.url)), copy])
    const glb = gunzipSync(readFileSync(copy))
    const gltf = gltfOf(glb)
    expect(gltf).toHaveProperty("meshes.length", 2)
    // The part grey and its supports orange; the part's six quads as twelve triangles, a box 20 mm
    // wide standing 5 to 25 mm up (Z up in the file, Y up here, in metres).
    expect(gltf).toMatchObject({
      meshes: [
        { primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] },
        { primitives: [{ material: 1 }] },
      ],
      materials: [
        { pbrMetallicRoughness: { baseColorFactor: [near(0.7), near(0.71), near(0.73), 1] } },
        { pbrMetallicRoughness: { baseColorFactor: [near(1), near(0.45), near(0), 1] } },
      ],
      accessors: [
        {
          min: [near(-0.01), near(0.005), near(-0.01)],
          max: [near(0.01), near(0.025), near(0.01)],
        },
        { count: 36 },
        { count: 4 },
        { count: 12 },
      ],
    })
    // What the desktop's test reads.
    expect(new Uint8Array(glb)).toEqual(new Uint8Array(fixture("supports.light.glb")))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
