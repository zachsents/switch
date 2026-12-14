// Only Connections opens these columns. Not events, projections, query sources or client snapshots.
// The key stays outside SQLite. A copy wrapped for recovery travels in the encrypted backup.
import type { Database } from "bun:sqlite"
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto"
import { lstatSync, readFileSync } from "node:fs"
import path from "node:path"

const invalid = (): never => {
  throw new Error("Connection store failed authentication")
}

export const readPrivate = (file: string) => {
  const s = lstatSync(file)
  if (!s.isFile() || s.uid !== process.getuid?.() || s.mode % 64 !== 0) {
    return invalid()
  }
  return readFileSync(file)
}

export const columns = (root: Buffer, service: string) => {
  if (root.length !== 32) {
    return invalid()
  }
  const domain = JSON.stringify(["connections", 1, service])
  const key = Buffer.from(hkdfSync("sha256", root, "", domain, 32))
  const aad = (id: string) => Buffer.from(JSON.stringify([domain, id]))
  return {
    seal: (id: string, value: Buffer) => {
      const nonce = randomBytes(12)
      const cipher = createCipheriv("aes-256-gcm", key, nonce)
      cipher.setAAD(aad(id))
      return Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()])
    },
    open: (id: string, box: Uint8Array) => {
      try {
        const cipher = createDecipheriv("aes-256-gcm", key, box.subarray(0, 12))
        cipher.setAAD(aad(id))
        cipher.setAuthTag(box.subarray(-16))
        return Buffer.concat([cipher.update(box.subarray(12, -16)), cipher.final()])
      } catch {
        return invalid()
      }
    },
  }
}

export const sealed = (db: Database) =>
  db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='connection_secrets'").get() !==
  null

// The empty id authenticates the membership list. A missing row or a wrong key must never
// look like a disconnected account to repair. Seals include the service and row id.
export const connectionStore = (db: Database, service: string, root: Buffer) => {
  const codec = columns(root, service)
  const get = db.query<{ box: Uint8Array }, [string]>(
    "SELECT box FROM connection_secrets WHERE id=?",
  )
  const ids = db.query<{ id: string }, []>(
    "SELECT id FROM connection_secrets WHERE id<>'' ORDER BY id",
  )
  const put = db.query("INSERT OR REPLACE INTO connection_secrets(id, box) VALUES (?, ?)")
  const read = (id: string) => {
    const row = get.get(id)
    return row === null ? null : codec.open(id, row.box).toString("utf-8")
  }
  const names = () => ids.all().map((row) => row.id)
  const verify = () => {
    const list = names()
    if (read("") !== JSON.stringify(list)) {
      return invalid()
    }
    return list
  }
  const change = db.transaction((id: string, value: string | null) => {
    verify()
    if (!id || value === "") {
      invalid()
    }
    if (value === null) {
      db.run("DELETE FROM connection_secrets WHERE id=?", [id])
    } else {
      put.run(id, codec.seal(id, Buffer.from(value)))
    }
    put.run("", codec.seal("", Buffer.from(JSON.stringify(names()))))
  })
  for (const id of verify()) {
    if ((read(id) ?? "") === "") {
      return invalid()
    }
  }
  return {
    read: (id: string) => {
      if (!id) {
        return invalid()
      }
      const value = read(id)
      if (value === null) {
        verify()
      }
      return value
    },
    write: (id: string, value: string) => {
      change(id, value)
    },
    remove: (id: string) => {
      change(id, null)
    },
    accounts: verify,
  }
}

export const importConnections = (
  db: Database,
  service: string,
  root: Buffer,
  entries: ReadonlyMap<string, string>,
) =>
  db
    .transaction(() => {
      db.run(
        "CREATE TABLE connection_secrets(id TEXT PRIMARY KEY NOT NULL, box BLOB NOT NULL) WITHOUT ROWID",
      )
      db.run("INSERT INTO connection_secrets VALUES (?,?)", [
        "",
        columns(root, service).seal("", Buffer.from("[]")),
      ])
      const store = connectionStore(db, service, root)
      for (const [id, value] of entries) {
        store.write(id, value)
        if (store.read(id) !== value) {
          invalid()
        }
      }
      return store.accounts().length
    })
    .immediate()

export const keyPath = (dir: string) => path.join(dir, "keychain", "connections.key")
