// Dec 8: about one brain_query call in eight failed, most on a guessed column (items.created_at,
// work.id, memories.text), as the tool's description named the sources but not their columns. It
// now lists each source's columns from the source itself: here, that those are the columns its
// SELECT returns, and that the description carries them.
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Brain, defineRead, readingQueries, Rejected, runQuery, Query } from "@switch/brain"
import type { QuerySource } from "@switch/brain"
import { Effect, ManagedRuntime, Schema } from "effect"
import { tool } from "switch-ext-kit"

import { brainParts } from "./server.ts"

const columnsRead = defineRead("test/query-columns/columns", (db, select: string) =>
  db.query(`SELECT * FROM (${select}) LIMIT 0`).columnNames.toSorted(),
)

const withBrain = async <A>(
  run: (sources: readonly QuerySource[]) => Effect.Effect<A, unknown, Brain>,
) => {
  const dir = mkdtempSync(path.join(tmpdir(), "query-columns-"))
  const runtime = ManagedRuntime.make(
    Brain.layer({
      path: path.join(dir, "brain.db"),
      events: brainParts.flatMap((p) => p.events),
      projections: brainParts.flatMap((p) => p.projections),
      commands: brainParts.flatMap((p) => p.commands),
      upcasts: brainParts.flatMap((p) => p.upcasts ?? []),
    }),
  )
  try {
    return await runtime.runPromise(
      Effect.gen(function* run_() {
        const brain = yield* Brain
        return yield* run(brain.sources)
      }),
    )
  } finally {
    await runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}

test("each source's columns are what its SELECT returns", async () => {
  const found = await withBrain((sources) =>
    Effect.gen(function* columns() {
      const brain = yield* Brain
      const out: [string, readonly string[], readonly string[]][] = []
      for (const s of sources) {
        out.push([s.name, s.columns.toSorted(), yield* brain.read(columnsRead, s.select)])
      }
      return out
    }),
  )
  for (const [name, declared, real] of found) {
    expect({ name, columns: declared }).toEqual({ name, columns: real })
  }
})

// Dec 23: 173 of 3310 brain_query calls in two days failed. Each kind of them, as it was sent: one
// that means one thing is answered, any other is told the call to make.
const queryOf = (sources: readonly QuerySource[]) =>
  readingQueries(
    tool("query", { description: "", input: Query }, (q) => Effect.succeed(q)),
    () => ({ takes: [...Object.keys(Query.fields), "source"], sources, now: Date.now() }),
  )

const decodeQuery = Schema.decodeUnknownSync(Query)
const queryRead = defineRead(
  "test/query-columns/query",
  (db, sources: readonly QuerySource[], q: Query) => {
    const found = runQuery(db, sources, q)
    return found instanceof Rejected ? found.reason : null
  },
)

/** What each call is refused with, null when it's answered. */
const said = async (calls: readonly unknown[]) =>
  await withBrain((sources) =>
    Effect.gen(function* asking() {
      const brain = yield* Brain
      const { input } = queryOf(sources)
      const out: (string | null)[] = []
      for (const call of calls) {
        const read = yield* Effect.promise(async () => await input?.["~standard"].validate(call))
        out.push(
          read === undefined || read.issues !== undefined
            ? (read?.issues ?? []).map((i) => i.message).join("; ")
            : yield* brain.read(queryRead, sources, decodeQuery(read.value)),
        )
      }
      return out
    }),
  )

test("a query with one meaning is answered however it's written", async () => {
  const calls = [
    { from: "errors", latest: true },
    { from: "events", where: [{ field: "type", op: "in", value: ["a.b"] }], latest: false },
    { from: "items", where: [{ field: "id", op: "=", value: "i-1" }] },
    { from: "items", where: [{ field: "opened_at", op: "gte", value: 1 }] },
    { from: "events", where: [{ field: "type", op: "startswith", value: "a." }] },
    { from: "items", where: { id: "i-1" } },
    { from: "work", where: { title: { contains: "a" }, status: ["done", "running"] } },
    { from: "items", where: { field: "id", value: "i-1" } },
    { from: "events", since: "2026-12-21T19:00:00Z" },
    { from: "events", since: "60" },
    { from: "messages", where: [], order: "desc" },
    { from: "messages", fields: ["seq", "text", "files"] },
    { from: "expectations", fields: ["id", "what", "when", "check", "by"] },
    { from: "items", fields: ["id", "answer", "revising"] },
    { from: "scripts", fields: ["name", "purpose", "run"] },
    { from: "work", where: [{ field: "space", value: "home" }], fields: ["thread", "stage"] },
  ]
  expect(await said(calls)).toEqual(calls.map(() => null))
})

const REFUSED: readonly (readonly [unknown, string])[] = [
  [{ from: "memories", where: [{ field: "text", value: "a" }] }, "for text, nearest: body"],
  [{ from: "work", where: [{ field: "id", value: "a" }] }, "for id, nearest: thread"],
  [{ from: "expectations", where: [{ field: "work", value: "a" }] }, "for work, nearest: thread"],
  [{ from: "items", fields: ["thread", "kind"] }, "items has no column thread, kind; it has id"],
  [{ from: "items", fields: ["*"] }, "leave fields out for every column"],
  [{ since: 5, where: [{ field: "text", value: "a" }] }, "for text, payload.text"],
  [{ since: 5, fields: ["at"] }, "for at, time"],
  [{ from: "tasks" }, "nearest: work"],
  [{ from: "entities" }, '"latest": "payload.data.entity"'],
  [{ where: [{ field: "payload.id", value: 1 }] }, '"field": "type"'],
  [{ from: "items", where: "title like '%a%'" }, 'where is a list of conditions, as [{"field"'],
  [{ from: "items", where: [["id", "=", "a"]] }, "where.0 is"],
  [{ from: "items", where: [{ field: "id", op: "like", value: "%a%" }] }, "contains takes a part"],
  [{ from: "items", latest: 5 }, '"limit": 5'],
  [{ from: "items", since: "10m" }, "since is how many minutes back"],
  [{ sql: "select * from events" }, "a query has no sql (nearest: where)"],
  [{ source: "items", filters: [] }, '"from": "items"'],
  [{ kind: "work" }, "a query has no kind (nearest: from)"],
]

test("any other is refused with the call to make", async () => {
  const words = await said(REFUSED.map(([call]) => call))
  for (const [i, [, why]] of REFUSED.entries()) {
    expect(words[i]).toContain(why)
  }
})

test("a source's long columns come only when asked for by name", async () => {
  const described = await withBrain((sources) =>
    Effect.succeed(sources.flatMap((s) => (s.named ?? []).filter((n) => !s.columns.includes(n)))),
  )
  expect(described).toEqual([])
})
