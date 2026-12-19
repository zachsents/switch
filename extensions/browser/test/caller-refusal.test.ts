// What the caller asked wrong (a pick naming several of the browser's suggestions, Dec 12's
// 6133cb9479e375e3) comes back as a refusal listing the options, never an error filed against the
// extension; the autofill helper failing on its own stays an error.
import { expect, test } from "bun:test"
import { Rejected } from "switch-ext-kit"

import { helperFailure } from "../src/autofill.ts"
import { source } from "../src/autofill-source.ts"
import { act } from "../src/ops.ts"
import { CallerError } from "../src/caller-error.ts"
import { Session } from "../src/session.ts"
import { Tab } from "../src/tab.ts"

const AMBIGUOUS =
  'More than one of the browser\'s suggestions match "Password for alex"; it offers: Password for alex@example.com; Password for alex@example.com.au'

test("the helper's caller-flagged failure is the caller's; the rest is the helper failing", () => {
  expect(helperFailure({ error: AMBIGUOUS, caller: true }, 1)).toBeInstanceOf(CallerError)
  const own = helperFailure({ error: "The browser didn't take the suggestion" }, 1)
  expect(own).not.toBeInstanceOf(CallerError)
  expect(helperFailure({}, 3).message).toBe("autofill exited 3")
})

/** A tab whose debugger fails every command with `broken`. */
const failingWith = (broken: Error) => {
  const s = new Session("t")
  s.opened = true
  const tab = new Tab(s)
  tab.cdp = async () => await Promise.reject(broken)
  tab.settle = async () => {
    /* settled */
  }
  return tab
}
const decide = async () => await Promise.reject(new Error("no model here"))
const failing = async (tab: Tab, args: Record<string, unknown>): Promise<unknown> => {
  try {
    await act(tab, args, decide)
  } catch (error) {
    return error
  }
  throw new Error("it didn't fail")
}

test("a caller's mistake under a step is a refusal that lists the options", async () => {
  const error = await failing(failingWith(new CallerError(AMBIGUOUS)), {
    steps: [{ op: "js", code: "1" }],
  })
  expect(error).toBeInstanceOf(Rejected)
  if (error instanceof Rejected) {
    expect(error.check).toBe(true)
    expect(error.reason).toContain("it offers: Password for alex@example.com;")
  }
})

test("a caller's mistake in a lone op is a refusal too", async () => {
  const error = await failing(failingWith(new CallerError(AMBIGUOUS)), { op: "js", code: "1" })
  expect(error).toBeInstanceOf(Rejected)
})

/** A tab whose page script answers every call with `answer`. */
const answering = (answer: Record<string, unknown>) => {
  const s = new Session("t")
  s.opened = true
  const tab = new Tab(s)
  tab.pageJson = async () => await Promise.resolve(answer)
  tab.settle = async () => {
    /* settled */
  }
  return tab
}

const NOT_FILLABLE =
  "element 330 (textbox) isn't something set fills: click it, or type into a field"

test("set on an element it can't fill is a refusal with how to fix it, in a step or alone", async () => {
  const tab = answering({ refused: NOT_FILLABLE })
  for (const args of [
    { op: "set", element: 330, value: "x" },
    { steps: [{ op: "set", element: 330, value: "x" }] },
  ]) {
    const error = await failing(tab, args)
    expect(error).toBeInstanceOf(Rejected)
    if (error instanceof Rejected) {
      expect(error.check).toBe(true)
      expect(error.reason).toContain(NOT_FILLABLE)
    }
  }
})

test("type into an element that isn't a text field is a refusal too", async () => {
  const tab = answering({ editable: false, line: "[7] button Save" })
  const error = await failing(tab, { op: "type", element: 7, text: "x" })
  expect(error).toBeInstanceOf(Rejected)
})

test("a page script failing under set stays an error", async () => {
  const tab = answering({})
  tab.pageJson = async () => await Promise.reject(new Error("the page script failed"))
  const error = await failing(tab, { op: "set", element: 330, value: "x" })
  expect(error).not.toBeInstanceOf(Rejected)
})

const NOTHING_OFFERED =
  "The browser offered nothing for that field: click into the field itself first"

test("the browser offering nothing for a field is flagged the caller's in the helper, and says what to do", () => {
  const at = source.indexOf("The browser offered nothing for that field")
  expect(at).toBeGreaterThan(0)
  expect(source.slice(Math.max(0, at - 40), at)).toContain("refuse(")
  expect(source.slice(at, at + 400)).toContain("fill_secret")
  // Its answer comes back flagged, so it's a caller's error; the helper's own failures aren't.
  expect(helperFailure({ error: NOTHING_OFFERED, caller: true }, 1)).toBeInstanceOf(CallerError)
  expect(
    helperFailure({ error: "Accessibility is off for the app this runs under" }, 1),
  ).not.toBeInstanceOf(CallerError)
})

test("nothing offered for a field in a step is a refusal that keeps what was done before it", async () => {
  const tab = failingWith(new Error("unused"))
  tab.cdp = async (method: string) =>
    method === "Runtime.evaluate" || method === "Page.getNavigationHistory"
      ? await Promise.reject(new CallerError(NOTHING_OFFERED))
      : await Promise.resolve({})
  const error = await failing(tab, { steps: [{ op: "console" }, { op: "js", code: "1" }] })
  expect(error).toBeInstanceOf(Rejected)
  if (error instanceof Rejected) {
    expect(error.check).toBe(true)
    expect(error.reason).toContain("Step 2 (js) failed: The browser offered nothing for that field")
    expect(error.reason).toContain("Done before it:\n1. No console messages")
  }
})
