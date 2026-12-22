// What an extension asked of the core outlives its host's release swap. On Dec 22 a deploy swapped
// the core and a Mac's host together while an extension waited for a connection's token: the host
// that held the request left, the next took the run up knowing nothing of it, and it sat unanswered
// until its asker gave up a minute later.
import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Scope, Exit, Stream } from "effect"

import { makeHost } from "./host.ts"
import type { HostShape } from "./host.ts"
import type { ToCore } from "./link.ts"

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true })
  }
})

/** Asks for a token and a call once a session has it, a second call when told, and notes each answer. */
const EXTENSION = `
import { appendFileSync } from "node:fs"
const say = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n")
let asked = false
let rest = ""
for await (const chunk of Bun.stdin.stream()) {
  const lines = (rest + new TextDecoder().decode(chunk)).split("\\n")
  rest = lines.pop()
  for (const line of lines) {
    const m = JSON.parse(line)
    if (m.method === "initialize" || m.method === "ping") say({ id: m.id, result: {} })
    if (m.method === "notifications/initialized" && !asked) {
      asked = true
      say({ id: 1, method: "connections/token", params: { provider: "google" } })
      say({ id: 2, method: "switch/call", params: { name: "x_send" } })
    }
    if (m.method === "test/ask") say({ id: 3, method: "switch/call", params: { name: "x_later" } })
    if (m.method === undefined) appendFileSync("answers", JSON.stringify(m) + "\\n")
  }
}
`

const NAME = "asker"

/** Until `is`, for ten seconds. */
const until = async (is: () => boolean, tries = 500): Promise<void> => {
  if (is()) {
    return
  }
  if (tries === 0) {
    throw new Error("It never came")
  }
  await Bun.sleep(20)
  await until(is, tries - 1)
}

/** A host on `dir`, and a link of the core's to it at a time. */
const hostOn = async (dir: string) => {
  const scope = await Effect.runPromise(Scope.make())
  const host: HostShape = await Effect.runPromise(
    makeHost({
      dir,
      machine: "m",
      os: "darwin",
      provides: [],
      core: "http://127.0.0.1:1",
    }).pipe(Effect.provideService(Scope.Scope, scope)),
  )
  const link = async () => {
    const held = await Effect.runPromise(Scope.make())
    const session = await Effect.runPromise(
      host.connect.pipe(Effect.provideService(Scope.Scope, held)),
    )
    const heard: ToCore[] = []
    Effect.runFork(
      session.receive.pipe(
        Stream.runForEach((m) =>
          Effect.sync(() => {
            heard.push(m)
          }),
        ),
      ),
    )
    const run = () => heard.findLast((m) => m.t === "up")?.run
    const tell = (message: Record<string, unknown>) => {
      session.send({ t: "rpc", extension: NAME, run: run() ?? 0, message })
    }
    return {
      send: session.send,
      run,
      tell,
      /** The run's own requests the core has heard, by id. */
      asked: () =>
        heard.flatMap((m) =>
          m.t === "rpc" && m.message.method !== undefined && m.message.id !== undefined
            ? [m.message.id]
            : [],
        ),
      /** The core's session with the run. */
      open: async () => {
        await until(() => run() !== undefined)
        tell({ jsonrpc: "2.0", id: "init", method: "initialize" })
        tell({ jsonrpc: "2.0", method: "notifications/initialized" })
      },
      drop: async () => {
        await Effect.runPromise(Scope.close(held, Exit.void))
      },
    }
  }
  return {
    link,
    leave: host.leave,
    close: async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void))
    },
  }
}

// Runs outlive their host on a Mac alone (kept-runs.ts).
test.skipIf(process.platform !== "darwin")(
  "a request the core never answered is asked by the next host; one that may have gone through isn't",
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "asks-swap-"))
    dirs.push(dir)
    const script = path.join(dir, "asker.mjs")
    writeFileSync(script, EXTENSION)
    const spec = { name: NAME, command: [process.execPath, script] }
    const answers = () => {
      const file = path.join(dir, "extensions", NAME, "answers")
      return existsSync(file) ? readFileSync(file, "utf-8") : ""
    }

    const first = await hostOn(dir)
    const before = await first.link()
    before.send({ t: "want", extensions: [spec] })
    await before.open()
    await until(() => before.asked().includes(1) && before.asked().includes(2))
    const run = before.run()

    // The deploy: the core goes with neither answered, and the host leaves for its release.
    await before.drop()
    // Asked once no link is there: it never went to a core, so it's safe to ask whatever it does.
    before.tell({ jsonrpc: "2.0", method: "test/ask" })
    await Bun.sleep(300)
    first.leave()
    await first.close()
    const record = path.join(dir, "host", "kept", `${NAME}.json`)
    expect(readFileSync(record, "utf-8")).toContain("connections/token")
    expect(readFileSync(record, "utf-8")).toContain("x_later")
    expect(statSync(record).mode % 0o1000).toBe(0o600)

    const second = await hostOn(dir)
    const after = await second.link()
    try {
      await after.open()
      expect(after.run()).toBe(run)
      await until(() => after.asked().includes(1) && after.asked().includes(3))
      after.tell({ jsonrpc: "2.0", id: 1, result: { token: "t" } })
      await until(() => answers().includes('"token":"t"'))
      // The call may have gone through: failed as its core went, and never made again.
      expect(answers()).toContain("it may have gone through")
      expect(after.asked()).toHaveLength(2)
      // Taken up once: a host after this one finds nothing to ask again.
      expect(readFileSync(record, "utf-8")).not.toContain("connections/token")
    } finally {
      await after.drop()
      await second.close()
    }
  },
  30_000,
)
