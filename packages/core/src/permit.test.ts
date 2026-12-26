// What a turn may run though Claude Code asks approval for it and no one can answer: what only
// looks, and a delete in the work's own scratch. From Dec 21 to 26, 128 such commands were stopped.
// Nothing else is let through by it: an rm it can't place, or placed outside, stays refused.
import { afterAll, expect, test } from "bun:test"
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { beganAt, permitRefusal } from "./permit.ts"

const home = realpathSync(mkdtempSync(path.join(tmpdir(), "permit-")))
afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})
const work = "task-0123456789ab"
const scratch = path.join(home, "scratch")
const own = path.join(scratch, work)
for (const sub of [
  `scratch/${work}/look`,
  "scratch/task-ba9876543210/look",
  "scratch/named/look",
  "scratch/other",
  "code/app",
  ".switch/host",
]) {
  mkdirSync(path.join(home, sub), { recursive: true })
}
symlinkSync(path.join(home, "code"), path.join(own, "link"))

const born = statSync(path.join(scratch, "named")).birthtimeMs
const why = (command: string, cwd = home, began: number | null = born - 1000) =>
  permitRefusal(command, { work, cwd, home, began })

test("cleaning the work's own scratch runs", () => {
  for (const [command, cwd] of [
    [`cd ~ && rm -rf ~/scratch/${work} && ls -d ~/scratch/${work}* 2>&1`, own],
    [`cd ${home} && rm -rf ${own} && ls -d ${own} 2>&1 | tail -1`, own],
    [`cd ~/scratch/${work} && rm -f look/*`],
    [`cd ~/scratch/${work}/look; rm -rf ../look/*; df -h / | tail -1; uptime`],
    [`O=~/scratch/${work}/look; rm -rf $O/* "\${O:?}"/x`],
    // A folder it named itself, its shell standing in it, made since it began.
    ["cd ~ && rm -r ~/scratch/named && echo gone", path.join(scratch, "named")],
  ] as const) {
    expect({ command, why: why(command, cwd) }).toEqual({ command, why: null })
  }
})

test("any other delete stays refused, with the way", () => {
  for (const [command, cwd, began] of [
    ["cd ~/code/app && rm -rf *"],
    ["rm -rf ~/code/app", path.join(home, "code/app")],
    ["rm -rf ~/.switch/host", path.join(home, ".switch/host")],
    ["rm -rf ~/scratch", own],
    ["rm -rf ~/scratch/*", own],
    ["rm -rf ~/scratch/task-ba9876543210", path.join(scratch, "task-ba9876543210")],
    ["rm -rf ~/scratch/other", own],
    ["rm -rf ~/scratch/named", path.join(scratch, "named"), born + 60_000],
    ["rm -rf ~/scratch/named", path.join(scratch, "named"), null],
    // A cd that may not run, or leads nowhere, leaves the shell where it was.
    [`false && cd ~/scratch/${work}; rm -rf *`],
    [`cd ~/scratch/${work}/gone; rm -rf *`],
    [`cd ~/scratch/${work} | true; rm -rf *`],
    [`false && O=~/scratch/${work}; rm -rf $O/*`],
    [`O=~/scratch/${work} | true; rm -rf $O/*`],
    [`O=~/scratch/${work}; rm -rf $O[1]`],
    [`O=~/scratch/${work}; rm -rf $O:h`],
    [`O=~/scratch/${work}; rm -rf $P/*`],
    [`rm -rf ~/scratch/${work}/link/*`],
    [`rm -rf ~/scratch/${work}/*/`],
    [`rm -rf ~/scratch/${work}/../other`],
    ["rm -rf =ls", own],
    [`rm -rf ~/scratch/${work}/look $(cat list)`],
    [`rm -rf ~/scratch/${work}/look; bun x.ts`],
    [`rm -rf ~/scratch/${work}/look; ssh box 'rm -rf ~/code'`],
    [`rm -rf ~/scratch/${work}/look; sh -c "rm -rf ~/code"`],
    [`cd ~/scratch/${work} || cd ~/code; rm -rf *`],
    [`rmdir -p ~/scratch/${work}/look`],
    [`for f in \${(f)L}; do rm $f; done`, own],
    ["find ~/code -delete"],
    ["echo code | xargs rm -rf"],
  ] as const) {
    const said = why(command, cwd, began)
    expect({ command, said: said?.slice(0, 9) }).toEqual({ command, said: "Refused: " })
    expect(said).toContain("in the user's queue")
  }
})

test("what only looks runs, however zsh spells it", () => {
  for (const command of [
    "df -h /System/Volumes/Data | tail -1 | awk '{print $4\" free\"}'; memory_pressure 2>/dev/null | tail -1; uptime",
    `f=$(ls src/*.tsx 2>/dev/null | head -3); echo $f; for x in \${(f)f}; do sed -n 1,260p $x; done`,
    `F=$(grep -rln "rows(" src | head); for f in \${(f)F}; do grep -n "asked as" -B12 $f | head -130; done`,
    `git show "\${B}:a.ts" | cat -n | sed -n 18,75p`,
  ]) {
    expect({ command, why: why(command) }).toEqual({ command, why: null })
  }
  for (const command of [
    `for f in \${(f)F}; do bun $f; done`,
    "$X -rf ~/code; uptime",
    "PATH=/tmp/x:$PATH; ls",
    "uptime > ~/code/app/main.ts",
    "cat <<E\n$(touch x)\nE",
    "sed -i '' s/a/b/ x",
    "sed 's/a/b/w out/' x",
    "git branch -D main",
    "ls *(e:'touch x':)",
    "awk '{system($0)}' x",
    "eval $F",
  ]) {
    expect({ command, said: why(command)?.slice(0, 9) }).toEqual({ command, said: "Refused: " })
  }
})

test("a session's start is its transcript's first time", () => {
  const file = path.join(home, "t.jsonl")
  writeFileSync(file, '{"type":"mode"}\n{"timestamp":"2026-12-26T05:37:45.276Z"}\n')
  expect(beganAt(file)).toBe(Temporal.Instant.from("2026-12-26T05:37:45.276Z").epochMilliseconds)
  expect(beganAt(path.join(home, "none.jsonl"))).toBeNull()
})
