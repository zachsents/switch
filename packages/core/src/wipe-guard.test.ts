// On every Mac (and Linux) that runs turns, an agent's delete of the disk's root, a folder at its
// top, the home folder or a folder directly in it is refused: by the rm, mv, find, rsync and trash
// stand-ins, which see each target as it expanded, and by the hook, for the turn's command line.
// On Dec 7 `[ -n "$f" ] && cd "$(mktemp -d)" && …; rm -rf "$PWD"` ran with `f` empty, so the cd
// never happened and rm took the home folder. Here a home folder of its own stands in for it.
import { afterAll, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { removeWithin } from "switch-ext-kit"

import { allowFileOf, guardOf } from "./guard.ts"

const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "wipe-guard-")))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const home = path.join(dir, "home")
const host = path.join(dir, "host")

/** A home folder with work in it, made again before each run. */
const fill = () => {
  for (const sub of ["code/app/src", "Library/Keychains", "scratch/old", ".switch"]) {
    mkdirSync(path.join(home, sub), { recursive: true })
  }
  writeFileSync(path.join(home, "code/app/src/main.ts"), "work\n")
  writeFileSync(path.join(home, "note.log"), "scratch\n")
}

const sh = (bin: string, script: string) => {
  const out = Bun.spawnSync(["/bin/sh", "-c", script], {
    cwd: home,
    env: { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home },
  })
  return { code: out.exitCode, stderr: out.stderr.toString() }
}

const intact = () =>
  existsSync(path.join(home, "code/app/src/main.ts")) &&
  existsSync(path.join(home, "Library/Keychains"))

for (const [name, provides, platform] of [
  ["a Mac", ["always-on"], "darwin"],
  ["a Mac that provides no-builds", ["always-on", "no-builds"], "darwin"],
  ["the user's laptop", ["personal"], "darwin"],
  ["Linux", ["always-on"], "linux"],
] as const) {
  test(`on ${name}, a turn's rm -rf of the home folder is refused however it expanded`, () => {
    const guard = guardOf(host, provides, platform)
    const bin = guard?.bin ?? ""
    expect(guard?.hook).toContain("--allow=")
    for (const script of [
      'rm -rf "$HOME/$EMPTY"',
      'f=; [ -n "$f" ] && cd "$(mktemp -d)" && true; rm -rf "$PWD"',
      "rm -rf ~/code",
      "rm -rf ./",
      "echo code | xargs rm -rf",
      'mv "$HOME/Library" /tmp/away',
      "find . -delete",
      'rsync -a --delete /var/empty/ "$HOME/"',
      "rm -rf /",
    ]) {
      fill()
      const r = sh(bin, script)
      // GNU xargs says 123 for a command that failed; BSD's passes its 1 on.
      const code = r.code === 123 && script.includes("xargs") ? 1 : r.code
      expect({ script, code, intact: intact() }).toEqual({ script, code: 1, intact: true })
      expect(r.stderr).toContain("Refused: ")
    }
  })

  test(`on ${name}, a delete below the home folder's own folders runs`, () => {
    const bin = guardOf(host, provides, platform)?.bin ?? ""
    fill()
    const r = sh(
      bin,
      'rm -rf ~/scratch/old note.log && d=$(mktemp -d) && touch "$d/x" && rm -rf "$d" && [ ! -e "$d" ] && find code -name "*.ts" -delete',
    )
    expect(r).toEqual({ code: 0, stderr: "" })
    expect(existsSync(path.join(home, "scratch/old"))).toBe(false)
    expect(existsSync(path.join(home, "note.log"))).toBe(false)
    expect(existsSync(path.join(home, "code/app/src/main.ts"))).toBe(false)
    expect(intact()).toBe(false)
  })
}

test("a folder in the allow file may go whole", () => {
  const bin = guardOf(host, ["always-on"], "darwin")?.bin ?? ""
  fill()
  writeFileSync(allowFileOf(host), `${path.join(home, "scratch")}\n`)
  expect(sh(bin, "rm -rf ~/scratch").code).toBe(0)
  expect(existsSync(path.join(home, "scratch"))).toBe(false)
  expect(sh(bin, "rm -rf ~/code").code).toBe(1)
  rmSync(allowFileOf(host))
})

const main = path.join(import.meta.dir, "main.ts")
const hook = (command: string, mode: string) => {
  const out = Bun.spawnSync(
    [process.execPath, main, "guard", `--allow=${allowFileOf(host)}`, mode],
    {
      stdin: Buffer.from(JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: home })),
      env: { PATH: "/usr/bin:/bin", HOME: home },
    },
  )
  const said = out.stdout.toString()
  return said === ""
    ? null
    : (/"permissionDecisionReason":"(?<why>[^"]*)/u.exec(said)?.groups?.why ?? said)
}

test("the hook refuses the turn's command line before it runs, in every mode", () => {
  fill()
  for (const mode of ["--wipes", "--no-builds", "elsewhere"]) {
    for (const command of [
      'rm -rf "$HOME/$EMPTY"',
      'f=$(find ~/Downloads -name "x*" | head -1); [ -n "$f" ] && cd "$(mktemp -d)" && unzip -q "$f"; rm -rf "$PWD"',
      "sh -c 'rm -rf ~'",
      "/bin/rm -rf ~/code",
      'd=$(mktemp -d); /bin/rm -rf "$d"',
      "find ~ -delete",
      "rm -rf /Users",
    ]) {
      expect({ mode, command, why: hook(command, mode)?.slice(0, 9) }).toEqual({
        mode,
        command,
        why: "Refused: ",
      })
    }
    for (const command of [
      "rm -rf ~/scratch/old",
      'd=$(mktemp -d); rm -rf "$d"',
      "rm note.log",
      "find ~ -name '*.pyc' -delete",
      "cd /tmp && rm -rf code",
    ]) {
      expect({ mode, command, why: hook(command, mode) }).toEqual({ mode, command, why: null })
    }
  }
  // Each case starts the core's main once: seconds apiece on a small machine.
}, 120_000)

test("Switch's own deletes go only below the root they meant", () => {
  fill()
  const root = path.join(home, "scratch")
  expect(() => {
    removeWithin(root, path.join(root, ""))
  }).toThrow("isn't inside")
  expect(() => {
    removeWithin(root, path.dirname(""))
  }).toThrow("isn't inside")
  expect(() => {
    removeWithin(home, path.join(home, "code"), home)
  }).toThrow("Refused")
  expect(() => {
    removeWithin(dir, home, home)
  }).toThrow("Refused")
  expect(intact()).toBe(true)
  removeWithin(root, path.join(root, "old"), home)
  expect(existsSync(path.join(root, "old"))).toBe(false)
})
