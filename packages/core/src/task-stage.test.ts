// Dec 24: a task opened with `delegate: false` was told to keep its stage but got no server with
// task_stage: `mcp__switch__task_stage` was "No such tool available", and the apps' call_tool sent it
// back to that name (21 calls in four days). Its session has the tools on its own state, no more.
import { afterAll, expect, test } from "bun:test"
import { Effect, Layer, ManagedRuntime, Schema } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { Brain, EventId, ThreadId } from "@switch/brain"

import { agentConfig, Hosts, Sessions, ThreadOpened, toArgs } from "@switch/agent"
import type { Machine } from "@switch/agent"

const dir = mkdtempSync(path.join(tmpdir(), "task-stage-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const SPACE = ThreadId.make("space:test")

const McpConfig = Schema.fromJsonString(
  Schema.Struct({
    mcpServers: Schema.Struct({
      switch: Schema.Struct({ headers: Schema.Struct({ Authorization: Schema.String }) }),
    }),
  }),
)
const Listed = Schema.Struct({
  result: Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) }),
})
const Called = Schema.Struct({
  result: Schema.Struct({
    content: Schema.Array(Schema.Struct({ text: Schema.String })),
    isError: Schema.optionalKey(Schema.Boolean),
  }),
})

/** A task delegated with `delegates`, its session launched, and what that session's calls answer. */
const session = async (delegates: boolean) => {
  const launches = Promise.withResolvers<readonly string[]>()
  const machine: Machine = {
    id: "box",
    home: dir,
    provides: ["always-on"],
    env: {},
    spawn: (argv) => {
      launches.resolve(argv)
      return Effect.die(new Error("no processes here"))
    },
    writeFile: () => Effect.void,
    exists: () => Effect.succeed(false),
    realpath: () => Effect.succeed(null),
    reap: Effect.succeed(0),
  }
  const runtime = ManagedRuntime.make(
    Sessions.layer({
      system: Effect.succeed(""),
      delegateUrl: () => "http://core/delegate",
      cwd: dir,
      recover: false,
      effort: Effect.succeed("medium"),
    }).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Brain.layer({ path: path.join(dir, `${delegates}.db`), ...agentConfig }),
          Hosts.layer([{ id: "a", machine }]),
        ),
      ),
    ),
  )
  const args = toArgs({ task: "price the lanes", title: "Rates", delegate: delegates })
  if (typeof args === "string") {
    throw new TypeError(args)
  }
  const serve = await runtime.runPromise(
    Effect.gen(function* delegating() {
      const brain = yield* Brain
      yield* brain.ingest([
        {
          id: EventId.make(`open:${SPACE}`),
          type: ThreadOpened.type,
          source: "agent",
          payload: {
            thread: SPACE,
            parent: null,
            title: "Space",
            cwd: dir,
            model: "heavy",
            permissions: { tools: ["Bash"], mode: "bypassPermissions", delegate: true },
          },
        },
      ])
      const s = yield* Sessions
      yield* Effect.exit(s.delegate(SPACE, args))
      return s.delegation
    }),
  )
  const argv = await launches.promise
  const config = Schema.decodeUnknownSync(McpConfig)(argv[argv.indexOf("--mcp-config") + 1])
  const { Authorization } = config.mcpServers.switch.headers
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const response = await serve(
      new Request("http://core/delegate", {
        method: "POST",
        headers: { Authorization },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
    )
    return await response.json()
  }
  return {
    allowed: argv[argv.indexOf("--allowedTools") + 1],
    tools: async () =>
      Schema.decodeUnknownSync(Listed)(await rpc("tools/list")).result.tools.map((t) => t.name),
    call: async (name: string, given: Record<string, unknown>) =>
      Schema.decodeUnknownSync(Called)(await rpc("tools/call", { name, arguments: given })).result,
    close: async () => {
      await runtime.dispose()
    },
  }
}

test("a task that may not delegate sets its stage, and still can't delegate", async () => {
  const s = await session(false)
  try {
    expect(s.allowed).toContain("mcp__switch")
    expect(await s.tools()).toEqual(["task_status", "task_block", "task_stage"])
    const staged = await Promise.all(
      [{ stage: "quotes" }, { id: "task-0123456789ab", stage: "quotes" }].map(
        async (given) => await s.call("task_stage", given),
      ),
    )
    for (const said of staged) {
      expect(said.isError).not.toBe(true)
      expect(said.content[0]?.text).toBe('{"stage":"quotes"}')
    }
    const refused = await Promise.all(
      ["delegate_task", "task_steer", "task_cancel"].map(
        async (name) => await s.call(name, { task: "x", taskId: "task-0123456789ab", text: "x" }),
      ),
    )
    for (const said of refused) {
      expect(said.isError).toBe(true)
      expect(said.content[0]?.text).toContain("may not delegate")
    }
  } finally {
    await s.close()
  }
})

test("a task that may delegate has every tool", async () => {
  const s = await session(true)
  try {
    expect(await s.tools()).toContain("delegate_task")
    expect(await s.tools()).toContain("task_stage")
  } finally {
    await s.close()
  }
})
