// A model light enough to send to a chat's viewer: an STL of more triangles than a viewer needs is
// simplified to about LIGHT triangles (meshoptimizer), as a binary STL. A scan or a CFD part can be
// millions of triangles, 100 MB that takes minutes over a phone's or a laptop's link; its light copy
// is a few MB and looks the same in a chat. A USDZ, which no viewer but Apple's reads, becomes a
// GLB of its meshes in their colours, each simplified to its share of LIGHT. Anything else is
// itself. It's made by `switch light`, a child of the core (blobs.ts): a second or more of work
// the core's thread can't give.
import { MeshoptSimplifier } from "meshoptimizer"
import { BufferAttribute, BufferGeometry, Color, Mesh, Vector3 } from "three"
import type { Material, Object3D } from "three"
import { STLExporter } from "three/examples/jsm/exporters/STLExporter.js"
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js"
import { USDLoader } from "three/examples/jsm/loaders/USDLoader.js"

import { isUsdz, LIGHT } from "./light-size.ts"

/** An STL's corners, nine numbers a triangle; null when it isn't one. */
const cornersOf = (data: ArrayBuffer): Float32Array | null => {
  try {
    const corners = new STLLoader().parse(data).getAttribute("position").array
    return corners instanceof Float32Array && corners.length >= 9 ? corners : null
  } catch {
    // Not an STL: a GLB, a 3MF or an OBJ reads as a binary one of more triangles than it holds.
    return null
  }
}

/** A triangle soup welded and simplified to at most `most` triangles: its corners and indices. */
const simplified = async (corners: Float32Array, most: number) => {
  await MeshoptSimplifier.ready
  // An STL is a soup, each triangle with corners of its own: welded first, so the simplifier sees
  // one surface rather than loose triangles it can't merge. Measured on a 1.8M-triangle scan,
  // welded `simplify` keeps rims and holes crisp that `simplifySloppy` leaves jagged, in 0.8 s.
  const indices = MeshoptSimplifier.generatePositionRemap(corners, 3)
  const [remap, count] = MeshoptSimplifier.compactMesh(indices)
  const welded = new Float32Array(count * 3)
  for (const [from, to] of remap.entries()) {
    if (to !== 0xff_ff_ff_ff) {
      welded.set(corners.subarray(from * 3, from * 3 + 3), to * 3)
    }
  }
  if (corners.length / 9 <= most) {
    return { welded, kept: indices }
  }
  const [kept] = MeshoptSimplifier.simplify(indices, welded, 3, most * 3, 1)
  return { welded, kept }
}

/** A model's light copy as a binary STL; null when it's light already or isn't an STL. */
export const lightStl = async (data: ArrayBuffer, most = LIGHT) => {
  const corners = cornersOf(data)
  if (corners === null || corners.length / 9 <= most) {
    return null
  }
  const { welded, kept } = await simplified(corners, most)
  const geometry = new BufferGeometry()
  geometry.setAttribute("position", new BufferAttribute(welded, 3))
  geometry.setIndex(new BufferAttribute(kept, 1))
  return new Uint8Array(new STLExporter().parse(new Mesh(geometry), { binary: true }).buffer)
}

/** The least of LIGHT a mesh is given however small its share, so a part's supports keep their shape. */
const FLOOR = 15_000

interface Piece {
  corners: Float32Array
  color: [number, number, number, number]
  roughness: number
  metalness: number
}

/** A material's colour (linear, as glTF takes it) and finish. */
const finishOf = (material: Material | undefined) => {
  const m = (material ?? {}) as {
    color?: Color
    opacity?: number
    roughness?: number
    metalness?: number
  }
  const c = m.color ?? new Color(0.8, 0.8, 0.8)
  return {
    color: [c.r, c.g, c.b, m.opacity ?? 1] as [number, number, number, number],
    roughness: m.roughness ?? 0.6,
    metalness: m.metalness ?? 0,
  }
}

const isMesh = (o: Object3D): o is Mesh => o instanceof Mesh

/** A USDZ's meshes as triangle soups in metres, Y up (the loader applies the stage's units and axis). */
const piecesOf = (data: ArrayBuffer) => {
  const root = new USDLoader().parse(data) as Object3D
  root.updateMatrixWorld(true)
  const pieces: Piece[] = []
  const at = new Vector3()
  root.traverse((mesh) => {
    if (!isMesh(mesh)) {
      return
    }
    const geometry = mesh.geometry.index === null ? mesh.geometry : mesh.geometry.toNonIndexed()
    const position = geometry.getAttribute("position")
    const corners = new Float32Array(position.count * 3)
    for (let i = 0; i < position.count; i += 1) {
      at.fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld)
      corners.set([at.x, at.y, at.z], i * 3)
    }
    // A mirrored transform turns its triangles inside out: wound back.
    if (mesh.matrixWorld.determinant() < 0) {
      for (let i = 0; i + 8 < corners.length; i += 9) {
        const b = corners.slice(i + 3, i + 6)
        corners.copyWithin(i + 3, i + 6, i + 9)
        corners.set(b, i + 6)
      }
    }
    const material = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material
    if (corners.length >= 9) {
      pieces.push({ corners, ...finishOf(material) })
    }
  })
  return pieces
}

const pad4 = (n: number) => Math.ceil(n / 4) * 4

/** Meshes as one GLB: each its corners, indices and a material of its colour, no normals (flat). */
const glb = (meshes: { welded: Float32Array; kept: Uint32Array; piece: Piece }[]) => {
  const chunks: Uint8Array[] = []
  let offset = 0
  const views: object[] = []
  const accessors: object[] = []
  const add = (bytes: Uint8Array, target: number) => {
    views.push({ buffer: 0, byteOffset: offset, byteLength: bytes.byteLength, target })
    chunks.push(bytes)
    const padded = pad4(bytes.byteLength)
    if (padded > bytes.byteLength) {
      chunks.push(new Uint8Array(padded - bytes.byteLength))
    }
    offset += padded
    return views.length - 1
  }
  const gltfMeshes = meshes.map(({ welded, kept }, i) => {
    const min = [Infinity, Infinity, Infinity]
    const max = [-Infinity, -Infinity, -Infinity]
    for (const [k, v] of welded.entries()) {
      min[k % 3] = Math.min(min[k % 3] ?? v, v)
      max[k % 3] = Math.max(max[k % 3] ?? v, v)
    }
    const positions = add(
      new Uint8Array(welded.buffer, welded.byteOffset, welded.byteLength),
      34_962,
    )
    accessors.push({
      bufferView: positions,
      componentType: 5126,
      count: welded.length / 3,
      type: "VEC3",
      min,
      max,
    })
    const indices = add(new Uint8Array(kept.buffer, kept.byteOffset, kept.byteLength), 34_963)
    accessors.push({ bufferView: indices, componentType: 5125, count: kept.length, type: "SCALAR" })
    return {
      primitives: [
        {
          attributes: { POSITION: accessors.length - 2 },
          indices: accessors.length - 1,
          material: i,
        },
      ],
    }
  })
  const json = {
    asset: { version: "2.0", generator: "switch light" },
    scene: 0,
    scenes: [{ nodes: meshes.map((_, i) => i) }],
    nodes: meshes.map((_, i) => ({ mesh: i })),
    meshes: gltfMeshes,
    materials: meshes.map(({ piece }) => ({
      // Both sides: a support's thin walls are seen from inside as well.
      doubleSided: true,
      pbrMetallicRoughness: {
        baseColorFactor: piece.color,
        metallicFactor: piece.metalness,
        roughnessFactor: piece.roughness,
      },
    })),
    accessors,
    bufferViews: views,
    buffers: [{ byteLength: offset }],
  }
  const text = new TextEncoder().encode(JSON.stringify(json))
  const jsonLength = pad4(text.byteLength)
  const out = new Uint8Array(12 + 8 + jsonLength + 8 + offset)
  const view = new DataView(out.buffer)
  view.setUint32(0, 0x46_54_6c_67, true)
  view.setUint32(4, 2, true)
  view.setUint32(8, out.byteLength, true)
  view.setUint32(12, jsonLength, true)
  view.setUint32(16, 0x4e_4f_53_4a, true)
  out.fill(0x20, 20, 20 + jsonLength)
  out.set(text, 20)
  view.setUint32(20 + jsonLength, offset, true)
  view.setUint32(24 + jsonLength, 0x00_4e_49_42, true)
  let at = 28 + jsonLength
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.byteLength
  }
  return out
}

/** A USDZ's light copy as a GLB: its meshes in their colours, together about `most` triangles at
 * most (each its share, and at least FLOOR of it); null when it holds no mesh. */
export const lightUsdz = async (data: ArrayBuffer, most = LIGHT) => {
  const pieces = piecesOf(data)
  const total = pieces.reduce((n, p) => n + p.corners.length / 9, 0)
  if (total === 0) {
    return null
  }
  const meshes = await Promise.all(
    pieces.map(async (piece) => {
      const n = piece.corners.length / 9
      const share = total <= most ? n : Math.max(Math.min(n, FLOOR), Math.floor((most * n) / total))
      const { welded, kept } = await simplified(piece.corners, share)
      // Only the corners its triangles still use.
      const [remap, count] = MeshoptSimplifier.compactMesh(kept)
      const used = new Float32Array(count * 3)
      for (const [from, to] of remap.entries()) {
        if (to !== 0xff_ff_ff_ff) {
          used.set(welded.subarray(from * 3, from * 3 + 3), to * 3)
        }
      }
      return { welded: used, kept, piece }
    }),
  )
  return glb(meshes)
}

/** `switch light <model> <copy>`: the model's light copy, gzipped, at <copy>; none, nothing. */
export const light = async ([model = "", copy = ""]: readonly string[]) => {
  const data = await Bun.file(model).arrayBuffer()
  const made = isUsdz(new Uint8Array(data, 0, Math.min(data.byteLength, 1024)))
    ? await lightUsdz(data)
    : await lightStl(data)
  if (made !== null) {
    await Bun.write(copy, Bun.gzipSync(made))
  }
}
