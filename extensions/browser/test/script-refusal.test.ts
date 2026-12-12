// Dec 11: a caller's js step threw on Spotify's login page (reading 'value' of null), and the browser
// extension filed it as its own error (7f3fe7340d4a540a), counting toward its failing. The caller's
// script throwing is its mistake: a refusal (`check`), with the step and what came before it. The
// extension failing (the relay lost, the debugger gone) stays an error.
import { expect, test } from "bun:test"
import { Rejected } from "switch-ext-kit"

import type { Json } from "../src/chrome.ts"
import { act } from "../src/ops.ts"
import { Tab } from "../src/tab.ts"
import { Session } from "../src/session.ts"

/** A tab whose debugger answers `reply` to every command, or fails with `broken`. */
const tabAnswering = (reply: Json, broken?: Error) => {
  const s = new Session("t")
  s.opened = true
  const tab = new Tab(s)
  tab.cdp = async () => await (broken ? Promise.reject(broken) : Promise.resolve(reply))
  tab.settle = async () => {
    /* settled */
  }
  return tab
}

const threw = {
  exceptionDetails: {
    text: "Uncaught",
    exception: {
      description:
        "TypeError: Cannot read properties of null (reading 'value')\n    at <anonymous>:1:30",
    },
  },
}
const decide = async () => await Promise.reject(new Error("no model here"))

/** What `act` failed with. */
const failing = async (tab: Tab, args: Json): Promise<Error> => {
  try {
    await act(tab, args, decide)
  } catch (error) {
    if (error instanceof Error) {
      return error
    }
  }
  throw new Error("it didn't fail with an Error")
}

/** `error` as a refusal, else the test fails. */
const refused = (error: Error) => {
  if (!(error instanceof Rejected)) {
    throw new TypeError(`not a refusal: ${error.message}`)
  }
  return error
}

test("the caller's js step throwing is a refusal, with the step", async () => {
  const error = await failing(tabAnswering(threw), {
    steps: [
      { op: "wait", seconds: 0 },
      { op: "js", code: "document.querySelector('#x').value" },
    ],
  })
  const { check, reason } = refused(error)
  expect(check).toBe(true)
  expect(reason).toContain(
    "Step 2 (js) failed: TypeError: Cannot read properties of null (reading 'value')",
  )
  expect(reason).toContain("Done before it:\n1.")
})

test("a lone js op throwing is a refusal too", async () => {
  const error = await failing(tabAnswering(threw), { op: "js", code: "null.value" })
  expect(refused(error).check).toBe(true)
})

test("the extension failing under the step stays an error", async () => {
  const error = await failing(tabAnswering({}, new Error("the relay is gone")), {
    steps: [{ op: "js", code: "1" }],
  })
  expect(error).not.toBeInstanceOf(Rejected)
  expect(error.message).toContain("Step 1 (js) failed: the relay is gone")
})
