// Dec 11: one task set three scripts on a Mac that each died at their first line, each filing an
// error: two exec'd their own .sh without its x bit ("Permission denied", exit 126), one was zsh with
// an unmatched quote. A script is now vetted where it runs when it's set, and refused with the
// problem; what can't be known (a variable, a file the run writes first) is left alone.
import { afterAll, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { commands, shellSyntax, vet } from "./script-vet.ts"

const dir = mkdtempSync(path.join(tmpdir(), "script-vet-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const file = (name: string, text: string, mode: number) => {
  const p = path.join(dir, name)
  writeFileSync(p, text)
  chmodSync(p, mode)
  return p
}

const options = {
  home: dir,
  which: (name: string) => Bun.which(name, { PATH: "/usr/bin:/bin" }),
  syntax: shellSyntax,
}
const zsh = Bun.which("zsh", { PATH: "/usr/bin:/bin" })

const ok = file("ok.sh", "#!/bin/sh\necho ok\n", 0o755)
const unexecutable = file("site-photos-icloud.sh", "#!/bin/sh\necho hi\n", 0o644)
const broken = file("broken.sh", "#!/bin/sh\nif true; then\necho no\n", 0o755)

test.skipIf(process.platform === "win32")(
  "a file the run execs without its x bit is refused",
  async () => {
    const found = await vet(`exec ${unexecutable} --watch`, options)
    expect(found).toEqual([
      `${unexecutable} isn't executable (no x bit: chmod +x it, or run it with its interpreter)`,
    ])
    // By $HOME or ~, in quotes, after an assignment or in a chain.
    expect(await vet('X=1 "$HOME/site-photos-icloud.sh"', options)).toHaveLength(1)
    expect(await vet("cd /tmp && ~/site-photos-icloud.sh 2>&1 | tail", options)).toHaveLength(1)
    // Run by its shell instead, it's fine.
    expect(await vet(`sh ${unexecutable}`, options)).toEqual([])
  },
)

test.skipIf(process.platform === "win32")(
  "a missing file, or a shell script that doesn't parse, is refused",
  async () => {
    expect(await vet(`${dir}/nope.sh`, options)).toEqual([`${dir}/nope.sh doesn't exist`])
    const bad = await vet(`${broken}; echo done`, options)
    expect(bad).toHaveLength(1)
    expect(bad[0]).toContain(`${broken} doesn't parse as sh`)
    expect(await vet(`bash ${broken}`, options)).toHaveLength(1)
  },
)

test.skipIf(zsh === null)(
  "a zsh run with an unmatched quote is refused, with its line",
  async () => {
    const run = `#!/bin/zsh\necho start\n${"true\n".repeat(26)}echo 'unclosed\n`
    const found = await vet(run, options)
    expect(found).toHaveLength(1)
    expect(found[0]).toContain("doesn't parse as zsh")
    expect(found[0]).toContain("run:")
  },
)

test.skipIf(process.platform === "win32")(
  "a #! program not on the machine is refused",
  async () => {
    expect(await vet("#!/bin/no-such-shell\necho hi", options)).toEqual([
      "The run's #! program /bin/no-such-shell isn't on this machine",
    ])
  },
)

test.skipIf(process.platform === "win32")(
  "a good script, and what can't be known, pass",
  async () => {
    expect(await vet(`${ok}\nswitch event done '{}'`, options)).toEqual([])
    expect(
      await vet(`#!/bin/sh\nwhile ! ${ok}; do sleep 5; done\nswitch event ready`, options),
    ).toEqual([])
    // A file the run writes and chmods before running it.
    const later = `${dir}/later.sh`
    expect(
      await vet(
        `cat > ${later} <<'EOF'\n#!/bin/sh\necho 'it's in a heredoc\nEOF\nchmod +x ${later}\n${later}`,
        options,
      ),
    ).toEqual([])
    // Variables, relative paths, globs, a command's arguments, a case's patterns.
    expect(
      await vet(
        `D=/nowhere\n$D/run.sh\n./local.sh\n/nowhere/*.sh\necho /nowhere/x.sh\ncase $1 in\n  /nowhere/y) true ;;\nesac\npython3 -m http.server`,
        options,
      ),
    ).toEqual([])
    // Python's own run isn't read as a shell's.
    expect(await vet("#!/usr/bin/env python3\nprint('it's')", options)).toEqual(
      Bun.which("python3", { PATH: "/usr/bin:/bin" }) === null
        ? ["The run's #! program python3 isn't on this machine"]
        : [],
    )
  },
)

test("commands: the words a run runs, not its arguments or redirections' targets", () => {
  const found = commands(
    "A=1 nohup /a/x --flag /b/y > /c/log 2>&1 &\nif /d/z; then exec env K=v /e/w; fi | grep q\n( true ) >/dev/null 2>&1\n>/f/log /g/v",
    "/h",
  ).map((c) => c.word.value)
  expect(found).toEqual(["/a/x", "/d/z", "/e/w", "grep", "true", "/g/v"])
})
