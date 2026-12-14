// Dec 11: one task set three scripts on a Mac that each died at their first line, each filing an
// error: two exec'd their own .sh without its x bit ("Permission denied", exit 126), one was zsh with
// an unmatched quote. A script is now vetted where it runs when it's set, and refused with the
// problem; what can't be known (a variable, a file the run writes first) is left alone.
import { afterAll, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { shellSyntax, vet } from "./script-vet.ts"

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

const unexecutable = file("site-photos-icloud.sh", "#!/bin/sh\necho hi\n", 0o644)

test.skipIf(process.platform === "win32")(
  "a file the run execs without its x bit is refused",
  async () => {
    const found = await vet(`exec ${unexecutable} --watch`, options)
    expect(found).toHaveLength(1)
    // By $HOME or ~, in quotes, after an assignment or in a chain.
    expect(await vet('X=1 "$HOME/site-photos-icloud.sh"', options)).toHaveLength(1)
    expect(await vet("cd /tmp && ~/site-photos-icloud.sh 2>&1 | tail", options)).toHaveLength(1)
    // Run by its shell instead, it's fine.
    expect(await vet(`sh ${unexecutable}`, options)).toEqual([])
  },
)
