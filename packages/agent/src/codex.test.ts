import { expect, test } from "bun:test"

import { codexRpc, usageMeter } from "./codex.ts"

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

/** A Codex that takes every line and answers none by itself. */
const silent = () => {
  const lines: string[] = []
  const signals: (string | undefined)[] = []
  const rpc = codexRpc(
    {
      write: (line) => {
        lines.push(line)
      },
      kill: (signal) => {
        signals.push(signal)
      },
    },
    20,
    20,
  )
  return { rpc, lines, signals }
}

test("a swallowed turn/start fails once and a late reply cannot revive the connection", async () => {
  const { rpc, lines, signals } = silent()
  const reply = await rpc.beginRequest({})
  expect(reply.error).toBeDefined()
  rpc.answer(1, { result: "late" })
  expect(await rpc.beginRequest({})).toEqual(reply)
  expect(lines).toHaveLength(1)
  expect(signals).toEqual(["SIGKILL"])
})

test("a steer unanswered ends a Codex that no longer speaks, not one that does", async () => {
  const gone = silent()
  const lost = await gone.rpc.steer({})
  expect(lost.error).toBeDefined()
  expect(gone.signals).toEqual(["SIGKILL"])

  const busy = silent()
  const steered = busy.rpc.steer({})
  await Bun.sleep(30)
  expect(busy.lines[1]).toContain("thread/loaded/list")
  busy.rpc.answer(2, { id: 2, result: { data: [] } })
  await Bun.sleep(60)
  busy.rpc.answer(1, { id: 1, result: { turnId: "turn" } })
  expect(await steered).toEqual({ id: 1, result: { turnId: "turn" } })
  expect(busy.signals).toEqual([])
})

test("a resumed thread's turns count only their own usage, not the thread's life before", () => {
  const meter = usageMeter()
  const call = { input: 80_000, cached: 70_000, output: 500 }
  // Resumed: the thread had 45M in before this connection; the turn makes two calls.
  meter.update({ input: 45_080_000, cached: 44_070_000, output: 60_500 }, call, false)
  meter.update({ input: 45_160_000, cached: 44_140_000, output: 61_000 }, call, false)
  expect(meter.take()).toEqual({ input: 160_000, cached: 140_000, output: 1000 })
  meter.update({ input: 45_240_000, cached: 44_210_000, output: 61_500 }, call, false)
  expect(meter.take()).toEqual(call)
  expect(meter.take()).toEqual({ input: 0, cached: 0, output: 0 })
})

test("totals sent between turns are where the next turn starts", () => {
  const meter = usageMeter()
  meter.update({ input: 1000, cached: 500, output: 10 }, { input: 1, cached: 1, output: 1 }, true)
  meter.update(
    { input: 1300, cached: 700, output: 30 },
    { input: 300, cached: 200, output: 20 },
    false,
  )
  expect(meter.take()).toEqual({ input: 300, cached: 200, output: 20 })
})
