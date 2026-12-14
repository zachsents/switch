// What an agent runs over ssh on the user's laptop (a machine providing `personal`) is refused as
// it would be there: on Dec 10 a task on another Mac built the desktop app over ssh on the laptop
// for an hour, the laptop's own guard never seeing it. Only for the agent's processes
// (SWITCH_WORK); what isn't heavy, and other machines, run as ever.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { sshHeavy } from "switch-ext-kit"

const dir = mkdtempSync(path.join(tmpdir(), "laptop-ssh-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const laptops = ["their-laptop"]

test("heavy work over ssh on a laptop is found, by any way ssh is given it", () => {
  for (const command of [
    "ssh their-laptop 'cd ~/x/apps/desktop && cargo build --features shot'",
    "ssh -o ConnectTimeout=5 -p 22 me@their-laptop.tail.ts.net cargo test -p x",
    "ssh their-laptop 'export PATH=$HOME/.cargo/bin:$PATH && nohup nice -n 15 cargo build > b.log 2>&1 &'",
    "timeout 60 ssh -qt their-laptop sh -c 'xcodebuild -scheme App build'",
    "ssh their-laptop 'ffmpeg -i a.mov b.mp4'",
    "ssh their-laptop bash -s <<'EOF'\ncd x\ncargo clippy\nEOF",
    "cd /tmp && sh -c \"ssh their-laptop 'xcrun simctl boot X'\"",
  ]) {
    expect({
      command,
      found: sshHeavy(command, laptops, { home: dir })?.endsWith("over ssh on their-laptop"),
    }).toEqual({
      command,
      found: true,
    })
  }
  for (const command of [
    "ssh their-laptop 'cargo --version; git status'",
    "ssh their-laptop 'xcrun simctl list devices'",
    "ssh build-box 'cargo build --release'",
    "cargo build",
    "rsync -a ./ their-laptop:x/",
    "PERSON_ASKED='build it on my laptop, Dec 11' ssh their-laptop cargo build",
  ]) {
    expect({ command, found: sshHeavy(command, laptops, { home: dir }) }).toEqual({
      command,
      found: null,
    })
  }
})

test("remote read probes are not builds, including shell and SQL heredocs", () => {
  for (const command of [
    "ssh their-laptop 'sqlite3 -readonly ~/.switch/brain.db' <<'SQL'\nselect seq from events where seq between 1 and 5;\nSQL",
    "ssh -o ConnectTimeout=4 their-laptop zsh <<'END'\npython3 -I -c 'import json,sys;print(len(json.load(open(sys.argv[1]))))' config.json\n/usr/bin/log show --last 5s | grep -E 'tsc|python3|sqlite3'\nEND",
  ]) {
    expect(sshHeavy(command, laptops)).toBeNull()
  }
  for (const command of [
    "ssh their-laptop 'sqlite3 -readonly data.db' <<'SQL'\n.backup copy.db\nSQL",
    "ssh their-laptop 'nice -n 15 zstd -d archive.zst'",
    "ssh their-laptop 'sh -c \"bun run check\"'",
    "ssh their-laptop 'python3 restore.py'",
    "ssh their-laptop 'systemctl --user stop switch-core'",
  ]) {
    expect(sshHeavy(command, laptops)).not.toBeNull()
  }
})
