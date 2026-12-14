import { expect, test } from "bun:test"

import { codexRpc } from "./codex.ts"

test("Codex receives valid scalar strings, preserving pairs and literal escapes", async () => {
  const lines: string[] = []
  const rpc = codexRpc({
    write: (line) => {
      lines.push(line)
    },
    kill: () => {
      throw new Error("unexpected close")
    },
  })
  const half = "🌲".slice(0, 1)
  const started = rpc.beginRequest({ input: [{ text: `🌲${half}...\\ud800` }] })
  expect(lines).toEqual([
    `${JSON.stringify({
      id: 1,
      method: "turn/start",
      params: { input: [{ text: "🌲�...\\ud800" }] },
    })}\n`,
  ])
  rpc.answer(1, { result: "ok" })
  expect(await started).toEqual({ result: "ok" })
})

test("a swallowed turn/start fails once and a late reply cannot revive the connection", async () => {
  let kills = 0
  const lines: string[] = []
  const rpc = codexRpc(
    {
      write: (line) => {
        lines.push(line)
      },
      kill: () => {
        kills += 1
      },
    },
    1,
  )
  const reply = await rpc.beginRequest({})
  expect(reply.error).toBeDefined()
  rpc.answer(1, { result: "late" })
  expect(await rpc.beginRequest({})).toEqual(reply)
  expect(lines).toHaveLength(1)
  expect(kills).toBe(1)
})
