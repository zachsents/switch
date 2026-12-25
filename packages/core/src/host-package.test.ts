// An extension's old package goes with the thread free: 13,768 folders deleted on the core's thread
// as one was updated held it 5.1 s (Dec 22 02:38:20).
import { afterAll, expect, mock, test } from "bun:test"
import fs, { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"

import { localMachine } from "@switch/agent"
import { writeFileAtomic } from "@switch/brain/files"

import { addPackage, runsAbove } from "./host.ts"

const root = mkdtempSync(path.join(tmpdir(), "host-package-"))
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

/** A package of its own to add, from a folder here: nothing is fetched. */
const source = (name: string, extra: object) => {
  const dir = path.join(root, `from-${name}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name, version: "1.0.0", ...extra }),
  )
  return dir
}

const FOLDERS = 8000
const fill = (dir: string) => {
  for (let i = 0; i < FOLDERS; i += 1) {
    const at = path.join(dir, "node_modules", `p${i % 100}`, `d${i}`)
    mkdirSync(at, { recursive: true })
    writeFileSync(path.join(at, "f"), "")
  }
}

/** The longest the event loop went without a 10 ms timer firing while `run` ran. */
const heldWhile = async (run: () => unknown) => {
  let last = performance.now()
  let worst = 0
  const timer = setInterval(() => {
    const now = performance.now()
    worst = Math.max(worst, now - last)
    last = now
  }, 10)
  try {
    await Bun.sleep(30)
    await run()
    await Bun.sleep(30)
    return worst
  } finally {
    clearInterval(timer)
  }
}

const folderGone = async (folder: string, tries = 600): Promise<boolean> => {
  if (!readdirSync(folder).some((n) => n.includes(".old-"))) {
    return true
  }
  if (tries === 0) {
    return false
  }
  await Bun.sleep(50)
  return await folderGone(folder, tries - 1)
}

/** How long an update held the thread as its old package went, for each ms deleting it there takes. */
const heldByUpdate = async (tries = 4): Promise<number> => {
  const measured = mkdtempSync(path.join(root, "measured-"))
  fill(measured)
  const here = await heldWhile(() => {
    rmSync(measured, { recursive: true })
  })
  const folder = mkdtempSync(path.join(root, "ext-"))
  const pkg = path.join(folder, "pkg")
  fill(pkg)
  const from = source("light", { extension: { name: "light", main: "main.ts" } })
  const there = await heldWhile(async () => {
    await Effect.runPromise(addPackage(pkg, from))
    // The new one is in place at once, the old one still going or gone.
    expect(readdirSync(path.join(pkg, "node_modules"))).toEqual(["light"])
    expect(await folderGone(folder)).toBe(true)
  })
  // A busy machine stalls the thread too, though not each time: Dec 25, 460 ms of it failed a commit
  // that had passed two minutes before.
  const share = there / here
  return share < 0.5 || tries === 1 ? share : await heldByUpdate(tries - 1)
}

test("an update's old package is deleted with the thread free", async () => {
  expect(await heldByUpdate()).toBeLessThan(0.5)
}, 120_000)

const above = async (dir: string) => await Effect.runPromise(runsAbove(dir))

test("an extension runs above agents' work unless its package says it's heavy, or can't be read", async () => {
  expect(await above(source("a", { extension: { name: "a", main: "m.ts" } }))).toBe(true)
  expect(await above(source("b", { extension: { name: "b", main: "m.ts", heavy: true } }))).toBe(
    false,
  )
  expect(await above(path.join(root, "none"))).toBe(false)
})

test("a process's record waits for no flush of the disk", async () => {
  let flushes = 0
  const real = { ...fs }
  const counting = {
    ...real,
    fsyncSync: (fd: number) => {
      flushes += 1
      real.fsyncSync(fd)
    },
  }
  await mock.module("node:fs", () => ({ ...counting, default: counting }))
  try {
    const machine = localMachine(path.join(root, "machine"))
    const proc = await Effect.runPromise(machine.spawn(["/bin/echo"], { cwd: root, env: {} }))
    await proc.exited
    expect(flushes).toBe(0)
    // One that must outlive a power cut still does: the count is real.
    writeFileAtomic(path.join(root, "kept"), "")
    expect(flushes).toBe(1)
  } finally {
    await mock.module("node:fs", () => ({ ...real, default: fs }))
  }
})
