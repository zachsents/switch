// Dec 10 and 11: two tasks whose turns ran on a Mac set scripts without a machine, naming their own
// scratch files and `#!/bin/zsh`; the default was the core's own machine, Linux, and both died at
// once there ("cannot open .../shots.sh", "run: not found"). A script now runs where the asking
// work's turns run unless it names another machine.
// Dec 21: a task's kill by name ended every extension on a Mac. Refused in its Bash commands, it's
// refused in a script it sets too, by the run's own words or by a script of the machine's it runs.
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport } from "@modelcontextprotocol/server"
import {
  Brain,
  defineRead,
  EventId,
  MachineReported,
  placementConfig,
  spacesConfig,
} from "@switch/brain"
import { AppEvents, REFUSED, serve } from "switch-ext-kit"
import { Effect, Layer } from "effect"

import { CoreConfig } from "./config.ts"
import type { CoreConfigShape } from "./config.ts"
import { Runtime } from "./runtime.ts"
import type { Vetted } from "./script-vet.ts"
import { defaultMachine, scriptsApp } from "./scripts-app.ts"
import { listScripts, scriptsConfig } from "./scripts.ts"

const KNOWN = ["core-box", "mac-1", "mac-10"]

test("a script set from a turn on another machine runs on that machine", () => {
  expect(defaultMachine("mac-1:claude-main", KNOWN, "core-box")).toBe("mac-1")
  expect(defaultMachine("mac-10:claude-main", KNOWN, "core-box")).toBe("mac-10")
})

test("a turn on the core's own logins, or none known, keeps the core's machine", () => {
  expect(defaultMachine("claude-main", KNOWN, "core-box")).toBe("core-box")
  expect(defaultMachine(null, KNOWN, "core-box")).toBe("core-box")
  expect(defaultMachine("gone-mac:claude-main", KNOWN, "core-box")).toBe("core-box")
})

const runsRead = defineRead("test/scripts-app/runs", (db) => listScripts(db).map((s) => s.run))

/** A core on a machine of its own; the tool reads its name and what it provides. */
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
  hooksUrl: null,
})

/** Sets a script with this run on a Mac whose host vets it so: how it's answered, and what's set. */
const setting = async (run: string, vetted: Vetted | null) => {
  const dir = mkdtempSync(path.join(tmpdir(), "scripts-app-"))
  try {
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* calling() {
          const brain = yield* Brain
          const mac = { machine: "mac-1", os: "macos", provides: ["macos"] }
          yield* brain.ingest([
            { id: EventId.make("mac"), type: MachineReported.type, source: "test", payload: mac },
          ])
          const [near, far] = InMemoryTransport.createLinkedPair()
          yield* serve(scriptsApp, far)
          const client = new Client({ name: "switch", version: "1" })
          yield* Effect.promise(async () => {
            await client.connect(near)
          })
          const answer = yield* Effect.promise(
            async () =>
              await client.callTool({
                name: "set",
                arguments: { name: "dev", purpose: "service", machine: "mac-1", run },
              }),
          )
          return { answer, set: yield* brain.read(runsRead) }
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            AppEvents.layer(scriptsApp),
            Brain.layer({
              path: configIn(dir).brain,
              events: [...spacesConfig.events, ...placementConfig.events, ...scriptsConfig.events],
              projections: [
                ...spacesConfig.projections,
                ...placementConfig.projections,
                ...scriptsConfig.projections,
              ],
              commands: [
                ...spacesConfig.commands,
                ...placementConfig.commands,
                ...scriptsConfig.commands,
              ],
            }),
            Layer.succeed(CoreConfig, configIn(dir)),
            Layer.mock(Runtime, {
              machines: Effect.succeed({ machines: [], installed: [], unplaced: [] }),
              vet: () => Effect.succeed(vetted),
            }),
          ),
        ),
      ),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const FINE = { problems: [], kills: null }

test("a script that kills by name isn't set, told as a Bash command is, its machine heard or not", async () => {
  const run = "vite & sleep 60; pkill -f vite"
  for (const { answer, set } of await Promise.all([setting(run, FINE), setting(run, null)])) {
    expect(answer._meta?.[REFUSED]).toBe(true)
    expect(JSON.stringify(answer.content)).toContain(
      "Refused: a `pkill` by name: it stops whatever",
    )
    expect(set).toEqual([])
  }
})

test("nor is one whose machine finds a kill by name in a script it runs", async () => {
  const kills = "a `pkill` by name, in supervise.sh"
  const { answer, set } = await setting("exec ~/supervise.sh", { problems: [], kills })
  expect(answer._meta?.[REFUSED]).toBe(true)
  expect(JSON.stringify(answer.content)).toContain(`Refused: ${kills}: it stops whatever`)
  expect(set).toEqual([])
})

test("one that ends what it started by pid is set", async () => {
  const run = "vite & P=$!; trap 'pkill -P $$' EXIT; sleep 60; kill $P"
  const { answer, set } = await setting(run, FINE)
  expect(answer.isError).not.toBe(true)
  expect(set).toEqual([run])
})
