// Dec 8, the user: "your original status message got passed through a check and got edited to add
// links that you missed. then, you edited it again, but removed all those links. its clear message
// edits dont get held to the same standard as original messages." An edit goes through say's own
// checks (autonomy's app.ts `spoken`), and the after checks read it as they read a new message
// (autonomy's after.ts).
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterChecks, editTool } from "@switch/autonomy"
import { Hosts, Sessions } from "@switch/agent"
import type { SessionsShape } from "@switch/agent"
import { Blobs, Brain, defineRead, HOME, PostMessage, ThreadId, TurnId } from "@switch/brain"
import { ModelError, Models } from "@switch/models"
import type { Input, ModelsShape, Question } from "@switch/models"
import { Caller } from "switch-ext-kit"
import { Effect, Exit, Layer, ManagedRuntime } from "effect"

import { brainParts } from "./server.ts"

const ITEM = "switchboard://item/item-42"
const LINKED = `Waiting on [the router reset](${ITEM}).`

const none = () => Effect.fail(new ModelError({ reason: "not asked here" }))
const never = () => Effect.die("not asked here")

/** Models that answer yes only to the questions `yes` names, about the edit's words alone. */
const answering = (yes: ReadonlySet<string>, edited: string): ModelsShape => ({
  routed: never,
  keyed: Effect.succeed(false),
  complete: none,
  completeOn: none,
  image: none,
  embed: none,
  decide: (input: Input, questions: Readonly<Record<string, Question>>) =>
    Effect.succeed({
      answers: Object.fromEntries(
        Object.keys(questions).map((n) => {
          const p = yes.has(n) && input.item.includes(edited) ? 0.99 : 0.01
          return [n, { choice: p >= 0.5 ? "yes" : "no", probabilities: { yes: p, no: 1 - p } }]
        }),
      ),
      ms: 0,
      cost: 0,
    }),
})

/** A link fix turn that finds the item's page for the words it names. */
const fixing = (asked: string[]): SessionsShape => ({
  send: (_thread, _text, options) =>
    Effect.sync(() => {
      asked.push(options?.note ?? "")
      return TurnId.make(`fix-${asked.length}`)
    }),
  ended: (turn) =>
    Effect.succeed({
      thread: ThreadId.make("links"),
      turn,
      status: "done",
      result: JSON.stringify({ links: [{ words: "the router reset", url: ITEM }] }),
      resetAt: null,
      costUsd: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      context: 0,
      ms: 0,
    }),
  warm: never,
  wake: never,
  kick: never,
  interrupt: never,
  stop: never,
  woken: () => false,
  answering: () => false,
  compact: never,
  delegation: async () => await Promise.reject(new Error("not here")),
  delegate: () => Effect.fail("not here"),
  limit: never,
  pause: never(),
  move: never(),
})

const exitOk = (exit: Exit.Exit<unknown, unknown>) => Exit.isSuccess(exit)

const textRead = defineRead(
  "test/edit/text",
  (db, seq: number) =>
    db.query<{ text: string }, [number]>("SELECT text FROM messages WHERE seq = ?").get(seq)
      ?.text ?? "",
)

/** A message of the agent's in Home, then `edit` with the models answering yes to `yes`. */
const editing = async (edit: Record<string, unknown>, yes: readonly string[]) => {
  const dir = mkdtempSync(path.join(tmpdir(), "edit-"))
  const asked: string[] = []
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Brain.layer({
        path: path.join(dir, "brain.db"),
        events: brainParts.flatMap((p) => p.events),
        projections: brainParts.flatMap((p) => p.projections),
        commands: brainParts.flatMap((p) => p.commands),
        upcasts: brainParts.flatMap((p) => p.upcasts ?? []),
      }),
      Blobs.layer({ dir: path.join(dir, "blobs") }),
      Hosts.layer([]),
      Layer.succeed(Models, answering(new Set(yes), String(edit.text))),
      Layer.succeed(Sessions, fixing(asked)),
    ),
  )
  try {
    return await runtime.runPromise(
      Effect.scoped(
        Effect.gen(function* run() {
          const brain = yield* Brain
          const posted = yield* brain.dispatch({
            id: "posted",
            type: PostMessage.type,
            source: "agent",
            payload: { space: HOME, text: LINKED },
          })
          yield* Effect.forkScoped(afterChecks)
          // Past its start, so the edit is news to it rather than read as history.
          yield* Effect.sleep("100 millis")
          const exit = yield* Effect.exit(
            editTool
              .run({ seq: posted.seq, ...edit })
              .pipe(Effect.provideService(Caller, { thread: "space:home", space: HOME })),
          )
          // The after checks run on their own fiber: wait for the fix to land, if one does (a
          // refused edit leaves nothing to wait for).
          let text = ""
          for (let i = 0; i < 100; i += 1) {
            text = yield* brain.read(textRead, posted.seq)
            if (!exitOk(exit) || (text !== LINKED && text.includes("]("))) {
              break
            }
            yield* Effect.sleep("20 millis")
          }
          const said = Exit.isFailure(exit) ? JSON.stringify(exit.cause) : ""
          return { said, error: Exit.isFailure(exit), text, asked }
        }),
      ),
    )
  } finally {
    await runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}

test("an edit that drops a message's links has them put back, as a new message would", async () => {
  const out = await editing({ text: "Still waiting on the router reset." }, ["unlinked"])
  expect(out.error).toBe(false)
  expect(
    out.asked.some((a) => a.includes("The message:\nStill waiting on the router reset.")),
  ).toBe(true)
  expect(out.text).toBe(`Still waiting on [the router reset](${ITEM}).`)
})

test("an edit the reply check refuses never reaches the chat", async () => {
  const out = await editing({ text: "I'll let you know once the router reset is done." }, [
    "promise",
  ])
  expect(out.error).toBe(true)
  expect(out.said).toContain("Before this goes to the user")
  expect(out.text).toBe(LINKED)
})

test("an edit with an em dash is refused like a say", async () => {
  const out = await editing({ text: "Waiting on the router reset — still." }, [])
  expect(out.error).toBe(true)
  expect(out.text).toBe(LINKED)
})
