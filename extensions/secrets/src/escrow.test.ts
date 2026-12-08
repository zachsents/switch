// The vault key escrowed to a recovery password: a store whose key file is gone (a backup without
// it, a machine lost) opens again with the password, and every key version after a rotation is
// escrowed without it. Dec 7: the vault's key was only in one Mac's Keychain.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import type { Gate } from "./approvals.ts"
import { openEscrow, readEscrow, setEscrow } from "./escrow.ts"
import { keychainRead, keychainWrite } from "./keychain.ts"
import { ItemId } from "./model.ts"
import type { Item } from "./model.ts"
import { run } from "./ops.ts"
import { KEY_SERVICE, openVault, rotate, seedGrants, writeItem } from "./store.ts"

const PASSWORD = ["recovery", "for", "the", "test", "vault"].join(" ")
const SECRET = "fal-key-4c1e8a"
const { platform } = process
const root = mkdtempSync(path.join(tmpdir(), "secrets-escrow-"))
const live = path.join(root, "live")

beforeAll(() => {
  Object.defineProperty(process, "platform", { value: "linux" })
  process.env.SWITCH_SECRETS_DIR = live
})
afterAll(() => {
  Object.defineProperty(process, "platform", { value: platform })
  delete process.env.SWITCH_SECRETS_DIR
  rmSync(root, { recursive: true, force: true })
})

/** What a call failed with, or "" if it didn't. */
const failure = async (call: Promise<unknown>) => {
  try {
    await call
    return ""
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

const gate: Gate = { open: async () => await Promise.resolve("never") }

const key: Item = {
  id: ItemId.make("item-fal"),
  kind: "api-key",
  name: "fal",
  title: "fal",
  fields: [{ id: "credential", label: "Credential", type: "concealed", value: SECRET }],
  urls: [],
  notes: "",
  tags: [],
  folder: "",
  spaces: [],
  favorite: false,
  source: "user",
  created: 0,
  updated: 0,
  trashed: 0,
}

test("a short password isn't taken", async () => {
  expect(await failure(setEscrow(root, "v", 1, {}, "short"))).toContain("at least")
})

test("a store without its key opens again from the escrow and the password", async () => {
  const v = await openVault(live)
  seedGrants(v)
  await writeItem(v, key)
  const account = `vault:${v.keys.vault}`
  const kept = await keychainRead(KEY_SERVICE, account)
  await setEscrow(live, v.keys.vault, v.keys.version, kept, PASSWORD)
  expect(JSON.stringify(readEscrow(live))).not.toContain(SECRET)

  // A rotation is escrowed by itself, without the password.
  await rotate(v)
  expect(readEscrow(live)?.version).toBe(2)
  const rotated = await keychainRead(KEY_SERVICE, account)
  expect(await openEscrow(live, PASSWORD)).toEqual(rotated)
  expect(await failure(openEscrow(live, "not-the-recovery-password"))).toContain("isn't")
  v.db.close()

  // The store comes back from a backup on another machine, without its key file.
  const restored = path.join(root, "restored")
  cpSync(live, restored, { recursive: true })
  rmSync(path.join(restored, "key.json"))
  process.env.SWITCH_SECRETS_DIR = restored
  expect(await failure(openVault(restored))).toContain("no key for the vault")
  await keychainWrite(KEY_SERVICE, account, await openEscrow(restored, PASSWORD), true)
  expect(existsSync(path.join(restored, "key.json"))).toBe(true)
  const back = await openVault(restored)
  const done = await run(
    back,
    {
      command: 'test "$KEY" = "$EXPECT" && echo got-it',
      env: { KEY: "fal", EXPECT: "fal" },
      why: "escrow test",
    },
    gate,
  )
  back.db.close()
  expect(done.stdout.trim()).toBe("got-it")
})
