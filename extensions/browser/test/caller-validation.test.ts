// What a caller asks wrong of any op (a missing or invalid argument, an element that can't take it,
// no dialog to answer) is a refusal saying how to fix it, in a step or alone, in one place (`failure`
// for act, `failureOf` for every other tool); never an error filed against the extension (Dec 18:
// set, view, drag one message at a time). What the extension's own work throws stays an error.
import { expect, test } from "bun:test"
import { Rejected } from "switch-ext-kit"

import { checkName, site } from "../src/accounts.ts"
import { CallerError } from "../src/caller-error.ts"
import { act } from "../src/ops.ts"
import { Session } from "../src/session.ts"
import { modifierBits, parseKey, Tab } from "../src/tab.ts"

// app.ts reads the machine name as it loads: the same one chrome-errors.test.ts expects.
process.env.SWITCH_MACHINE = "mac-a"
const { failureOf } = await import("../src/caller-error.ts")

/** A tab whose page answers with a point, nothing else. */
const quiet = () => {
  const s = new Session("t")
  s.opened = true
  const tab = new Tab(s)
  tab.pageJson = async () => await Promise.resolve({ x: 5, y: 5, n: 5 })
  tab.page = async () => await Promise.resolve("")
  tab.viewport = async () => await Promise.resolve({ width: 100, height: 100, zoom: 1 })
  tab.cdp = async () => await Promise.resolve({})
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
  return null
}

/** Each op given what it can't take: the words it says to fix it. */
const MISUSE: readonly (readonly [string, Record<string, unknown>, string])[] = [
  ["no op", {}, "Which op?"],
  ["an unknown op", { op: "teleport" }, "No op"],
  ["steps with no list", { op: "steps" }, "needs steps"],
  ["click with no target", { op: "click" }, "Which element?"],
  ["click with a bad button", { op: "click", x: 1, y: 1, button: "side" }, "left, right or middle"],
  ["hover with no target", { op: "hover" }, "Which element?"],
  ["find with no text", { op: "find" }, "find needs text"],
  ["find with a regex that won't parse", { op: "find", text: "/(/" }, "isn't a regex"],
  ["type with no text", { op: "type", element: 3 }, "type needs text"],
  ["set with no value", { op: "set", element: 3 }, "set needs value"],
  ["set on a point", { op: "set", x: 1, y: 1, value: "a" }, "works on an element"],
  ["key with no keys", { op: "key" }, "key needs keys"],
  ["key with an unknown key", { op: "key", keys: "Nonsense" }, "No key"],
  ["scroll in no direction", { op: "scroll", direction: "sideways" }, "No direction"],
  ["drag with no destination", { op: "drag", element: 3 }, "drag needs to"],
  [
    "a screenshot of a region that isn't four numbers",
    { op: "screenshot", region: [1] },
    "region is",
  ],
  ["text of a point", { op: "text", x: 1, y: 1 }, "works on an element"],
  ["value with no target", { op: "value" }, "Which element?"],
  ["navigate with no url", { op: "navigate" }, "navigate needs url"],
  ["js with no code", { op: "js" }, "js needs code"],
  ["upload with no paths", { op: "upload", element: 3 }, "upload needs paths"],
  [
    "upload of a file that isn't there",
    { op: "upload", element: 3, paths: ["/no/such"] },
    "No file",
  ],
  ["dialog with none open", { op: "dialog", accept: true }, "No dialog is open"],
  ["attach to a tab that isn't an id", { op: "attach", tab: "left" }, "attach needs tab"],
  ["fill_secret with no secret", { op: "fill_secret", element: 3 }, "fill_secret needs secret"],
]

test("each op's argument and shape validation is a refusal with how to fix it, alone and in a step", async () => {
  for (const [what, args, words] of MISUSE) {
    for (const given of args.op === "steps" ? [args] : [args, { steps: [args] }]) {
      const error = await failing(quiet(), given)
      expect({ what, refusal: error instanceof Rejected }).toEqual({ what, refusal: true })
      if (error instanceof Rejected) {
        expect(error.check).toBe(true)
        expect(`${what}: ${error.reason}`).toContain(words)
      }
    }
  }
})

test("a response Chrome no longer keeps is the caller's to ask for again", async () => {
  const tab = quiet()
  tab.cdp = async () => await Promise.reject(new Error("No resource with given identifier"))
  expect(await failing(tab, { op: "network", body: "1.1" })).toBeInstanceOf(Rejected)
})

test("a dialog open that the op can't pass is a refusal too", async () => {
  const tab = quiet()
  tab.log.dialog = { type: "alert", message: "Sure?" }
  const error = await failing(tab, { op: "click", x: 1, y: 1 })
  expect(error).toBeInstanceOf(Rejected)
  const bare = await failing(tab, { op: "dialog" })
  expect(bare).toBeInstanceOf(Rejected)
})

test("the plain checks under the ops are the caller's too", () => {
  expect(() => parseKey("cmd+Nonsense")).toThrow(CallerError)
  expect(() => modifierBits("hyper")).toThrow(CallerError)
  expect(() => {
    checkName("Not A Name")
  }).toThrow(CallerError)
  expect(() => site("not a site")).toThrow(CallerError)
})

test("any other tool's caller mistake is a refusal, and its own failure stays an error", () => {
  const refused = failureOf(new CallerError("run needs a goal"))
  expect(refused).toBeInstanceOf(Rejected)
  if (refused instanceof Rejected) {
    expect(refused.check).toBe(true)
    expect(refused.reason).toBe("run needs a goal")
  }
  const already = new Rejected({ reason: "Nothing is held", check: true })
  expect(failureOf(already)).toBe(already)
  expect(failureOf(new Error("Chrome sent no image"))).not.toBeInstanceOf(Rejected)
  expect(failureOf("boom")).toBeInstanceOf(Error)
})

test("the page failing under an op stays an error", async () => {
  const tab = quiet()
  tab.pageJson = async () => await Promise.reject(new Error("the page script crashed"))
  for (const args of [{ op: "click", element: 3 }, { steps: [{ op: "click", element: 3 }] }]) {
    const error = await failing(tab, args)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(Rejected)
  }
})

/** A tab whose page script answers every call by throwing `description`, as Chrome reports it. */
const throwing = (description: string) => {
  const s = new Session("t")
  s.opened = true
  const tab = new Tab(s)
  s.world = { id: 1, generation: tab.log.generation }
  tab.settle = async () => {
    /* settled */
  }
  tab.cdp = async () =>
    await Promise.resolve({ exceptionDetails: { text: "Uncaught", exception: { description } } })
  return tab
}

test("an element the page no longer has, or a field it may not touch, is a refusal; the page script crashing isn't", async () => {
  for (const description of [
    "Refusal: element 3 isn't on the page anymore; look again for fresh numbers\n    at find",
    "Refusal: that's a password or payment field, which you never read\n    at value",
  ]) {
    const error = await failing(throwing(description), { op: "click", element: 3 })
    expect(error).toBeInstanceOf(Rejected)
  }
  const crashed = await failing(throwing("TypeError: el is null\n    at point"), {
    op: "click",
    element: 3,
  })
  expect(crashed).toBeInstanceOf(Error)
  expect(crashed).not.toBeInstanceOf(Rejected)
})

test("a match that finds nothing is a refusal that keeps what the steps did before it", async () => {
  const tab = quiet()
  tab.snapshot = async () =>
    await Promise.resolve({ elements: [], outline: "", url: "", title: "" })
  const error = await failing(tab, {
    steps: [{ op: "console" }, { op: "click", match: 'button "Spring"', timeout: 0 }],
  })
  expect(error).toBeInstanceOf(Rejected)
  if (error instanceof Rejected) {
    expect(error.check).toBe(true)
    expect(error.reason).toContain("Step 2 (click) failed: No element's line matches")
    expect(error.reason).toContain("Done before it:\n1. No console messages")
  }
})
