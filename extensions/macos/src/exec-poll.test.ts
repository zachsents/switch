// An exec's loop that sleeps, or kill by name, is refused on every Mac, as the core's hook refuses
// one in a Bash command: on Dec 19 a task ran the first loop here on a Mac through exec, past it.
import { expect, test } from "bun:test"
import { killRefusal } from "./kills.ts"
import { SLEEP_LOOP } from "./poll.ts"

import { guardExec } from "./personal.ts"

const refusalOf = (command: string, input = {}) => {
  try {
    guardExec(command, "/tmp", input, false)
    return null
  } catch (error) {
    return (error as { reason?: string }).reason ?? String(error)
  }
}

test("an exec that polls with a sleep loop is refused with the hook's message", () => {
  expect(refusalOf(`for i in $(seq 1 60); do test -f /tmp/x && break; sleep 0.2; done`)).toBe(
    SLEEP_LOOP,
  )
  expect(refusalOf(`ssh host 'until test -f x; do sleep 5; done'`)).toBe(SLEEP_LOOP)
})

test("an exec that kills by name is refused with the hook's message, whoever asked", () => {
  const pkill = killRefusal("a `pkill` by name")
  expect(refusalOf(`pkill -x cat`)).toBe(pkill)
  expect(refusalOf(`ssh host 'pkill -f server'`)).toBe(pkill)
  expect(refusalOf(`pkill -x cat`, { person_asked: "stop that server, please" })).toBe(pkill)
  expect(refusalOf(`for p in $(pgrep -f server); do kill $p; done`)).toContain("Refused: ")
})

test("an ordinary exec runs as written", () => {
  for (const c of [
    `git status --short`,
    `for f in a b; do echo $f; done`,
    `sleep 1 && echo ok`,
    `grep -n sleep scripts/ship.sh`,
    `kill 1234; pgrep -fl server`,
    `pkill -P 1234; kill 1234`,
    `grep -n "pkill -f" scripts/ship.sh`,
  ]) {
    expect(guardExec(c, "/tmp", {}, false)).toBe(c)
  }
})
