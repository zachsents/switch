// Which running copy of a browser is the user's own: a copy on a profile of its own (a test's, a
// preview's) is the same program by name, and taking it for the user's left the extension unreachable
// while it ran (the heartbeat said "isn't connected", and `open -b` handed the start to that copy).
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"

const home = mkdtempSync(path.join(tmpdir(), "own-profile-"))
process.env.SWITCH_BROWSER_HOME = home
const { CHROMIUM, ownProfile } = await import("../src/chrome.ts")
rmSync(home, { recursive: true, force: true })

const chrome = CHROMIUM.find((b) => b.bundle === "com.google.Chrome")
if (chrome === undefined) {
  throw new Error("Google Chrome isn't among the browsers")
}
const program = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

test("the browser started as the user starts it is theirs", () => {
  expect(ownProfile(chrome, program)).toBe(true)
  expect(ownProfile(chrome, `${program} --restore-last-session`)).toBe(true)
  const own = path.join(homedir(), "Library", "Application Support", "Google", "Chrome")
  expect(ownProfile(chrome, `${program} --user-data-dir=${own}`)).toBe(true)
})

test("a copy on a profile of its own is not", () => {
  expect(
    ownProfile(
      chrome,
      `${program} --user-data-dir=/tmp/e2e-abc --remote-debugging-port=0 --no-first-run`,
    ),
  ).toBe(false)
  expect(ownProfile(chrome, `${program} --headless=new --user-data-dir=/tmp/p about:blank`)).toBe(
    false,
  )
})

test("helpers and other browsers are not", () => {
  expect(
    ownProfile(
      chrome,
      "/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Versions/1/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper --type=renderer",
    ),
  ).toBe(false)
  expect(ownProfile(chrome, `${program} --type=gpu-process`)).toBe(false)
  expect(
    ownProfile(chrome, "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta"),
  ).toBe(false)
  expect(ownProfile(chrome, "grep Google Chrome")).toBe(false)
})
