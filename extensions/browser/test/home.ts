// Loaded before any test file: what chrome.ts keeps is in a folder of the tests' own. A run's files
// share their modules, so the first to load it settles where for them all, and in the user's own
// folder its `serve` takes chrome.sock from the extension that's running: his browser goes on by the
// connection it has, and can't make another.
import { afterAll } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const home = mkdtempSync(path.join(tmpdir(), "browser-test-"))
process.env.SWITCH_BROWSER_HOME = home

afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})
