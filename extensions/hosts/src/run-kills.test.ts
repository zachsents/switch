// A job that kills by name is refused before it starts, as a turn's Bash command is: on Dec 21 a
// task's `pkill -x cat` ended every `cat` on a Mac, those its host reads the extensions through too.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport } from "@modelcontextprotocol/server"
import { AppEvents, Models, REFUSED, serve } from "switch-ext-kit"
import { Effect, Layer } from "effect"

import { hostsApp } from "./app.ts"

const dir = mkdtempSync(path.join(tmpdir(), "run-kills-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** What `run` answers. Nothing here starts: what isn't refused has a folder that isn't there. */
const ran = async (command: string, cwd = "/nonexistent/switch") =>
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* calling() {
        const [near, far] = InMemoryTransport.createLinkedPair()
        yield* serve(hostsApp, far)
        const client = new Client({ name: "switch", version: "1" })
        yield* Effect.promise(async () => {
          await client.connect(near)
        })
        const answer = yield* Effect.promise(
          async () =>
            await client.callTool({ name: "run", arguments: { name: "probe", command, cwd } }),
        )
        return { refused: answer._meta?.[REFUSED] === true, said: JSON.stringify(answer.content) }
      }),
    ).pipe(Effect.provide(Layer.merge(Layer.fresh(AppEvents.layer(hostsApp)), Models.layer))),
  )

test("a job that kills by name is refused, by its words or in a script it runs", async () => {
  for (const command of [`pkill -x nosuch`, `sleep 9; kill $(pgrep -f nosuch)`]) {
    const { refused, said } = await ran(command)
    expect([command, refused]).toEqual([command, true])
    expect(said).toContain("it stops whatever matches")
  }
  writeFileSync(path.join(dir, "stop.sh"), "#!/bin/sh\nkillall nosuch\n")
  expect((await ran("sh stop.sh", dir)).said).toContain("a `killall` by name, in stop.sh")
})

test("one that ends its own by pid, or lists, isn't", async () => {
  for (const command of [
    `node x.ts & P=$!; sleep 9; pkill -P $P; kill $P`,
    `while pgrep -f nosuch >/dev/null; do sleep 5; done; echo done`,
  ]) {
    const { refused, said } = await ran(command)
    expect([command, refused]).toEqual([command, false])
    expect(said).toContain("no such folder")
  }
})
