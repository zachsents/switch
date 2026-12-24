// What a folder's files hold that no clone of them does. On APFS a cloned file shares its blocks with
// the one it was made from, and du counts them in both: a cache that installs clone out of reads as
// gigabytes, most of which deleting it wouldn't free. macOS says how much of a file is its own
// (getattrlist's private size, <sys/attr.h>).
import { dlopen, FFIType, ptr } from "bun:ffi"
import { lstatSync, readdirSync } from "node:fs"
import path from "node:path"

const ATTR_BIT_MAP_COUNT = 5
const ATTR_CMNEXT_PRIVATESIZE = 0x8
/** FSOPT_NOFOLLOW and FSOPT_ATTR_CMN_EXTENDED. */
const OPTIONS = 0x21
const BLOCK = 512

/** Reads a file's private bytes, null when the volume doesn't say; null itself off macOS. */
const reader = () => {
  if (process.platform !== "darwin") {
    return null
  }
  const lib = dlopen("/usr/lib/libSystem.B.dylib", {
    getattrlist: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.u64],
      returns: FFIType.i32,
    },
  })
  const wanted = new Uint32Array([ATTR_BIT_MAP_COUNT, 0, 0, 0, 0, ATTR_CMNEXT_PRIVATESIZE])
  const answer = new DataView(new ArrayBuffer(16))
  return (file: string) => {
    const name = Buffer.from(`${file}\0`)
    const failed = lib.symbols.getattrlist(ptr(name), ptr(wanted), ptr(answer), 16, OPTIONS)
    // Its length (four bytes), then the size.
    return failed === 0 ? Number(answer.getBigInt64(4, true)) : null
  }
}

let read: ReturnType<typeof reader> | undefined

export interface Package {
  readonly path: string
  /** What its files take, as du counts them. */
  readonly held: number
  /** What of that nothing else shares: what deleting it frees. */
  readonly bytes: number
  /** When it last changed (ms). */
  readonly changed: number
}

const measured = (folder: string, own: (file: string) => number | null) => {
  let held = 0
  let bytes = 0
  const walk = (at: string) => {
    for (const e of readdirSync(at, { withFileTypes: true })) {
      const p = path.join(at, e.name)
      if (e.isDirectory()) {
        walk(p)
      } else if (e.isFile()) {
        const took = lstatSync(p).blocks * BLOCK
        held += took
        bytes += own(p) ?? took
      }
    }
  }
  walk(folder)
  return { path: folder, held, bytes, changed: lstatSync(folder).ctimeMs }
}

/**
 * Each package folder in a cache laid out as Bun's is (`name@version`, `@scope/name@version`), and
 * what of it nothing shares; null where that can't be read.
 */
export const unshared = async (cache: string): Promise<readonly Package[] | null> => {
  read ??= reader()
  const own = read
  if (own === null) {
    return null
  }
  const folders = (at: string) =>
    readdirSync(at, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(at, e.name))
  const out: Package[] = []
  for (const top of folders(cache)) {
    for (const folder of path.basename(top).startsWith("@") ? folders(top) : [top]) {
      try {
        out.push(measured(folder, own))
      } catch {
        // An install replaced it meanwhile.
      }
      // A walk of tens of thousands of files: everything else here gets its turn between packages.
      await Bun.sleep(0)
    }
  }
  return out
}
