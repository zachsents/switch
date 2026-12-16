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

// The check's trapped-support warning (lib/test_trapped.py), with the libraries bambu.py runs with. Needs uv, as the
// extension does.
test.skipIf(Bun.which("uv") === null)(
  "lib/bambu.py finds trapped support",
  () => {
    const lib = path.join(import.meta.dir, "..", "lib")
    const run = Bun.spawnSync(
      [
        "uv",
        "run",
        "--quiet",
        "--with",
        "numpy",
        "--with",
        "scipy",
        "--with",
        "pillow",
        "python",
        "-m",
        "unittest",
        "test_trapped",
      ],
      { cwd: lib, stdout: "pipe", stderr: "pipe" },
    )
    expect(run.stderr.toString()).toContain("OK")
    expect(run.exitCode).toBe(0)
  },
  300_000,
)

// A multi-object plate sliced here labels its objects, so one can be skipped mid-print (lib/test_labels.py). Slices
// with Bambu Studio's CLI, so only where it's installed.
test.skipIf(
  Bun.which("uv") === null ||
    !(await Bun.file("/Applications/BambuStudio.app/Contents/MacOS/BambuStudio").exists()),
)(
  "a sliced plate labels its objects",
  () => {
    const lib = path.join(import.meta.dir, "..", "lib")
    const run = Bun.spawnSync(
      [
        "uv",
        "run",
        "--quiet",
        "--with",
        "numpy",
        "--with",
        "scipy",
        "--with",
        "pillow",
        "python",
        "-m",
        "unittest",
        "test_labels",
      ],
      { cwd: lib, stdout: "pipe", stderr: "pipe" },
    )
    expect(run.stderr.toString()).toContain("OK")
    expect(run.exitCode).toBe(0)
  },
  900_000,
)
