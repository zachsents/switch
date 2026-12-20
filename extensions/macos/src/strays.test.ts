import { describe, expect, test } from "bun:test"
import { bundleOf, isCandidate } from "./strays.ts"

const proc = (args: string) => ({ pid: 500, ppid: 1, ageS: 3600, tty: "??", args })
const crashpad = proc(
  "/Applications/Claude.app/Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler --database=x",
)
const headless = proc(
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless --remote-debugging-port=9222",
)

describe("strays", () => {
  test("an app's bundle is read from its command", () => {
    expect(bundleOf(crashpad.args)).toBe("/Applications/Claude.app")
    expect(bundleOf("/opt/homebrew/bin/node server.js")).toBeNull()
  })

  test("a helper of an app the work opened, still running, isn't a stray", () => {
    const opened = new Map([["/Applications/Claude.app", "task-a"]])
    expect(isCandidate(crashpad, "task-a", opened)).toBe(false)
  })

  test("a marked app process is a stray when its app wasn't opened by that work", () => {
    expect(isCandidate(crashpad, "task-a", new Map())).toBe(true)
    expect(isCandidate(crashpad, "task-a", new Map([["/Applications/Claude.app", "task-b"]]))).toBe(
      true,
    )
    expect(isCandidate(headless, "task-a", new Map([["/Applications/Claude.app", "task-a"]]))).toBe(
      true,
    )
  })

  test("an unmarked process is one only when it isn't an app's or macOS's", () => {
    expect(isCandidate(crashpad, null, new Map())).toBe(false)
    expect(isCandidate(proc("/opt/homebrew/bin/node server.js"), null, new Map())).toBe(true)
    expect(isCandidate(proc("/usr/libexec/thing"), null, new Map())).toBe(false)
  })
})
