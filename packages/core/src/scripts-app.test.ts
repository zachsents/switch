// Dec 10 and 11: two tasks whose turns ran on a Mac set scripts without a machine, naming their own
// scratch files and `#!/bin/zsh`; the default was the core's own machine, Linux, and both died at
// once there ("cannot open .../shots.sh", "run: not found"). A script now runs where the asking
// work's turns run unless it names another machine.
import { expect, test } from "bun:test"

import { defaultMachine } from "./scripts-app.ts"

const KNOWN = ["core-box", "mac-1", "mac-10"]

test("a script set from a turn on another machine runs on that machine", () => {
  expect(defaultMachine("mac-1:claude-main", KNOWN, "core-box")).toBe("mac-1")
  expect(defaultMachine("mac-10:claude-main", KNOWN, "core-box")).toBe("mac-10")
})

test("a turn on the core's own logins, or none known, keeps the core's machine", () => {
  expect(defaultMachine("claude-main", KNOWN, "core-box")).toBe("core-box")
  expect(defaultMachine(null, KNOWN, "core-box")).toBe("core-box")
  expect(defaultMachine("gone-mac:claude-main", KNOWN, "core-box")).toBe("core-box")
})
