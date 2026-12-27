// What the iPhone app says of how it runs, the core takes: a kind it didn't know it would refuse, and
// the app would drop.
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { Schema } from "effect"

import { ClientPerf } from "./reports.ts"

const app = path.join(import.meta.dir, "../../../apps/iphone/Switchboard/Core")

test("every kind of report the phone sends is one the core takes", () => {
  const sent = ["Perf.swift", "Net.swift"]
    .flatMap((f) => [
      ...readFileSync(path.join(app, f), "utf-8").matchAll(/\bemit\("(?<kind>[a-z]+)"/gu),
    ])
    .flatMap((m) => m.groups?.kind ?? [])
  expect(sent).toContain("net")
  const takes = Schema.is(ClientPerf.payload)
  const report = { client: "iphone", device: "d", build: "1", at: 1, data: {} }
  expect(sent.filter((kind) => !takes({ ...report, kind }))).toEqual([])
})
