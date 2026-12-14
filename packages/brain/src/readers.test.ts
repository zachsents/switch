import { Database } from "bun:sqlite"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { makeReaders } from "./readers.ts"
import type { Readers } from "./readers.ts"
import { countRead, writeRead } from "./reads.fixture.ts"

const dir = mkdtempSync(path.join(tmpdir(), "readers-"))
const file = path.join(dir, "brain.db")
/** A reader for this test, from its own entry beside it. */
const startReader = () => new Worker(new URL("reader.fixture.js", import.meta.url))
let writer: Database
let readers: Readers

beforeAll(async () => {
  writer = new Database(file, { create: true, strict: true })
  writer.run("PRAGMA journal_mode = WAL")
  writer.run("CREATE TABLE t (x INTEGER)")
  writer.run("INSERT INTO t VALUES (1), (2), (3)")
  readers = makeReaders(file, startReader, 2)
  await readers.ready
})

afterAll(() => {
  readers.close()
  writer.close()
  rmSync(dir, { recursive: true, force: true })
})

/** Why `p` failed, or null when it didn't. */
const failure = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  return null
}

test("the reader's connection can't write", async () => {
  expect(await failure(readers.run(writeRead, []))).toContain("readonly database")
  expect(await readers.run(countRead, [])).toBe(3)
})
