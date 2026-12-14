// The extension as Switch runs it, over fake apps in a folder of their own: Images as a build
// names it, People as a release does (`Switch People.app`), the other five not installed, and no
// Tasks, Recorder or Printers, which it doesn't serve.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { isJson } from "switch-ext-kit"
import type { Json } from "switch-ext-kit"

import { lines, parse } from "../src/child.ts"

const root = path.join(import.meta.dir, "..")
const apps = mkdtempSync(path.join(tmpdir(), "switch-apps-"))
const fake = path.join(import.meta.dir, "fake-app.ts")

for (const [bundle, prefix] of [
  ["Images", "images"],
  ["Switch People", "people"],
  ["Tasks", "tasks"],
  ["Switch Printers", "printers"],
] as const) {
  const macos = path.join(apps, `${bundle}.app`, "Contents", "MacOS")
  mkdirSync(macos, { recursive: true })
  const binary = path.join(macos, prefix)
  writeFileSync(binary, `#!/bin/sh\nFAKE_APP=${prefix} exec bun ${JSON.stringify(fake)}\n`)
  chmodSync(binary, 0o755)
}

const proc = Bun.spawn(["bun", path.join(root, "src", "main.ts")], {
  stdin: "pipe",
  stdout: "pipe",
  stderr: "ignore",
  env: { ...process.env, SWITCH_APPS_DIR: apps },
})
const waiting = new Map<number, PromiseWithResolvers<Json>>()
/** The first heartbeat's data, once it comes. */
const heartbeat = Promise.withResolvers<Json>()
let next = 1

const field = (m: Json, key: string): Json => {
  const v = m[key]
  return isJson(v) ? v : {}
}

const send = (m: Json) => {
  void proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`)
}

const ask = async (method: string, params: Json = {}): Promise<Json> => {
  const id = next
  next += 1
  const answered = Promise.withResolvers<Json>()
  waiting.set(id, answered)
  send({ id, method, params })
  return field(await answered.promise, "result")
}

beforeAll(() => {
  void lines(proc.stdout, (line) => {
    const m = parse(line)
    if (m === null) {
      return
    }
    const asked = typeof m.id === "number" ? waiting.get(m.id) : undefined
    const params = field(m, "params")
    if (asked && m.method === undefined) {
      asked.resolve(m)
    } else if (params.name === "apps.heartbeat") {
      heartbeat.resolve(field(params, "data"))
    }
  })
})

afterAll(() => {
  proc.kill()
  rmSync(apps, { recursive: true, force: true })
})

test("its heartbeat is healthy with the apps installed, and names no Tasks or Printers", async () => {
  await ask("initialize", { protocolVersion: "2025-06-18" })
  send({ id: 0, method: "events/stream", params: { name: "apps.heartbeat" } })
  const data = await heartbeat.promise
  expect(data.facts).toEqual({ failing: null, apps: 2 })
  expect(data.summary).toBe("Images, People")
})

test("its tools are the installed apps', and they answer", async () => {
  const listed = await ask("tools/list")
  const names = (Array.isArray(listed.tools) ? listed.tools : []).map((t) =>
    isJson(t) ? t.name : null,
  )
  expect(names.map(String).toSorted((a, b) => a.localeCompare(b))).toEqual([
    "images_ping",
    "people_ping",
  ])
  expect(await ask("tools/call", { name: "images_ping", arguments: {} })).toEqual({
    content: [{ type: "text", text: "images pong" }],
  })
  expect(await ask("tools/call", { name: "people_ping", arguments: {} })).toEqual({
    content: [{ type: "text", text: "people pong" }],
  })
  expect(await ask("tools/call", { name: "tasks_ping", arguments: {} })).toMatchObject({
    isError: true,
  })
})

test("an app that exits is started again, and isn't failing", async () => {
  expect(await ask("tools/call", { name: "people_exit", arguments: {} })).toEqual({})
  await Bun.sleep(3000)
  expect(await ask("tools/call", { name: "people_ping", arguments: {} })).toEqual({
    content: [{ type: "text", text: "people pong" }],
  })
}, 10_000)

test("it declares no widget", async () => {
  expect(await ask("resources/list")).toEqual({ resources: [] })
  const manifest: unknown = await Bun.file(path.join(root, "package.json")).json()
  const extension = isJson(manifest) ? field(manifest, "extension") : {}
  expect(extension.name).toBe("apps")
  expect(extension.widgets).toBeUndefined()
})
