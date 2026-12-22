// What a stall waited on in the kernel is read from the core's thread's own /proc entries, kept
// to kernel function names, and summed over the stall's span alone.
import { expect, test } from "bun:test"

import { doingOf, look, stateOf, summary } from "./kernel-waits.ts"

test("a thread's state is read after its name, whatever the name holds", () => {
  expect(stateOf("1234 (switch) S 1 1234 1234 0 -1")).toBe("S")
  expect(stateOf("1234 (bun (worker) x) D 1 1234")).toBe("D")
})

test("a stall's span alone is summed, the most seen first, names only", () => {
  const samples = [
    { at: 900, state: "S", wchan: "ep_poll", doing: "call 281" },
    { at: 1000, state: "D", wchan: "folio_wait_bit_common", doing: "fault" },
    { at: 1020, state: "D", wchan: "folio_wait_bit_common", doing: "fault" },
    { at: 1030, state: "D", wchan: "folio_wait_bit_common", doing: "pread .db" },
    { at: 1040, state: "R", wchan: "0", doing: "running" },
    { at: 1060, state: "S", wchan: "/some/path", doing: "call 202" },
    { at: 2000, state: "S", wchan: "ep_poll", doing: "call 281" },
  ]
  expect(summary(samples, 1000, 1060)).toEqual({
    samples: 5,
    top: [
      ["D folio_wait_bit_common fault", 2],
      ["D folio_wait_bit_common pread .db", 1],
      ["R 0 running", 1],
      ["S ? call 202", 1],
    ],
  })
})

test("a page fault is told from a read, and a file is only its kind", () => {
  const files = new Map([
    [31, "/home/someone/.switch/brain.db-wal"],
    [32, "/home/someone/.switch/blobs/ab/abcdef"],
    [33, "socket:[12345]"],
  ])
  const fileOf = (fd: number) => {
    const f = files.get(fd)
    if (f === undefined) {
      throw new Error("closed")
    }
    return f
  }
  const doing = (line: string, arch: NodeJS.Architecture = "x64") => doingOf(line, fileOf, arch)
  expect(doing("running\n")).toBe("running")
  expect(doing("-1 0x7ffee88e3148 0x754d250a04c6\n")).toBe("fault")
  expect(doing("17 0x1f 0x7f00 0x1000 0x2000 0x0 0x0 0x7ffe 0x754d\n")).toBe("pread .db-wal")
  expect(doing("40 0x21 0x20 0x0 0x10000 0x0 0x0 0x7ffe 0x754d\n")).toBe("sendfile file")
  expect(doing("0 0x21 0x7f00 0x1000 0x0 0x0 0x0 0x7ffe 0x754d\n")).toBe("read socket")
  expect(doing("0 0x99 0x7f00 0x1000 0x0 0x0 0x0 0x7ffe 0x754d\n")).toBe("read")
  expect(doing("281 0x5 0x7f00 0x400 0x0 0x0 0x0 0x7ffe 0x754d\n")).toBe("call 281")
  // Another machine's numbers name other calls.
  expect(doing("17 0x1f 0x7f00 0x1000 0x2000 0x0 0x0 0x7ffe 0x754d\n", "arm64")).toBe("call 17")
  expect(doing("")).toBe("?")
})

test.skipIf(process.platform !== "linux")("this thread can be looked at from another", async () => {
  const here = look(process.pid, process.pid, 1)
  expect(here?.state).toMatch(/^[RSD]$/u)
  // As stall-kernel.ts does: from a thread of its own, while this one is held in a call.
  const other = new Worker(new URL("kernel-waits.fixture.js", import.meta.url))
  const { promise, resolve } = Promise.withResolvers<unknown>()
  other.addEventListener("message", (e: MessageEvent<unknown>) => {
    resolve(e.data)
  })
  Bun.sleepSync(300)
  expect(await promise).toMatch(/call \d+/u)
  other.terminate()
})

test.skipIf(process.platform === "linux")("off Linux there's nothing to look at", () => {
  expect(look(process.pid, process.pid, 1)).toBeNull()
})
