// A Mach-O's LC_UUID made its own: derived from <name> alone, written in place.
// Bun's --compile output keeps the Bun runtime's UUID, so the host's binary shares stock bun's.
// macOS's Local Network privacy names a process's app by that UUID when it can't read its signature
// (a child's connection, judged by its responsible process): it found "bun", not the host's bundle
// id, and refused every LAN connection of the host's children (ffmpeg's to a camera). Run on the
// binary before it's signed (scripts/ship.sh's bundle). The same every release: macOS's UUID cache
// (rebuilt from its Local Network rules' paths only now and then) keeps knowing it after a deploy.
//   bun scripts/macho-uuid.ts <file> <name>
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"

const MH_MAGIC_64 = 0xfe_ed_fa_cf
const LC_UUID = 0x1b

// Where the LC_UUID's 16 bytes are in a thin 64-bit little-endian Mach-O.
export const uuidOffset = (file: Buffer): number => {
  if (file.length < 32 || file.readUInt32LE(0) !== MH_MAGIC_64) {
    throw new Error("Not a thin 64-bit Mach-O")
  }
  const count = file.readUInt32LE(16)
  let at = 32
  for (let i = 0; i < count; i += 1) {
    const command = file.readUInt32LE(at)
    if (command === LC_UUID) {
      return at + 8
    }
    at += file.readUInt32LE(at + 4)
  }
  throw new Error("No LC_UUID")
}

export const readUuid = (file: Buffer): string => {
  const at = uuidOffset(file)
  const hex = file
    .subarray(at, at + 16)
    .toString("hex")
    .toUpperCase()
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

// A name-based UUID (version 5's layout, SHA-256's bytes) of <name>: one identity, one UUID.
export const ownUuid = (file: Buffer, name: string): Buffer => {
  const at = uuidOffset(file)
  const id = createHash("sha256").update(`macho-uuid:${name}`).digest().subarray(0, 16)
  id.writeUInt8(0x50 + (id.readUInt8(6) % 0x10), 6)
  id.writeUInt8(0x80 + (id.readUInt8(8) % 0x40), 8)
  id.copy(file, at)
  return file
}

if (import.meta.main) {
  const [path, name] = process.argv.slice(2)
  if (path === undefined || name === undefined) {
    console.error("usage: bun scripts/macho-uuid.ts <file> <name>")
    process.exit(2)
  }
  const file = ownUuid(readFileSync(path), name)
  writeFileSync(path, file)
  console.log(readUuid(file))
}
