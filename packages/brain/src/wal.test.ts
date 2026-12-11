import { Database } from "bun:sqlite"
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { writerPragmas } from "./file.ts"

const dir = mkdtempSync(path.join(tmpdir(), "wal-"))
const file = path.join(dir, "brain.db")

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

test("the WAL is cut back as it starts over, so a commit never writes over its old pages", () => {
  const db = new Database(file, { create: true, strict: true })
  writerPragmas(db, true)
  db.run("CREATE TABLE t (x BLOB)")
  const insert = db.prepare("INSERT INTO t VALUES (?)")
  for (let i = 0; i < 500; i += 1) {
    insert.run(new Uint8Array(1500))
  }
  const full = statSync(`${file}-wal`).size
  // The core's checkpointer, a connection of its own, takes all of it.
  const checkpointer = new Database(file, { readwrite: true })
  checkpointer.query("PRAGMA wal_checkpoint(PASSIVE)").get()
  checkpointer.close()
  insert.run(new Uint8Array(1500))
  const after = statSync(`${file}-wal`).size
  expect(full).toBeGreaterThan(500 * 4096)
  // The header and the one commit's few frames: appended, nothing old under them.
  expect(after).toBeLessThan(4 * 4120)
  db.close()
})
