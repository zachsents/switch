// Dec 12 11:36: a Mac woke from sleep mid-download of a release fetched ahead, the socket reset, and
// the host filed two errors (the fetch ahead, then the swap) for one dropped download.
import { expect, test } from "bun:test"

import { fetchedAhead, retried, UnreachedError } from "./release.ts"

const unreached = () => new UnreachedError("The core went away mid-download: ECONNRESET")

const failsWith = async (error: Error) => {
  await Bun.sleep(0)
  throw error
}

const waiting = (waits: number[]) => async (ms: number) => {
  await Bun.sleep(0)
  waits.push(ms)
}

test("a dropped download is tried again after each wait, and the build that comes is taken", async () => {
  const waits: number[] = []
  let calls = 0
  const got = await retried(
    async () => {
      calls += 1
      if (calls < 3) {
        return await failsWith(unreached())
      }
      return "hash"
    },
    [10, 20, 40],
    waiting(waits),
  )
  expect(got).toBe("hash")
  expect(waits).toEqual([10, 20])
})

test("tries are bounded: the last error comes up once the waits are spent", async () => {
  let calls = 0
  const waits: number[] = []
  const failing = retried(
    async () => {
      calls += 1
      return await failsWith(unreached())
    },
    [1, 2],
    waiting(waits),
  )
  expect(await failing.catch((error: unknown) => error)).toBeInstanceOf(UnreachedError)
  expect(calls).toBe(3)
  expect(waits).toEqual([1, 2])
})

test("a build's own failure isn't tried again", async () => {
  let calls = 0
  const waits: number[] = []
  const failing = retried(
    async () => {
      calls += 1
      return await failsWith(new Error("The core gave no build (404)"))
    },
    [1, 2],
    waiting(waits),
  )
  expect(await failing.catch((error: unknown) => error)).toBeInstanceOf(Error)
  expect(calls).toBe(1)
  expect(waits).toEqual([])
})

test("a fetch ahead the core stayed away from is no error, any other is", async () => {
  expect(
    await fetchedAhead(async () => {
      await Bun.sleep(0)
    }),
  ).toBe("staged")
  expect(await fetchedAhead(async () => await failsWith(unreached()))).toBe("unreached")
  const other = fetchedAhead(async () => await failsWith(new Error("Its SHA-256 is wrong")))
  expect(await other.catch(String)).toContain("SHA-256")
})
