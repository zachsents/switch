import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { isJson } from "switch-ext-kit"
import type { Json } from "switch-ext-kit"
import { Effect, Stream } from "effect"
import { makeHost } from "./host"
import { startOf } from "./kept-runs"
import type { Spec, ToCore } from "./link.ts"

/** An MCP server at its simplest: answers `whoami` with its pid, and follows once initialized. */
const SERVER = `
for await (const line of console) {
  const m = JSON.parse(line)
  if (m.id !== undefined && m.method === "whoami") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { pid: process.pid } }) + "\\n")
  }
  if (m.method === "notifications/initialized" && process.env.FOLLOW === "1") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: "f1", method: "switch/follow", params: { types: ["texts.message"] } }) + "\\n")
  }
}
`

/** What the extension said to the core over the host. */
const said = (heard: readonly ToCore[]) =>
  heard.flatMap((m) => (m.t === "rpc" && isJson(m.message) ? [m.message] : []))

const runOf = (heard: readonly ToCore[]) => {
  for (const m of heard) {
    if (m.t === "up") {
      return m.run
    }
  }
  return 0
}

const pidIn = (messages: readonly Json[], id: number) => {
  const answer = messages.find((m) => m.id === id)
  const result = answer !== undefined && isJson(answer.result) ? answer.result : null
  return typeof result?.pid === "number" ? result.pid : 0
}

const until = async (check: () => boolean, ms: number): Promise<boolean> =>
  await (check() || (ms > 0 && (await Bun.sleep(50), until(check, ms - 50))))

/** A host on `dir`: initializes the run it says up, asks it who it is, and leaves for a swap or not. */
const hostOn = (dir: string, id: number, swap: boolean, want?: Spec) =>
  Effect.scoped(
    Effect.gen(function* hosting() {
      const host = yield* makeHost({
        dir,
        machine: "test",
        os: "macos",
        provides: [],
        core: "http://127.0.0.1:9",
      })
      const link = yield* host.connect
      const heard: ToCore[] = []
      yield* Effect.forkScoped(
        Stream.runForEach(link.receive, (m) =>
          Effect.sync(() => {
            heard.push(m)
          }),
        ),
      )
      if (want !== undefined) {
        link.send({ t: "want", extensions: [want] })
      }
      yield* Effect.promise(async () => await until(() => runOf(heard) !== 0, 10_000))
      const run = runOf(heard)
      const rpc = (message: Json) => {
        link.send({ t: "rpc", extension: "echo", run, message })
      }
      rpc({ jsonrpc: "2.0", method: "notifications/initialized" })
      rpc({ jsonrpc: "2.0", id, method: "whoami" })
      yield* Effect.promise(async () => await until(() => pidIn(said(heard), id) !== 0, 10_000))
      if (swap) {
        host.leave()
      }
      const messages = said(heard)
      return {
        run,
        pid: pidIn(messages, id),
        follows: messages.filter((m) => m.method === "switch/follow"),
      }
    }),
  )

test.skipIf(process.platform !== "darwin")(
  "an extension runs on through its host's release swap, and the next host speaks to the same run",
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "host-swap-"))
    const script = path.join(dir, "server.ts")
    writeFileSync(script, SERVER)
    const spec: Spec = { name: "echo", command: [process.execPath, script], env: { FOLLOW: "1" } }
    let pid = 0
    let started = ""
    try {
      // The first host runs it, and leaves for a swap: it runs on.
      const first = await Effect.runPromise(hostOn(dir, 1, true, spec))
      ;({ pid } = first)
      started = startOf(pid)
      expect(pid).toBeGreaterThan(0)
      expect(started).not.toBe("")
      expect(first.follows.length).toBe(1)

      // The next host, from the list the first kept: the same run, answering; the follows it
      // took up said again for the new session. It doesn't leave for a swap: its end stops the run.
      const next = await Effect.runPromise(hostOn(dir, 2, false))
      expect(next.run).toBe(first.run)
      expect(next.pid).toBe(pid)
      expect(
        next.follows.find((m) => typeof m.id === "string" && m.id.startsWith("host:"))?.params,
      ).toEqual({ types: ["texts.message"] })
      expect(await until(() => startOf(pid) !== started, 15_000)).toBe(true)
    } finally {
      if (pid > 0 && started !== "" && startOf(pid) === started) {
        process.kill(-pid, "SIGKILL")
      }
      rmSync(dir, { recursive: true, force: true })
    }
  },
  60_000,
)

/** The same in Python, as many extensions are, answering with a line far past a pipe's 64 KB. */
const SERVER_PY = `
import json, os, sys
out = os.fdopen(os.dup(1), "w", buffering=1)
for line in sys.stdin:
    m = json.loads(line)
    if m.get("method") == "whoami":
        out.write(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": {"pid": os.getpid(), "pad": "x" * 300000}}) + "\\n")
`

test.skipIf(process.platform !== "darwin" || Bun.which("python3") === null)(
  "a Python extension's big answers reach its host, before a release swap and after it",
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "host-swap-py-"))
    const script = path.join(dir, "server.py")
    writeFileSync(script, SERVER_PY)
    const python = Bun.which("python3") ?? "python3"
    const spec: Spec = { name: "echo", command: [python, "-I", script], env: {} }
    let pid = 0
    let started = ""
    try {
      const first = await Effect.runPromise(hostOn(dir, 1, true, spec))
      ;({ pid } = first)
      started = startOf(pid)
      expect(pid).toBeGreaterThan(0)

      const next = await Effect.runPromise(hostOn(dir, 2, false))
      expect(next.run).toBe(first.run)
      expect(next.pid).toBe(pid)
      expect(await until(() => startOf(pid) !== started, 15_000)).toBe(true)
    } finally {
      if (pid > 0 && started !== "" && startOf(pid) === started) {
        process.kill(-pid, "SIGKILL")
      }
      rmSync(dir, { recursive: true, force: true })
    }
  },
  60_000,
)
