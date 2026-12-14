import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { operate } from "../../../scripts/connection-store.ts"
import { connectionStore, keyPath, readPrivate, sealed } from "./connection-store.ts"

const random = () => randomBytes(32).toString("hex")
const write = (at: string, value: string) => {
  mkdirSync(path.dirname(at), { recursive: true, mode: 0o700 })
  writeFileSync(at, value, { mode: 0o600 })
}

test.skipIf(process.platform !== "linux")(
  "connection conversion, rollback and key recovery preserve the latest grant",
  () => {
    const base = mkdtempSync(path.join(tmpdir(), "connections-"))
    try {
      const dir = path.join(base, "source")
      const restored = path.join(base, "restored")
      const snapshot = path.join(base, "snapshot")
      const pass = path.join(base, "pass")
      const service = "fixture"

      const old = random()
      const fresh = random()
      const file = (at: string, id: string) =>
        path.join(
          at,
          "keychain",
          Buffer.from(service).toString("hex"),
          Buffer.from(id).toString("hex"),
        )
      write(pass, random())
      write(path.join(snapshot, "manifest"), "test")
      for (const at of [dir, path.join(snapshot, "files")]) {
        write(file(at, "grant"), old)
        write(file(at, "ask:pending"), random())
      }
      const brain = path.join(dir, "brain.db")
      const before = new Database(brain)
      before.run("CREATE TABLE grants(scope TEXT); INSERT INTO grants VALUES ('read')")
      before.close()
      const run = (mode: string, at = dir) => operate(mode, at, service, pass, snapshot)
      expect(() => run("upgrade")).toThrow()
      expect(existsSync(keyPath(dir))).toBe(false)
      copyFileSync(file(dir, "ask:pending"), file(path.join(snapshot, "files"), "ask:pending"))
      const fail = new Database(brain)
      fail.run("CREATE VIEW connection_secrets AS SELECT scope FROM grants")
      fail.close()
      expect(() => run("upgrade")).toThrow()
      expect(run("abort")).toBe(0)
      const prior = new Database(brain)
      expect(sealed(prior)).toBe(false)
      prior.run("DROP VIEW connection_secrets")
      prior.close()
      expect(run("upgrade")).toBe(2)
      expect(run("upgrade")).toBe(2)
      expect(() => run("abort")).toThrow()
      expect(existsSync(file(dir, "grant"))).toBe(false)
      const db = new Database(brain)
      const root = readPrivate(keyPath(dir))
      const store = connectionStore(db, service, root)
      expect(store.read("grant") === old).toBe(true)
      store.write("grant", fresh)
      store.remove("ask:pending")
      db.close()
      expect(readFileSync(brain).includes(Buffer.from(fresh))).toBe(false)
      mkdirSync(path.dirname(keyPath(restored)), { recursive: true, mode: 0o700 })
      const recovered = path.join(restored, "brain.db")
      copyFileSync(brain, recovered)
      copyFileSync(`${keyPath(dir)}.wrapped`, `${keyPath(restored)}.wrapped`)
      expect(run("restore", restored)).toBe(1)
      const rollback = new Database(recovered)
      try {
        const opened = connectionStore(rollback, service, readPrivate(keyPath(restored)))
        expect(opened.read("grant") === fresh).toBe(true)
        expect(opened.read("ask:pending")).toBeNull()
        expect(rollback.query("SELECT scope FROM grants").get()).toEqual({ scope: "read" })
        expect(() => connectionStore(rollback, service, randomBytes(32))).toThrow()
        rollback.run(
          "UPDATE connection_secrets SET box=(SELECT box FROM connection_secrets WHERE id='') WHERE id='grant'",
        )
        expect(() => opened.read("grant")).toThrow()
        rollback.run("DELETE FROM connection_secrets WHERE id='grant'")
        expect(() => opened.read("grant")).toThrow()
      } finally {
        rollback.close()
      }
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  },
)
