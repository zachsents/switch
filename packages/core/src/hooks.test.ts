// A memory tied to a call is shown once a turn to each agent in it, before the call: before Dec 26 it
// came with every call it fit (15,000 tokens over 280 calls, 6,000 of them new), and a subagent's
// calls would have used up the turn's own showing. A decision too slow lets the call go without.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { agentConfig, ThreadOpened, TurnStarted, TurnTool } from "@switch/agent"
import { Blobs, Brain, EventId, SpaceId, spacesConfig, ThreadId, TurnId } from "@switch/brain"
import { brainApp, Gateway, inProcess, Pages, Preview } from "@switch/gateway"
import { Models } from "@switch/models"
import { Effect, Layer, ManagedRuntime } from "effect"

import { autonomyConfig, hooks, MemoryWritten } from "@switch/autonomy"

import { threadSpaces } from "./view.ts"

const dir = mkdtempSync(path.join(tmpdir(), "hooks-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const THREAD = ThreadId.make("space:test")
const TURN = TurnId.make("turn-1")

const memory = (id: string, description: string, words: readonly string[]) => ({
  id: EventId.make(id),
  type: MemoryWritten.type,
  source: "autonomy",
  payload: {
    id,
    name: id,
    description,
    type: "feedback",
    scope: "global",
    body: "Why and how.",
    trigger: { tools: ["Bash", "mcp__apps__*"], words },
    replaces: [],
    decision: "",
  },
})

const seed = [
  {
    id: EventId.make("open"),
    type: ThreadOpened.type,
    source: "agent",
    payload: {
      thread: THREAD,
      parent: null,
      title: "Space",
      cwd: dir,
      model: "heavy",
      permissions: { tools: [], mode: "dontAsk", delegate: false },
    },
  },
  {
    id: EventId.make("start"),
    type: TurnStarted.type,
    source: "agent",
    payload: { thread: THREAD, turn: TURN, host: "h", session: "s1", text: "", delta: "" },
  },
  {
    id: EventId.make("called"),
    type: TurnTool.type,
    source: "agent",
    payload: {
      thread: THREAD,
      turn: TURN,
      id: "c1",
      name: "mcp__apps__call_tool",
      input: { name: "brain_query", arguments: {} },
    },
  },
  {
    id: EventId.make("memory"),
    type: MemoryWritten.type,
    source: "autonomy",
    payload: {
      id: "no-tmp",
      name: "no-tmp",
      description: "No scratch in tmp",
      type: "feedback",
      scope: "global",
      body: "Use another folder.",
      trigger: { tools: ["Bash"], words: ["/tmp"] },
      replaces: [],
      decision: "",
    },
  },
  memory("check-delete", "Check what a delete hits", ["rm -rf"]),
  memory("no-wait", "Never wait in a turn", ["until"]),
]

test("a memory holds a call once, is shown once to each agent, and never waits on a slow decision", async () => {
  let decided = 0
  let slow = false
  const models = Layer.mock(Models, {
    decide: (_input, questions) =>
      Effect.gen(function* deciding() {
        decided += 1
        if (slow) {
          yield* Effect.sleep("20 seconds")
        }
        const yes = { choice: "yes", probabilities: { yes: 1, no: 0 } }
        return {
          answers: Object.fromEntries(Object.keys(questions).map((q) => [q, yes])),
          ms: 1,
          cost: 0,
        }
      }),
  })
  const brain = Brain.layer({
    path: path.join(dir, "brain.db"),
    events: [...agentConfig.events, ...autonomyConfig.events],
    projections: [
      ...spacesConfig.projections,
      ...agentConfig.projections,
      threadSpaces,
      ...autonomyConfig.projections,
    ],
    commands: agentConfig.commands,
  })
  const runtime = ManagedRuntime.make(
    Gateway.layer({ plugs: [] }).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          brain,
          models,
          Blobs.layer({ dir: path.join(dir, "blobs") }),
          Pages.layer({ dir, base: "http://pages" }),
          Layer.mock(Preview, {}),
        ),
      ),
    ),
  )
  try {
    await runtime.runPromise(
      Effect.scoped(
        Effect.gen(function* checking() {
          const live = yield* Brain
          yield* Effect.orDie(live.ingest(seed))
          const gateway = yield* Gateway
          yield* Effect.forkScoped(gateway.keep(yield* inProcess(brainApp(live.sources))))
          yield* Effect.promise(async () => {
            await gateway.reach("brain")
          })
          const serve = yield* hooks(() => SpaceId.make("test"))
          const post = (to: string, body: object) =>
            Effect.promise(async () => {
              const res = await serve(
                new Request(`http://core/hooks/${to}`, {
                  method: "POST",
                  body: JSON.stringify({ session_id: "s1", ...body }),
                }),
              )
              return JSON.stringify(await res.json())
            })
          const call = (agent?: string) =>
            post("pre-tool", {
              hook_event_name: "PreToolUse",
              tool_name: "Bash",
              tool_input: { command: "ls /tmp" },
              ...(agent !== undefined && { agent_id: agent, agent_type: "Explore" }),
            })
          const first = yield* call()
          expect(first).toContain('"deny"')
          expect(first).toContain("then call again")
          expect(yield* call()).toBe("{}")
          expect(yield* call()).toBe("{}")
          // Shown already: no decision asked for.
          expect(decided).toBe(1)

          // A subagent hasn't read what the turn has, and its step is recorded.
          expect(yield* call("a1")).toContain('"deny"')
          expect(yield* call("a1")).toBe("{}")
          expect(yield* call()).toBe("{}")
          yield* post("stop", {
            hook_event_name: "SubagentStop",
            agent_id: "a1",
            agent_type: "Explore",
            last_assistant_message: "found it",
          })
          const steps = yield* live.query({
            from: "events",
            where: [{ field: "type", op: "==", value: "turn.child" }],
          })
          expect(steps.rows).toHaveLength(3)

          // Compacted, the turn has lost it.
          yield* post("stop", { hook_event_name: "PreCompact" })
          const back = yield* call()
          expect(back).toContain("No scratch in tmp")
          // And what it read of the tools it uses: said again, once.
          expect(back).toContain("- brain_query(")
          expect(yield* call()).toBe("{}")

          yield* post("stop", { hook_event_name: "PreCompact" })
          slow = true
          const start = performance.now()
          expect(yield* call()).not.toContain("No scratch in tmp")
          expect(performance.now() - start).toBeLessThan(3000)
          // Not shown, so still to come.
          slow = false
          expect(yield* call()).toContain("No scratch in tmp")

          const run = (command: string) =>
            post("pre-tool", {
              hook_event_name: "PreToolUse",
              tool_name: "Bash",
              tool_input: { command },
            })
          const turn = (id: string) =>
            Effect.orDie(
              live.ingest([
                {
                  id: EventId.make(id),
                  type: TurnStarted.type,
                  source: "agent",
                  payload: {
                    thread: THREAD,
                    turn: TurnId.make(id),
                    host: "h",
                    session: "s1",
                    text: "",
                    delta: "",
                  },
                },
              ]),
            )
          // Words in a file it only writes show their memory, and hold nothing; the delete still does.
          yield* turn("turn-2")
          const written = yield* run("cat > notes.md <<'E'\nthen rm -rf build\nE")
          expect(written).toContain("Check what a delete hits")
          expect(written).not.toContain('"deny"')
          expect(yield* run("rm -rf build")).toContain('"deny"')
          expect(yield* run("rm -rf build")).toBe("{}")

          // Read in this conversation, a memory holds no later turn's call, but a delete's does.
          expect(yield* run("until ls x; do :; done")).toContain('"deny"')
          yield* turn("turn-3")
          expect(yield* run("until ls x; do :; done")).not.toContain('"deny"')
          expect(yield* run("rm -rf build")).toContain('"deny"')
        }),
      ),
    )
  } finally {
    await runtime.dispose()
  }
}, 30_000)
