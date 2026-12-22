// The desktop app is compiled by GitHub (Dec 21: the Mac that did it had no room for days, and no
// update went out). Its lane hears a build's end from GitHub's webhook, through the core, and asks
// nothing on a clock meanwhile.
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Brain, defineRead, EventId } from "@switch/brain"
import { Gateway } from "@switch/gateway"
import { Models } from "@switch/models"
import { Effect, Fiber, Layer, Option } from "effect"

import { CoreConfig } from "./config.ts"
import type { CoreConfigShape } from "./config.ts"
import { line } from "./context.ts"
import { hookToken } from "./credentials.ts"
import { inboundRoute } from "./inbound.ts"
import { CORE_HOOK, RunEnded, runEnd, runsConfig } from "./runs.ts"

const configIn = (dir: string): CoreConfigShape => ({
  host: "127.0.0.1",
  port: 0,
  dir,
  brain: path.join(dir, "brain.db"),
  blobs: { dir: path.join(dir, "blobs") },
  cwd: dir,
  profile: "test",
  apps: [],
  extensionOptions: {},
  logins: [],
  readOnly: false,
  canary: false,
  machine: "core-box",
  provides: [],
  core: null,
  local: "",
  pagesUrl: "",
  pagesPort: null,
  hooksUrl: "https://hooks.example.com",
})

const countRead = defineRead(
  "test/runs/count",
  (db) =>
    db.query<{ n: number }, []>("SELECT count(*) AS n FROM events WHERE type = 'run.ended'").get()
      ?.n ?? 0,
)

/** What GitHub posts as a run ends. */
const ended = (id: number, conclusion: string) => ({
  action: "completed",
  repository: { full_name: "owner/repo" },
  workflow_run: {
    id,
    run_attempt: 1,
    name: "Desktop build",
    display_title: "Desktop 0123456",
    head_sha: "0123456",
    conclusion,
  },
})

const withCore = async <A>(
  body: (
    post: (token: string, what: unknown) => Effect.Effect<number>,
    token: string,
  ) => Effect.Effect<A, unknown, Brain>,
) => {
  const dir = mkdtempSync(path.join(tmpdir(), "runs-"))
  try {
    const parts = Gateway.layer({ plugs: [] }).pipe(
      Layer.provide(Layer.mock(Models, {})),
      Layer.provideMerge(Brain.layer({ path: configIn(dir).brain, ...runsConfig })),
      Layer.merge(Layer.succeed(CoreConfig, configIn(dir))),
    )
    return await Effect.runPromise(
      Effect.gen(function* running() {
        const inbound = yield* inboundRoute
        const post = (token: string, what: unknown) =>
          Effect.promise(async () => {
            const url = `http://pages/in/${CORE_HOOK}/${token}`
            const request = new Request(url, { method: "POST", body: JSON.stringify(what) })
            const { status } = await inbound.fetch(request)
            return status
          })
        return yield* body(post, hookToken(dir, CORE_HOOK))
      }).pipe(Effect.provide(parts), Effect.scoped),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("a held wait hears its own run's end, and only that", async () => {
  const heard = await withCore((post, token) =>
    Effect.gen(function* waiting() {
      const wait = yield* Effect.forkChild(runEnd(7, 5000))
      yield* Effect.sleep(20)
      yield* post(token, ended(6, "success"))
      yield* post(token, ended(7, "failure"))
      return yield* Fiber.join(wait)
    }),
  )
  expect(Option.getOrNull(heard)?.conclusion).toBe("failure")
})

test("a run that ended just before the asking is heard at once", async () => {
  const heard = await withCore((post, token) =>
    Effect.gen(function* asking() {
      yield* post(token, ended(7, "success"))
      return yield* runEnd(7, 5000)
    }),
  )
  expect(Option.getOrNull(heard)?.conclusion).toBe("success")
})

test("a run's end is no news of its own", () => {
  const e = { seq: 1, id: EventId.make("run-ended:7:1"), time: 0, v: 1, source: "core" }
  expect(line({ ...e, type: RunEnded.type, payload: ended(7, "success") })).toBeNull()
})

test("a run nobody says ended isn't waited on for ever", async () => {
  expect(Option.isNone(await withCore(() => runEnd(7, 20)))).toBe(true)
})

test("only GitHub's address records a run, and only its end", async () => {
  const got = await withCore((post, token) =>
    Effect.gen(function* posting() {
      const brain = yield* Brain
      const stranger = yield* post("not-the-token", ended(7, "success"))
      const ping = yield* post(token, { zen: "Keep it logically awesome.", hook_id: 1 })
      const begun = yield* post(token, { ...ended(7, "success"), action: "in_progress" })
      return { stranger, ping, begun, recorded: yield* brain.read(countRead) }
    }),
  )
  expect(got).toEqual({ stranger: 404, ping: 200, begun: 200, recorded: 0 })
})
