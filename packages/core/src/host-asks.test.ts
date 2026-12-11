import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { isJson } from "switch-ext-kit"
import type { Json } from "switch-ext-kit"
import { Effect, Exit, Scope, Stream } from "effect"
import { makeHost } from "./host"
import type { Spec, ToCore } from "./link.ts"

/**
 * An extension that asks the core for a connection and makes a call when told to `go`, keeps what
 * it hears in `heard.jsonl`, and asks for a token once its call fails.
 */
const SERVER = `
import { appendFileSync } from "node:fs"
const say = (m) => process.stdout.write(JSON.stringify(m) + "\\n")
for await (const line of console) {
  appendFileSync("heard.jsonl", line + "\\n")
  const m = JSON.parse(line)
  if (m.method === "go") {
    say({ jsonrpc: "2.0", id: "list", method: "connections/list", params: { provider: "convex" } })
    say({ jsonrpc: "2.0", id: "call", method: "switch/call", params: { name: "x", arguments: {} } })
    say({ jsonrpc: "2.0", id: m.id, result: {} })
  }
  if (m.id === "call" && m.error !== undefined) {
    say({ jsonrpc: "2.0", id: "token", method: "connections/token", params: { provider: "convex", account: "a" } })
  }
}
`

const until = async (check: () => boolean, ms: number): Promise<boolean> =>
  await (check() || (ms > 0 && (await Bun.sleep(50), until(check, ms - 50))))

/** The ids of the requests the extension made over a link, in order. */
const asked = (heard: readonly ToCore[]) =>
  heard.flatMap((m) =>
    m.t === "rpc" && isJson(m.message) && typeof m.message.method === "string"
      ? [m.message.id]
      : [],
  )

test("an extension's asks outlive the core's restart: reads asked again, held ones sent, a call failed at once", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "host-asks-"))
  const script = path.join(dir, "server.ts")
  writeFileSync(script, SERVER)
  const spec: Spec = { name: "asker", command: [process.execPath, script], env: {} }
  const heardFile = path.join(dir, "extensions", "asker", "heard.jsonl")
  const heardByExtension = (): Json[] => {
    try {
      return readFileSync(heardFile, "utf-8")
        .split("\n")
        .filter((l) => l !== "")
        .flatMap((l): Json[] => {
          const m: unknown = JSON.parse(l)
          return isJson(m) ? [m] : []
        })
    } catch {
      return []
    }
  }
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* hosting() {
          const host = yield* makeHost({
            dir,
            machine: "test",
            os: "linux",
            provides: [],
            core: "http://127.0.0.1:9",
          })

          // The first link: the run comes up, the core's session initializes, and the extension asks.
          const first = yield* Scope.make()
          const a = yield* Scope.provide(host.connect, first)
          const onA: ToCore[] = []
          yield* Effect.forkIn(
            Stream.runForEach(a.receive, (m) => Effect.sync(() => onA.push(m))),
            first,
          )
          a.send({ t: "want", extensions: [spec] })
          yield* Effect.promise(
            async () => await until(() => onA.some((m) => m.t === "up"), 10_000),
          )
          const up = onA.find((m) => m.t === "up")
          const run = up?.t === "up" ? up.run : 0
          a.send({
            t: "rpc",
            extension: "asker",
            run,
            message: { jsonrpc: "2.0", method: "notifications/initialized" },
          })
          a.send({
            t: "rpc",
            extension: "asker",
            run,
            message: { jsonrpc: "2.0", id: 1, method: "go" },
          })
          yield* Effect.promise(async () => await until(() => asked(onA).includes("call"), 10_000))
          expect(asked(onA)).toEqual(["list", "call"])

          // The core goes before answering (a deploy's swap): the call fails at once, saying so,
          // and the token it then asks for waits for the core.
          yield* Scope.close(first, Exit.void)
          const failed = yield* Effect.promise(
            async () =>
              await until(
                () => heardByExtension().some((m) => m.id === "call" && m.error !== undefined),
                10_000,
              ),
          )
          expect(failed).toBe(true)
          yield* Effect.sleep("300 millis")

          // The next core: nothing goes before its session initializes; then the lost read is
          // asked again and the held ask sent, the call never again.
          const b = yield* host.connect
          const onB: ToCore[] = []
          yield* Effect.forkScoped(
            Stream.runForEach(b.receive, (m) => Effect.sync(() => onB.push(m))),
          )
          yield* Effect.sleep("300 millis")
          expect(asked(onB)).toEqual([])
          b.send({
            t: "rpc",
            extension: "asker",
            run,
            message: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
          })
          b.send({
            t: "rpc",
            extension: "asker",
            run,
            message: { jsonrpc: "2.0", method: "notifications/initialized" },
          })
          yield* Effect.promise(async () => await until(() => asked(onB).length >= 2, 10_000))
          expect(
            asked(onB)
              .map(String)
              .toSorted((x, y) => x.localeCompare(y)),
          ).toEqual(["list", "token"])

          // Answered: asked no more on a later session.
          b.send({
            t: "rpc",
            extension: "asker",
            run,
            message: { jsonrpc: "2.0", id: "list", result: { accounts: [] } },
          })
          b.send({
            t: "rpc",
            extension: "asker",
            run,
            message: { jsonrpc: "2.0", id: "token", result: { token: "t" } },
          })
          yield* Effect.sleep("200 millis")
          b.send({
            t: "rpc",
            extension: "asker",
            run,
            message: { jsonrpc: "2.0", id: 2, method: "initialize", params: {} },
          })
          b.send({
            t: "rpc",
            extension: "asker",
            run,
            message: { jsonrpc: "2.0", method: "notifications/initialized" },
          })
          yield* Effect.sleep("300 millis")
          expect(asked(onB).length).toBe(2)
        }),
      ),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)
