import { expect, test } from "bun:test"

import { caffeinate, keepAwake } from "./awake.ts"

test("one hold however often it's said, let go once off", () => {
  let started = 0
  let released = 0
  const held = keepAwake(() => {
    started += 1
    return {
      release: () => {
        released += 1
      },
    }
  })
  held.set(true)
  held.set(true)
  expect([started, released, held.on]).toEqual([1, 0, true])
  held.set(false)
  held.set(false)
  expect([started, released, held.on]).toEqual([1, 1, false])
})

const assertions = () => Bun.spawnSync(["pmset", "-g", "assertions"]).stdout.toString()

test.skipIf(process.platform !== "darwin")(
  "on a Mac: PreventUserIdleSystemSleep while held, gone after",
  async () => {
    const hold = caffeinate(process.pid)
    expect(hold).not.toBeNull()
    await Bun.sleep(300)
    const mine = /pid \d+\(caffeinate\).*PreventUserIdleSystemSleep/u
    const before = assertions()
      .split("\n")
      .filter((l) => mine.test(l)).length
    hold?.release()
    await Bun.sleep(300)
    const after = assertions()
      .split("\n")
      .filter((l) => mine.test(l)).length
    expect(before - after).toBe(1)
  },
)
