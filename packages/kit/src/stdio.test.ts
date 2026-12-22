// Dec 22: an extension's process went on for seconds after its stdin closed, its loop partway through
// calls no one would hear the end of. Its host gives it 2 s to end before asking, and one stop of the
// core in four waited them out.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

/** An extension partway through a request, with an event sent and something to save as it closes. */
const HELD = `
import { Effect, Layer, Schema } from "effect"
import { AppEvents, defineApp, defineEvent, serveStdio } from "./index.ts"

process.chdir(process.env.FOLDER)
const Seen = defineEvent("held.seen", 1, Schema.Struct({ n: Schema.Finite }))
const working = Layer.effectDiscard(
  Effect.gen(function* () {
    const events = yield* AppEvents
    yield* events.emit(Seen.make({ n: 1 }))
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        await Bun.sleep(50)
        await Bun.write("saved", "")
      }),
    )
    yield* Effect.forkScoped(Effect.promise(async () => await fetch(process.env.ASKED)))
  }),
)
await serveStdio(defineApp({ name: "held", version: "1", tools: [], events: [Seen] }), working)
`

test("its process ends as its stdin closes, whatever it's partway through, what it keeps saved", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "kit-stdio-"))
  const asked = Promise.withResolvers<boolean>()
  const answer = Promise.withResolvers<Response>()
  const slow = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: async () => {
      asked.resolve(true)
      return await answer.promise
    },
  })
  const extension = Bun.spawn([process.execPath, "-e", HELD], {
    cwd: import.meta.dir,
    env: { ...process.env, FOLDER: folder, ASKED: slow.url.href },
    stdin: "pipe",
    stdout: "ignore",
    stderr: "inherit",
  })
  try {
    await asked.promise
    await extension.stdin.end()
    const ended = await Promise.race([
      extension.exited,
      Bun.sleep(3000).then(() => "still running 3 s on"),
    ])
    expect(ended).toBe(0)
    expect(existsSync(path.join(folder, "saved"))).toBe(true)
    const outbox = new Database(path.join(folder, "events.db"), { readonly: true })
    expect(outbox.query("SELECT name FROM outbox").all()).toEqual([{ name: "held.seen" }])
    outbox.close()
  } finally {
    extension.kill("SIGKILL")
    answer.resolve(new Response(""))
    await slow.stop(true)
    rmSync(folder, { recursive: true, force: true })
  }
}, 15_000)
