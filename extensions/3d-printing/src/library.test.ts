import path from "node:path"

import { expect, test } from "bun:test"

// The library's print planning (lib/test_bambu.py: stdlib only, no printer).
test("lib/bambu.py plans", () => {
  const lib = path.join(import.meta.dir, "..", "lib")
  const run = Bun.spawnSync(
    ["python3", "-m", "unittest", "discover", "-s", lib, "-p", "test_*.py"],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  expect(run.stderr.toString()).toContain("OK")
  expect(run.exitCode).toBe(0)
})
