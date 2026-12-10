// How light a model a viewer is sent: light-mesh.ts simplifies one past it, and blobs.ts sends a
// binary STL within it as it is, with no child to read it, and a gzipped one within LIGHT_GZ as it
// came.

/** Triangles a viewer gets, at most. */
export const LIGHT = 120_000

/** A binary STL uploaded gzipped is sent to viewers as it came when its gzip is at most this (about
 * 400k triangles): its own light copy, made by whoever stored it (a part rebuilt as its slider
 * moves), so it's never read again nor simplified. */
export const LIGHT_GZ = 4 * 1024 ** 2

/** A binary STL's triangles by its size alone (84 bytes of header, 50 a triangle); null when its
 * size isn't one's. */
export const stlTriangles = (size: number, head: Uint8Array) => {
  if (size < 84 || head.length < 84) {
    return null
  }
  const n = new DataView(head.buffer, head.byteOffset, 84).getUint32(80, true)
  return size === 84 + n * 50 ? n : null
}

/** Whether a file is a USDZ, by its head: a zip whose first file is a USD layer, as USDZ requires. */
export const isUsdz = (head: Uint8Array) => {
  if (
    head.length < 30 ||
    head[0] !== 0x50 ||
    head[1] !== 0x4b ||
    head[2] !== 0x03 ||
    head[3] !== 0x04
  ) {
    return false
  }
  const length = new DataView(head.buffer, head.byteOffset, head.byteLength).getUint16(26, true)
  const name = new TextDecoder().decode(head.subarray(30, 30 + length)).toLowerCase()
  return /\.usd[ac]?$/u.test(name)
}
