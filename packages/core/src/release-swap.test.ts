// Dec 18 19:27: a core restart dropped a Mac host's link after its swap had renamed the new bundle
// in, before it exited. The link came back, the swap ran again, set the new bundle aside, found
// nothing staged and failed with a bare ENOENT, and the host stayed on the old release.
import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { oneSwap, swapIn } from "./release.ts"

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
  await swapIn(paths)
  expect(readFileSync(path.join(paths.live, "release"), "utf-8")).toBe("new")
  expect(readFileSync(path.join(paths.old, "release"), "utf-8")).toBe("old")
  rmSync(root, { recursive: true })
})

// Dec 25 21:44: a core restart dropped the link while a take waited on a slow download. The next
// link's take waited on the same one, and as it ended both swapped: the second deleted the bundle the
// first had set aside, the one running, and failed, so the host stayed on the old release.
test("two takes at once, and one after, are one swap, and both end well", async () => {
  const { root, paths } = setup("new")
  const downloaded = Promise.withResolvers<null>()
  const swap = oneSwap(async () => {
    await swapIn(paths)
  })
  const take = async () => {
    await downloaded.promise
    await swap("new")
  }
  const takes = Promise.all([take(), take()])
  downloaded.resolve(null)
  await takes
  await swap("new")
  expect(readFileSync(path.join(paths.live, "release"), "utf-8")).toBe("new")
  expect(readFileSync(path.join(paths.old, "release"), "utf-8")).toBe("old")
  rmSync(root, { recursive: true })
})

test("another release waits for the swap under way, even one that fails", async () => {
  const order: string[] = []
  const swap = oneSwap(async (release) => {
    order.push(`${release} begins`)
    await Bun.sleep(5)
    order.push(`${release} ends`)
    if (release === "a") {
      throw new Error("a failed")
    }
  })
  const [a] = await Promise.allSettled([swap("a"), swap("b")])
  expect(a.status).toBe("rejected")
  expect(order).toEqual(["a begins", "a ends", "b begins", "b ends"])
})

test("a bundle set aside before is never deleted by a swap: the live one goes beside it", async () => {
  const { root, paths } = setup("new")
  mkdirSync(paths.old, { recursive: true })
  writeFileSync(path.join(paths.old, "release"), "running")
  const old = await swapIn(paths)
  expect(readFileSync(path.join(paths.old, "release"), "utf-8")).toBe("running")
  expect(readFileSync(path.join(old, "release"), "utf-8")).toBe("old")
  expect(path.dirname(path.dirname(old))).toBe(path.dirname(paths.old))
  expect(readFileSync(path.join(paths.live, "release"), "utf-8")).toBe("new")
  rmSync(root, { recursive: true })
})

test("a missing staged bundle says what is there, and the live bundle never moves", async () => {
  const { root, paths } = setup("new")
  rmSync(path.dirname(paths.fresh), { recursive: true })
  const gone = await swapIn(paths).catch(String)
  expect(gone).toContain("its folder is gone too")
  expect(gone).toContain(paths.fresh)
  mkdirSync(path.dirname(paths.fresh), { recursive: true })
  writeFileSync(path.join(path.dirname(paths.fresh), "bundle.zip"), "")
  const partial = await swapIn(paths).catch(String)
  expect(partial).toContain("its folder holds bundle.zip")
  expect(readFileSync(path.join(paths.live, "release"), "utf-8")).toBe("old")
  expect(existsSync(path.dirname(paths.old))).toBe(false)
  rmSync(root, { recursive: true })
})
