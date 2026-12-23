// Dec 23: ⌘F in a chat found nothing at all once any message had been removed from its space. The
// query named its line `seq`, which inside the removals' own lookup is the removal's `seq`.
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Brain, EventId, HOME, MessageRemoved, PostMessage } from "@switch/brain"
import { Effect, ManagedRuntime } from "effect"

import { brainParts } from "./server.ts"
import { clientView } from "./view.ts"

test("find in a chat leaves out the message removed from it, and no other", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "find-"))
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
    const out = await runtime.runPromise(
      Effect.gen(function* finding() {
        const brain = yield* Brain
        const post = (id: string, text: string) =>
          brain.dispatch({
            id,
            type: PostMessage.type,
            source: "desktop",
            payload: { space: HOME, text },
          })
        const kept = yield* post("kept", "the router is by the door")
        const taken = yield* post("taken", "the router goes back on Friday")
        const page = clientView.pages.find
        if (page === undefined) {
          return yield* Effect.die("no find page")
        }
        const find = brain.read(page, { query: "the router", space: HOME })
        const before = yield* find
        // As taking it out of here leaves it, for a message another space shows too.
        yield* brain.ingest([
          {
            id: EventId.make("removed"),
            type: MessageRemoved.type,
            source: "desktop",
            payload: { seq: taken.seq, space: HOME },
          },
        ])
        return { before, after: yield* find, kept: kept.seq, taken: taken.seq }
      }),
    )
    expect(out.before).toEqual([out.kept, out.taken])
    expect(out.after).toEqual([out.kept])
  } finally {
    await runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
