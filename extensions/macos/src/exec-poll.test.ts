// An exec's loop that sleeps is refused on every Mac, as the core's hook refuses one in a Bash
// command: on Dec 19 a task ran this one on a Mac through exec, past the hook.
import { expect, test } from "bun:test"
import { SLEEP_LOOP } from "switch-ext-kit/poll"

import { guardExec } from "./personal.ts"

const refusalOf = (command: string) => {
  try {
    guardExec(command, "/tmp", {}, false)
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

test("an ordinary exec runs as written", () => {
  for (const c of [
    `git status --short`,
    `for f in a b; do echo $f; done`,
    `sleep 1 && echo ok`,
    `grep -n sleep scripts/ship.sh`,
  ]) {
    expect(guardExec(c, "/tmp", {}, false)).toBe(c)
  }
})
