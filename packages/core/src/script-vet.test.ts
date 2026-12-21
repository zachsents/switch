// Dec 11: one task set three scripts on a Mac that each died at their first line, each filing an
// error: two exec'd their own .sh without its x bit ("Permission denied", exit 126), one was zsh with
// an unmatched quote. A script is now vetted where it runs when it's set, and refused with the
// problem; what can't be known (a variable, a file the run writes first) is left alone.
// Dec 21: a kill by name was refused in a turn's Bash command and still ran from a script it set. The
// vet finds one, in the run or in a script it runs, however that's named.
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
const problems = async (run: string) => {
  const vetted = await vet(run, options)
  return vetted.problems
}
const kills = async (run: string) => {
  const vetted = await vet(run, options)
  return vetted.kills
}

const unexecutable = file("site-photos-icloud.sh", "#!/bin/sh\necho hi\n", 0o644)

test.skipIf(process.platform === "win32")(
  "a file the run execs without its x bit is refused",
  async () => {
    expect(await problems(`exec ${unexecutable} --watch`)).toHaveLength(1)
    // By $HOME or ~, in quotes, after an assignment or in a chain.
    expect(await problems('X=1 "$HOME/site-photos-icloud.sh"')).toHaveLength(1)
    expect(await problems("cd /tmp && ~/site-photos-icloud.sh 2>&1 | tail")).toHaveLength(1)
    // Run by its shell instead, it's fine.
    expect(await problems(`sh ${unexecutable}`)).toEqual([])
  },
)

file("supervise.sh", "#!/bin/sh\nwhile :; do\n  pkill -f 'vite dev'; sleep 30\ndone\n", 0o755)
file("nested.sh", "#!/bin/sh\ncd /tmp && sh ~/supervise.sh\nnohup ./supervise.sh &\n", 0o755)
file("own.sh", "#!/bin/sh\nsleep 99 & P=$!\ntrap 'pkill -P $$' EXIT\nkill $P; wait\n", 0o755)
file("tool.py", "#!/usr/bin/env python3\n# pkill -f server\n", 0o755)

test.skipIf(process.platform === "win32")(
  "a kill by name is found in the run and in a script it runs, however it's named",
  async () => {
    const found = "a `pkill` by name, in supervise.sh"
    expect(await kills("vite & sleep 9; pkill -x vite")).toBe("a `pkill` by name")
    expect(await kills("#!/bin/zsh\nkill $(pgrep vite)")).toContain("a `kill` given")
    expect(await kills(`exec ${dir}/supervise.sh`)).toBe(found)
    expect(await kills('/bin/sh "$HOME/supervise.sh" up || exit $?')).toBe(found)
    expect(await kills("for i in 1 2; do sleep 1; done\nexec zsh ~/supervise.sh")).toBe(found)
    expect(await kills('exec "$HOME/nested.sh"')).toBe(`${found}, in nested.sh`)
    expect(await kills("cd $HOME && ./supervise.sh")).toBe(found)
  },
)

test.skipIf(process.platform === "win32")(
  "one that ends its own by pid, another language's, and a script it writes itself aren't",
  async () => {
    expect(await vet('exec "$HOME/own.sh"', options)).toEqual({ problems: [], kills: null })
    expect(await kills("vite & P=$!; sleep 9; pkill -P $P; kill $P; pgrep -fl vite")).toBe(null)
    expect(await kills('exec "$HOME/tool.py"')).toBe(null)
    expect(await kills("#!/usr/bin/env python3\nrun = 'x'\n/bin/sh ~/supervise.sh")).toBe(null)
    expect(await kills("curl -so ~/supervise.sh example.com; sh ~/supervise.sh")).toBe(null)
  },
)
