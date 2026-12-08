// The Chrome extension's errors: kept as `chrome:<its name>`, a test one marked and never failing the
// heartbeat, and a `test-error` on chrome.sock reaching the Chrome half, which throws one through
// its own uncaught-error reporting.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { connect } from "node:net"
import type { Socket } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { runInNewContext } from "node:vm"

import type { ExtensionError, Json } from "../src/chrome.ts"

const home = mkdtempSync(path.join(tmpdir(), "chrome-errors-"))
process.env.SWITCH_BROWSER_HOME = home
process.env.SWITCH_MACHINE = "mac-a"
const chrome = await import("../src/chrome.ts")
const app = await import("../src/app.ts")

afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})

type Message = Json
type Listener = (event: Message) => void

/** background.js in a service worker of its own: Chrome's APIs stubbed, what it posts kept. */
const worker = () => {
  const posted: Message[] = []
  const errorListeners: Listener[] = []
  const onMessage: ((message: Message) => unknown)[] = []
  const event = { addListener: () => {} }
  const self = {
    addEventListener: (type: string, listener: Listener) => {
      if (type === "error") {
        errorListeners.push(listener)
      }
    },
  }
  const stubs = {
    self,
    console: { error: () => {}, warn: () => {}, log: () => {} },
    importScripts: () => {},
    // An uncaught throw in a timer is the worker's `error` event, as Chrome dispatches it.
    setTimeout: (run: () => void) => {
      try {
        run()
      } catch (error) {
        for (const listener of errorListeners) {
          listener({ error, message: String(error), filename: "background.js" })
        }
      }
    },
    chrome: {
      runtime: {
        getManifest: () => ({ name: "Switch", version: "1.2", version_name: "abc" }),
        connectNative: () => ({
          postMessage: (m: Message) => posted.push(m),
          onMessage: {
            addListener: (l: (m: Message) => unknown) => onMessage.push(l),
          },
          onDisconnect: event,
        }),
        lastError: undefined,
      },
      alarms: { onAlarm: event, get: async () => await Promise.resolve({}), create: () => {} },
      tabs: { onActivated: event, onUpdated: event },
      windows: { onFocusChanged: event },
      tabGroups: { TAB_GROUP_ID_NONE: -1 },
    },
  }
  const code = readFileSync(path.join(import.meta.dir, "..", "extension", "background.js"), "utf-8")
  runInNewContext(code, stubs)
  return { posted, send: (m: Message) => onMessage.map((l) => l(m)) }
}

test("a test-error makes the Chrome half throw, reported through its own error path as a test", async () => {
  const w = worker()
  await Promise.all(w.send({ type: "test-error" }))
  await Promise.all(w.send({ type: "test-error" }))
  const errors = w.posted.filter((m) => m.type === "error")
  expect(errors).toHaveLength(2)
  expect(errors[0]).toMatchObject({
    source: "worker",
    message: "Error: Test error from the Chrome extension",
    extension: "Switch",
    test: true,
  })
})

const lines = (socket: Socket) => {
  const got: Message[] = []
  let rest = ""
  socket.setEncoding("utf-8")
  socket.on("data", (data: string) => {
    const all = (rest + data).split("\n")
    rest = all.pop() ?? ""
    for (const line of all) {
      const message: unknown = JSON.parse(line)
      if (chrome.isJson(message)) {
        got.push(message)
      }
    }
  })
  return got
}

const until = async (done: () => boolean) => {
  for (let i = 0; i < 100 && !done(); i += 1) {
    await Bun.sleep(10)
  }
}

test("a test-error line on chrome.sock goes to each connected extension, and its error comes back marked", async () => {
  chrome.serve()
  const heard: ExtensionError[] = []
  chrome.onError((e) => {
    heard.push(e)
  })
  const relay = connect(chrome.SOCKET)
  const toRelay = lines(relay)
  relay.write(`${JSON.stringify({ type: "hello", version: "x", release: "1.2", store: true })}\n`)
  await until(() => chrome.hasHands())
  const trigger = connect(chrome.SOCKET)
  const answered = lines(trigger)
  trigger.write(`${JSON.stringify({ type: "test-error" })}\n`)
  await until(() => answered.length > 0 && toRelay.length > 0)
  expect(answered).toEqual([{ type: "test-error", sent: 1 }])
  expect(toRelay).toEqual([{ type: "test-error" }])
  // The asker isn't taken for the extension: the relay still has the hands.
  expect(chrome.hasHands()).toBe(true)
  relay.write(
    `${JSON.stringify({ type: "error", source: "worker", message: "Error: Test error from the Chrome extension", extension: "Switch", version: "1.2", test: true })}\n`,
  )
  await until(() => heard.length > 0)
  expect(heard[0]).toMatchObject({ extension: "Switch", test: true })
  relay.end()
})

test("an error from the Chrome extension is kept as chrome:<its name>, a test one marked", () => {
  expect(app.chromeSurface("Switch")).toBe("chrome:switch")
  expect(app.chromeSurface("Switch Beta!")).toBe("chrome:switch-beta")
  const error: ExtensionError = {
    source: "worker",
    message: "Error: Test error from the Chrome extension",
    stack: "",
    host: "",
    extension: "Switch",
    version: "1.2",
    build: null,
    browser: null,
    test: true,
  }
  expect(app.extensionErrorEvent(error).payload).toMatchObject({
    machine: "mac-a",
    surface: "chrome:switch",
    test: true,
  })
  expect(app.extensionErrorEvent({ ...error, test: false }).payload).not.toHaveProperty("test")
})

test("a test error is recorded each time and never fails the Chrome extension's heartbeat", () => {
  const error: ExtensionError = {
    source: "worker",
    message: "Error: Test error from the Chrome extension",
    stack: "",
    host: "",
    extension: "Switch",
    version: "1.2",
    build: null,
    browser: null,
    test: true,
  }
  const first = app.takeError([], error, 1)
  const second = app.takeError(first.recent, error, 2)
  expect([first.record, second.record]).toEqual([true, true])
  expect(app.chromeBeat(second.recent).facts.failing).toBeNull()
  const real = { ...error, message: "TypeError: x is undefined", test: false }
  const once = app.takeError(second.recent, real, 3)
  const twice = app.takeError(once.recent, real, 4)
  expect([once.record, twice.record]).toEqual([true, false])
  expect(app.chromeBeat(twice.recent).facts.failing).not.toBeNull()
})
