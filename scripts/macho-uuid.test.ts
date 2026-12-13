// The host bundle's binary has a UUID of its own. Bun's --compile output keeps the Bun runtime's, so
// until Dec 12 the host's binary had stock bun's, and macOS's Local Network privacy named the host's
// children "bun" and refused their connections to a camera on the LAN.
import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { ownUuid, readUuid } from "./macho-uuid.ts"

const root = mkdtempSync(path.join(tmpdir(), "macho-uuid-test-"))
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

// The running bun is a Mach-O only on a Mac.
const mac = process.platform === "darwin"

test.skipIf(!mac)("ship.sh's bundle gives the host's binary a UUID other than bun's", () => {
  const scripts = path.join(root, "scripts")
  mkdirSync(scripts)
  for (const f of ["ship.sh", "os.sh", "macho-uuid.ts"]) {
    copyFileSync(path.join(import.meta.dir, f), path.join(scripts, f))
  }
  // Signing stood in for: what's tested is the binary it would sign.
  writeFileSync(path.join(scripts, "sign.sh"), "exit 0\n")
  const rel = path.join(root, "rel")
  mkdirSync(path.join(rel, "provider-runtime"), { recursive: true })
  // What bun build --compile writes on a Mac: the runtime's Mach-O, its UUID kept, the bundle after.
  copyFileSync(process.execPath, path.join(rel, "switch"))
  const run = spawnSync("sh", [path.join(scripts, "ship.sh"), "bundle", rel], {
    encoding: "utf-8",
    env: {
      ...process.env,
      SWITCH_SHIP_DIR: path.join(root, "switch"),
      SWITCH_HOST_ID: "test.host",
      SWITCH_BUILDERS: "",
    },
  })
  expect(run.stderr).toBe("")
  expect(run.status).toBe(0)
  const bun = readUuid(readFileSync(process.execPath))
  const host = readUuid(readFileSync(path.join(rel, "Switch Host.app/Contents/MacOS/switch")))
  expect(host).not.toBe(bun)
})

test.skipIf(!mac)("a UUID of its own: by name, every build the same, the rest as it was", () => {
  const bun = readFileSync(process.execPath)
  const one = ownUuid(Buffer.from(bun), "a.host")
  // Another build (its last byte unlike this one's): macOS's cache keeps knowing it after a deploy.
  const other = Buffer.from(bun)
  other.writeUInt8((other.readUInt8(other.length - 1) + 1) % 256, other.length - 1)
  expect(readUuid(ownUuid(other, "a.host"))).toBe(readUuid(one))
  expect(readUuid(one)).not.toBe(readUuid(ownUuid(Buffer.from(bun), "b.host")))
  expect(readUuid(one)).toMatch(
    /^[0-9A-F]{8}-[0-9A-F]{4}-5[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/u,
  )
  let changed = 0
  for (let i = 0; i < bun.length; i += 1) {
    if (bun[i] !== one[i]) {
      changed += 1
    }
  }
  expect(changed).toBeGreaterThan(0)
  expect(changed).toBeLessThanOrEqual(16)
})

test("not a Mach-O is refused", () => {
  expect(() => ownUuid(Buffer.from("#!/bin/sh\n".padEnd(64)), "a.host")).toThrow(
    "Not a thin 64-bit Mach-O",
  )
})
