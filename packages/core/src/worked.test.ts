// Which turns' commands are at work, by the CPU they use (worked.ts).
import { expect, test } from "bun:test"

import { processesOf, workedIn, workers } from "./worked.ts"

const turns = new Map([
  [10, "task-suite"],
  [20, "task-hung"],
  [30, "task-idle"],
])

test("a turn's commands at work are named; hung ones, and its own program, aren't", () => {
  const before = processesOf(`
    1     0   9:00.00
    10    1   1:00.00
    11   10   0:00.01
    12   11   2:10.50
    20    1   1:00.00
    21   20   0:03.00
    30    1   1:00.00
    40    1  1-02:00:00`)
  const now = processesOf(`
    1     0   9:30.00
    10    1   1:00.10
    11   10   0:00.01
    12   11   2:11.20
    13   12   0:00.40
    20    1   1:30.00
    21   20   0:03.10
    30    1   1:00.00
    40    1  1-02:01:00`)
  expect(before.get(40)?.cpu).toBe(93_600)
  expect(workedIn(before, now, turns)).toEqual(["task-suite"])
})

test("a real command that computes is at work, one that sleeps isn't", async () => {
  const busy = Bun.spawn(["sh", "-c", "sh -c 'while :; do :; done' & wait"])
  const still = Bun.spawn(["sh", "-c", "sleep 60 & wait"])
  try {
    const look = workers()
    const works = new Map([
      [busy.pid, "busy"],
      [still.pid, "still"],
    ])
    expect(await look(works)).toEqual([])
    await Bun.sleep(6000)
    expect(await look(works)).toEqual(["busy"])
  } finally {
    Bun.spawnSync(["pkill", "-P", `${busy.pid},${still.pid}`])
    busy.kill()
    still.kill()
  }
}, 30_000)
