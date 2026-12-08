// A vault off a Mac (the core's machine) keeps its key beside its store, so the store's folder alone,
// as the core's backups carry it, opens wherever it's put back. Dec 7: the vault's key was only in one
// Mac's login Keychain; a wipe of that Keychain left 36 items no one could open.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { cpSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import type { Gate } from "./approvals.ts"
import { ItemId } from "./model.ts"
import type { Item } from "./model.ts"
import { run } from "./ops.ts"
import { openVault, seedGrants, writeItem } from "./store.ts"

const SECRET = "resend-key-9d3e1b7a"
const { platform } = process
const root = mkdtempSync(path.join(tmpdir(), "secrets-restore-"))

beforeAll(() => {
  Object.defineProperty(process, "platform", { value: "linux" })
})
afterAll(() => {
  Object.defineProperty(process, "platform", { value: platform })
  delete process.env.SWITCH_SECRETS_DIR
  rmSync(root, { recursive: true, force: true })
})

const gate: Gate = { open: async () => await Promise.resolve("never") }

const key: Item = {
  id: ItemId.make("item-resend"),
  kind: "api-key",
  name: "resend",
  title: "Resend",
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

test("the store's folder alone, put back on another machine, opens with its items", async () => {
  const first = path.join(root, "core")
  process.env.SWITCH_SECRETS_DIR = first
  const made = await openVault(first)
  seedGrants(made)
  await writeItem(made, key)
  made.db.close()
  expect((statSync(path.join(first, "key.json")).mode % 0o1000).toString(8)).toBe("600")

  // The machine is gone; its backup is put back somewhere else.
  const restored = path.join(root, "restored")
  cpSync(first, restored, { recursive: true })
  rmSync(first, { recursive: true, force: true })
  process.env.SWITCH_SECRETS_DIR = restored
  const v = await openVault(restored)
  const done = await run(
    v,
    {
      command: 'test "$KEY" = "$EXPECT" && echo got-it',
      env: { KEY: "resend", EXPECT: "resend" },
      why: "restore test",
    },
    gate,
  )
  v.db.close()
  expect(done.stdout.trim()).toBe("got-it")
})
