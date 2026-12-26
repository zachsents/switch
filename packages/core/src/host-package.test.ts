// An extension's old package goes with the thread free: 13,768 folders deleted on the core's thread
// as one was updated held it 5.1 s (Dec 22 02:38:20).
import { afterAll, expect, mock, test } from "bun:test"
import fs, { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import promises from "node:fs/promises"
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

/** What's left of the packages set aside in `folder`. */
const aside = (folder: string) =>
  readdirSync(folder)
    .filter((n) => n.includes(".old-"))
    .flatMap((n) => readdirSync(path.join(folder, n, "node_modules")))

test("an update deletes none of its old package: that goes after, with the thread free", async () => {
  const folder = mkdtempSync(path.join(root, "ext-"))
  const pkg = path.join(folder, "pkg")
  mkdirSync(path.join(pkg, "node_modules", "heavy"), { recursive: true })
  const from = source("light", { extension: { name: "light", main: "main.ts" } })
  // Its delete off the thread waits here for the update to be over. One on the thread wouldn't.
  const over = Promise.withResolvers<null>()
  const deletes: Promise<void>[] = []
  const real = { ...promises }
  const after = async (...args: Parameters<typeof promises.rm>) => {
    await over.promise
    await real.rm(...args)
  }
  const holding = {
    ...real,
    rm: async (...args: Parameters<typeof promises.rm>) => {
      const old = String(args[0]).includes(".old-")
      const deleting = old ? after(...args) : real.rm(...args)
      deletes.push(deleting)
      await deleting
    },
  }
  await mock.module("node:fs/promises", () => ({ ...holding, default: holding }))
  try {
    await Effect.runPromise(addPackage(pkg, from))
    expect(readdirSync(path.join(pkg, "node_modules"))).toEqual(["light"])
    expect(aside(folder)).toEqual(["heavy"])
    over.resolve(null)
    await Promise.all(deletes)
    expect(readdirSync(folder)).toEqual(["pkg"])
  } finally {
    await mock.module("node:fs/promises", () => ({ ...real, default: promises }))
  }
})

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
