// macOS pauses an app when memory runs out, and with nobody at the Mac to resume it, it stays paused.
// Dec 24: Chrome was, its extension still connected. Every call timed out for 27 minutes, until a
// SIGCONT, and nothing in it was lost. The stand-in for it here is a process stopped with SIGSTOP:
// macOS counts it suspended just the same, only not for want of memory. The clock is the tests' own.
import { afterEach, beforeEach, expect, jest, mock, setDefaultTimeout, spyOn, test } from "bun:test"

import * as chrome from "../src/chrome.ts"
import type { Json } from "../src/chrome.ts"
import * as paused from "../src/paused.ts"
import { relay, turn, until } from "./relay.ts"

setDefaultTimeout(30_000)

const OUT_OF_MEMORY = "macOS has Google Chrome paused: this Mac is out of memory"
const TABS = [{ id: 1 }, { id: 2 }]

const isStopped = (pid: number) => (paused.stateOf(pid)?.suspends ?? 0) > 0

/** Why a call failed, or null when it was answered. */
const failure = async (call: Promise<unknown>) => {
  try {
    await call
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/** A browser: a process, and its extension, which connects, reads and answers only while that runs. */
const start = () => {
  const child = Bun.spawn(["sleep", "600"])
  const { pid } = child
  const sent: Json[] = []
  const read: Json[] = []
  const does = { answer: true, whenSent: () => {} }
  let link: ReturnType<typeof relay> | null = null
  const over = new AbortController()
  const run = async () => {
    let answered = 0
    while (!over.signal.aborted) {
      await turn()
      if (!isStopped(pid)) {
        read.push(...sent.slice(read.length))
        for (; does.answer && answered < read.length; answered += 1) {
          link?.reply(read[answered] ?? {}, { result: TABS })
        }
      }
    }
  }
  void run()
  return {
    pid,
    does,
    /** What it was sent, and what it has read of that. */
    sent,
    read,
    connect: async () => {
      await until(() => !isStopped(pid))
      link = relay(pid, (call) => {
        sent.push(call)
        does.whenSent()
      })
      await until(chrome.hasHands)
    },
    pause: () => {
      process.kill(pid, "SIGSTOP")
    },
    quit: async () => {
      over.abort()
      link?.end()
      child.kill("SIGKILL")
      await child.exited
      await until(() => !chrome.connected())
    },
  }
}

const resumed: string[] = []
chrome.onResumed((name) => {
  resumed.push(name)
})
chrome.serve()
let browser: ReturnType<typeof start>

beforeEach(() => {
  resumed.length = 0
  spyOn(paused, "isPaused").mockImplementation(isStopped)
  jest.useFakeTimers()
  browser = start()
})

afterEach(async () => {
  jest.useRealTimers()
  mock.restore()
  await browser.quit()
})

test("macOS's record says a process is stopped, and that it wasn't for want of memory", () => {
  mock.restore()
  expect(paused.stateOf(browser.pid)).toEqual({ starved: false, suspends: 0 })
  browser.pause()
  expect(paused.stateOf(browser.pid)).toEqual({ starved: false, suspends: 1 })
  expect(paused.isPaused(browser.pid)).toBe(false)
  expect(paused.resume(browser.pid)).toBe(true)
  expect(paused.stateOf(browser.pid)).toEqual({ starved: false, suspends: 0 })
})

test("a paused browser is resumed, then asked", async () => {
  await browser.connect()
  browser.pause()
  expect(await chrome.call("tabs", {})).toEqual(TABS)
  expect(resumed).toEqual(["Google Chrome"])
  expect(browser.sent).toHaveLength(1)
})

test("paused with a call in hand, it's resumed and does that call, sent once", async () => {
  await browser.connect()
  browser.does.whenSent = browser.pause
  const call = chrome.call("cdp", {})
  await until(() => browser.sent.length > 0)
  jest.advanceTimersByTime(30_000)
  expect(await call).toEqual(TABS)
  expect(resumed).toEqual(["Google Chrome"])
  expect(browser.sent).toHaveLength(1)
})

test("a call in hand has its whole time again from when another had the browser resumed", async () => {
  await browser.connect()
  browser.does.answer = false
  const first = failure(chrome.call("cdp", {}))
  await until(() => browser.read.length === 1)
  browser.pause()
  jest.advanceTimersByTime(20_000)
  const second = failure(chrome.call("tabs", {}))
  expect(resumed).toHaveLength(1)
  // The first's 30 s are over, 10 s into its new ones.
  jest.advanceTimersByTime(10_000)
  await until(() => browser.read.length === 2)
  browser.does.answer = true
  expect(await Promise.all([first, second])).toEqual([null, null])
})

test("paused again within ten minutes it's left so: a call says why, and nothing is sent", async () => {
  await browser.connect()
  browser.pause()
  await chrome.call("tabs", {})
  browser.pause()
  expect(await failure(chrome.call("cdp", {}))).toBe(OUT_OF_MEMORY)
  expect(await chrome.bridge()).toMatchObject({ failing: null })
  expect(await chrome.bridge()).toMatchObject({
    failing: `The Switch extension in the browser: ${OUT_OF_MEMORY}`,
  })
  expect(resumed).toHaveLength(1)
  expect(browser.sent).toHaveLength(1)
  jest.advanceTimersByTime(10 * 60_000)
  expect(await chrome.bridge()).toMatchObject({ failing: null, tabs: 2 })
  expect(resumed).toHaveLength(2)
})

test("one that runs and doesn't answer isn't signaled", async () => {
  await browser.connect()
  const resume = spyOn(paused, "resume")
  browser.does.answer = false
  const call = failure(chrome.call("tabs", {}))
  jest.advanceTimersByTime(30_000)
  expect(await call).toBe("The browser didn't answer within 30s")
  expect(resume).not.toHaveBeenCalled()
})

// Dec 10: this process started anew while Chrome was paused, and even `open` timed out on it.
test.each([
  ["a call that needs it", chrome.reach],
  ["the heartbeat", chrome.bridge],
])("paused with its extension not connected, %s resumes it, so that it can", async (_, look) => {
  const { spawn } = Bun
  const up = `${browser.pid} /Applications/Google Chrome.app/Contents/MacOS/Google Chrome`
  spyOn(Bun, "spawn").mockImplementation(() => spawn(["echo", up]))
  browser.pause()
  await Promise.all([look(), browser.connect()])
  expect(resumed).toEqual(["Google Chrome"])
  expect(chrome.hasHands()).toBe(true)
})
