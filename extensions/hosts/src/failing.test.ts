import { expect, test } from "bun:test"

import { shortPaths, unfollowedWhy } from "./failing.ts"

test("a job whose end can't be followed is named first, its reason without full paths", () => {
  const why =
    "/opt/homebrew/Cellar/python@3.14/3.14.7/Frameworks/Python.framework/Versions/3.14/Resources/Python.app/Contents/MacOS/Python: can't open file '/Users/someone/.switch/extensions/hosts/pkg/node_modules/switch-ext-hosts/src/waitpid.py': [Errno 2] No such file or directory\n"
  expect(unfollowedWhy("site2-suite-r5", why)).toBe(
    "job site2-suite-r5: can't follow its end: Python: can't open file 'waitpid.py': [Errno 2] No such file or directory",
  )
})

test("its last line, at most 160 characters", () => {
  expect(unfollowedWhy("a", "Traceback\n  line\nOSError: no")).toBe(
    "job a: can't follow its end: OSError: no",
  )
  expect(unfollowedWhy("a", "x".repeat(400))).toHaveLength(160)
})

test("only paths are cut", () => {
  expect(shortPaths("can't watch 9263: [Errno 1] not permitted")).toBe(
    "can't watch 9263: [Errno 1] not permitted",
  )
  expect(shortPaths("see ~/a/b/log and /tmp/x")).toBe("see log and x")
})
