import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { runText } from "./script-host"

test.skipIf(process.platform === "win32")(
  "a script that sets its own PATH still reaches switch",
  () => {
    const dir = mkdtempSync(path.join(tmpdir(), "script-host-"))
    try {
      const cli = path.join(dir, "switch")
      writeFileSync(cli, '#!/bin/sh\necho "cli $*"\n', { mode: 0o755 })
      const run = path.join(dir, "run")
      writeFileSync(run, runText("export PATH=/usr/bin:/bin\nswitch event done '{}'"), {
        mode: 0o700,
      })
      const out = Bun.spawnSync(["/bin/sh", run], {
        env: { PATH: `${dir}:/usr/bin:/bin`, SWITCH_CLI: cli },
      })
      expect(out.exitCode).toBe(0)
      expect(out.stdout.toString()).toBe("cli event done {}\n")
      // Without SWITCH_CLI it falls back to the switch on PATH.
      writeFileSync(run, runText("switch event x"), { mode: 0o700 })
      const bare = Bun.spawnSync(["/bin/sh", run], { env: { PATH: `${dir}:/usr/bin:/bin` } })
      expect(bare.stdout.toString()).toBe("cli event x\n")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

test("a script with its own #! is left as it is", () => {
  expect(runText("#!/usr/bin/env python3\nprint(1)")).toBe("#!/usr/bin/env python3\nprint(1)")
})
