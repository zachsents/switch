import { afterEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { Camera, makeRtspsEye } from "./camera.ts"
import { fakeSpawner } from "./testing.ts"
import { carryOver, Recorders } from "./timelapse.ts"
import type { Host, Recording } from "./timelapse.ts"

const conn = { host: "192.0.2.10", serial: "31B8AP000000000", accessCode: "a1b2C3d4" }
const jpeg = (n: number) => Buffer.from([0xff, 0xd8, n % 256, 0xff, 0xd9])
const dirs: string[] = []
const fresh = () => {
  const d = mkdtempSync(path.join(tmpdir(), "timelapse-"))
  dirs.push(d)
  return d
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    chmodSync(d, 0o755)
    for (const f of readdirSync(d, { recursive: true, withFileTypes: true })) {
      if (f.isDirectory()) {
        chmodSync(path.join(f.parentPath, f.name), 0o755)
      }
    }
    rmSync(d, { recursive: true, force: true })
  }
})

/** A recording kept before a restart, three frames in, on a drive (`old`) new recordings no longer go to. */
const kept = (old: string): Recording => {
  const frames = path.join(old, "2026-12-10_0331_h2c_KF-TEST-base.frames")
  mkdirSync(frames, { recursive: true })
  for (const n of [0, 1, 2]) {
    writeFileSync(path.join(frames, `${String(n).padStart(5, "0")}.jpg`), jpeg(n))
  }
  return {
    printer: "h2c",
    source: "KF-TEST-base.gcode.3mf",
    frames,
    out: frames.replace(/\.frames$/u, ".mp4"),
    interval: 0.02,
    started: 1,
    job: "h2c-1",
  }
}

/** The frames folder the state file keeps for h2c. */
const framesKept = (state: string) => {
  const all: unknown = JSON.parse(readFileSync(path.join(state, "timelapses.json"), "utf-8"))
  const h2c: unknown = typeof all === "object" && all !== null && "h2c" in all ? all.h2c : undefined
  return typeof h2c === "object" && h2c !== null && "frames" in h2c ? h2c.frames : undefined
}

/** Resolves once `ok` holds, or after `ms`. */
const until = async (ok: () => boolean, ms: number): Promise<void> => {
  if (ok() || ms <= 0) {
    return
  }
  await Bun.sleep(20)
  await until(ok, ms - 20)
}

describe("timelapse", () => {
  test("a kept recording on a read-only drive moves to the new folder, the old one left as it was", () => {
    const old = fresh()
    const root = fresh()
    const rec = kept(old)
    chmodSync(rec.frames, 0o555)
    chmodSync(old, 0o555)
    const moved = carryOver(rec, root)
    expect(path.dirname(moved.frames)).toBe(root)
    expect(path.basename(moved.frames)).toBe(path.basename(rec.frames))
    expect(moved.out).toBe(path.join(root, "2026-12-10_0331_h2c_KF-TEST-base.mp4"))
    expect(readdirSync(moved.frames).toSorted()).toEqual(["00000.jpg", "00001.jpg", "00002.jpg"])
    expect(readdirSync(rec.frames)).toHaveLength(3)
    expect(moved.job).toBe("h2c-1")
  })

  test("one already in the folder new recordings go to stays where it is", () => {
    const root = fresh()
    const rec = kept(root)
    expect(carryOver(rec, root)).toEqual(rec)
  })

  test("after a restart, a recording waits for its printer, then carries on in the new folder", async () => {
    const old = fresh()
    const root = fresh()
    const state = fresh()
    const rec = kept(old)
    writeFileSync(path.join(state, "timelapses.json"), JSON.stringify({ h2c: rec }))
    let n = 10
    let giving: ReturnType<typeof setInterval> | undefined
    const { spawner } = fakeSpawner(({ out }) => {
      giving = setInterval(() => {
        n += 1
        out(jpeg(n))
      }, 5)
    })
    const camera = new Camera("h2c", makeRtspsEye({ spawner, read: () => conn }))
    let added = false
    const host: Host = {
      raw: () => (added ? { gcode_state: "RUNNING" } : undefined),
      camera: (id) => {
        if (!added) {
          throw new Error(`No printer ${id}`)
        }
        return camera
      },
      name: () => "Delta",
      job: () => "h2c-1",
      timelapse: () => {},
      emit: () => {},
    }
    const recorders = new Recorders(host, state, () => root)
    recorders.resume()
    // Not yet: the printer isn't set up, and the recording is still kept for when it is.
    expect(recorders.recording("h2c")).toBe(false)
    expect(framesKept(state)).toBe(rec.frames)

    added = true
    recorders.adopt("h2c")
    expect(recorders.recording("h2c")).toBe(true)
    const frames = path.join(root, path.basename(rec.frames))
    const shots = () => readdirSync(frames).filter((f) => f.endsWith(".jpg"))
    await until(() => shots().length >= 5, 2000)
    expect(shots().length).toBeGreaterThanOrEqual(5)
    expect(shots().toSorted().slice(0, 3)).toEqual(["00000.jpg", "00001.jpg", "00002.jpg"])
    expect(existsSync(rec.frames)).toBe(false)
    expect(framesKept(state)).toBe(frames)

    // Stopped, its encoding fails here (no library on the PATH): reported, not thrown.
    const path0 = process.env.PATH
    process.env.PATH = "/nonexistent"
    try {
      await recorders.stop("h2c")
    } finally {
      process.env.PATH = path0
    }
    camera.stop()
    clearInterval(giving)
    expect(recorders.recording("h2c")).toBe(false)
  })
})
