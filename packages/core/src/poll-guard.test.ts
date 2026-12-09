// An agent's shell loop that sleeps is refused by the guard every Bash command passes: on Dec 8
// three tasks each wrote one over deploy.log, the rule in their context notwithstanding.
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import { sleepLoop } from "./guard.ts"

const refused = [
  // The loops of Dec 8, as written.
  `while ! grep -q "live" ~/Library/Logs/switch/deploy.log; do sleep 30; done; tail -3 ~/Library/Logs/switch/deploy.log`,
  `until ssh core 'readlink ~/.switch/current' | grep -q 9733a3dd; do sleep 20; done`,
  `ssh core 'while ! tail -1 ~/.local/state/switch/logs/deploy.log | grep -q live; do sleep 15; done'`,
  `sh -c "until grep -q deployed /tmp/log; do sleep 5; done"`,
  `bash -c 'while true; do\n  tail -1 deploy.log\n  sleep 30\ndone'`,
  `for x in a; do :; done; while :; do date; sleep 1; done`,
  `ssh host bash <<'EOF'\nwhile ! test -f /tmp/done; do\n  sleep 10\ndone\nEOF`,
  // In the background, by nohup or &.
  `nohup sh -c 'while ! test -f x; do sleep 5; done' > /dev/null 2>&1 &`,
  `( until test -f x; do sleep 5; done ) &`,
  `for i in $(seq 60); do test -f x && break; sleep 5; done`,
  // A script written and run by the same command.
  `cat > /tmp/w.sh <<'EOF'\nwhile ! test -f x; do\n  sleep 5\ndone\nEOF\nnohup sh /tmp/w.sh &`,
  `tee w.sh <<'EOF' >/dev/null\nuntil test -f x; do sleep 5; done\nEOF\nbash w.sh`,
]
const allowed = [
  `git log --oneline -5`,
  `for f in a b c; do echo $f; done`,
  `while read -r l; do echo "$l"; done < file`,
  `sleep 1 && echo done`,
  // Written to a file, not run: a script for scripts_set, or a repository's own.
  `cat > scripts/wait.sh <<'EOF'\nwhile ! test -f x; do\n  sleep 5\ndone\nEOF\nchmod +x scripts/wait.sh`,
  `python3 - <<'EOF'\ns = "while :; do sleep 1; done"\nEOF`,
  `PERSON_ASKED='watch it' while :; do sleep 5; done`,
  `grep -n "sleep" scripts/ship.sh | head`,
  // A loop that names sleep, never running it (Dec 8: refused).
  `ssh mini 'for p in $(pgrep -x sleep); do pp=$(ps -o ppid= -p $p); echo ...; done'`,
]

test("a shell loop that sleeps is refused, over ssh and in sh -c too", () => {
  for (const c of refused) {
    expect([c, sleepLoop(c)]).toEqual([c, true])
  }
})

test("a loop without sleep, a single sleep, and a loop written to a file run", () => {
  for (const c of allowed) {
    expect([c, sleepLoop(c)]).toEqual([c, false])
  }
})

test("a script file that loops with sleep is refused, however it's run; a tracked one runs", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "poll-guard-"))
  const file = path.join(dir, "w.sh")
  writeFileSync(file, "#!/bin/sh\nwhile ! test -f x; do\n  sleep 5\ndone\n")
  for (const c of [
    `sh ${file}`,
    `nohup sh ${file} > out 2>&1 &`,
    `bash -x w.sh &`,
    `nohup ./w.sh &`,
    `. ./w.sh`,
    `cd ${dir} && setsid sh w.sh`,
  ]) {
    expect([c, sleepLoop(c, dir)]).toEqual([c, true])
  }
  for (const c of [`cat ${file}`, `grep sleep w.sh`, `chmod +x w.sh`]) {
    expect([c, sleepLoop(c, dir)]).toEqual([c, false])
  }
  rmSync(dir, { recursive: true })
  const repo = path.resolve(import.meta.dir, "../../..")
  expect(sleepLoop("sh scripts/simulator.sh up", repo)).toBe(false)
})
