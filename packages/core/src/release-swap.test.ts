// Dec 18 19:27: a core restart dropped a Mac host's link after its swap had renamed the new bundle
// in, before it exited. The link came back, the swap ran again, set the new bundle aside, found
// nothing staged and failed with a bare ENOENT, and the host stayed on the old release.
import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { swapIn } from "./release.ts"

const setup = (release: string) => {
  const root = mkdtempSync(path.join(tmpdir(), "swap-"))
  const live = path.join(root, "Apps", "Host.app")
  const fresh = path.join(root, "staged", release, "Host.app")
  const old = path.join(root, "retired", "old", "Host.app")
  mkdirSync(live, { recursive: true })
  writeFileSync(path.join(live, "release"), "old")
  mkdirSync(fresh, { recursive: true })
  writeFileSync(path.join(fresh, "release"), "new")
  return { root, paths: { live, fresh, old } }
}

test("a staged bundle goes in and the live one is set aside", async () => {
  const { root, paths } = setup("new")
  await swapIn(paths, false)
  expect(readFileSync(path.join(paths.live, "release"), "utf-8")).toBe("new")
  expect(readFileSync(path.join(paths.old, "release"), "utf-8")).toBe("old")
  rmSync(root, { recursive: true })
})

test("a swap asked again after it went in leaves the new bundle where it is", async () => {
  const { root, paths } = setup("new")
  await swapIn(paths, false)
  await swapIn(paths, true)
  expect(readFileSync(path.join(paths.live, "release"), "utf-8")).toBe("new")
  expect(readFileSync(path.join(paths.old, "release"), "utf-8")).toBe("old")
  rmSync(root, { recursive: true })
})

test("a missing staged bundle says what is there, and the live bundle never moves", async () => {
  const { root, paths } = setup("new")
  rmSync(path.dirname(paths.fresh), { recursive: true })
  const gone = await swapIn(paths, false).catch(String)
  expect(gone).toContain("its folder is gone too")
  expect(gone).toContain(paths.fresh)
  mkdirSync(path.dirname(paths.fresh), { recursive: true })
  writeFileSync(path.join(path.dirname(paths.fresh), "bundle.zip"), "")
  const partial = await swapIn(paths, false).catch(String)
  expect(partial).toContain("its folder holds bundle.zip")
  expect(readFileSync(path.join(paths.live, "release"), "utf-8")).toBe("old")
  expect(existsSync(path.dirname(paths.old))).toBe(false)
  rmSync(root, { recursive: true })
})
