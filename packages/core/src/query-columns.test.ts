// Dec 8: about one brain_query call in eight failed, most on a guessed column (items.created_at,
// work.id, memories.text), as the tool's description named the sources but not their columns. It
// now lists each source's columns from the source itself: here, that those are the columns its
// SELECT returns, and that the description carries them.
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Brain, defineRead } from "@switch/brain"
import type { QuerySource } from "@switch/brain"
import { Effect, ManagedRuntime } from "effect"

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
