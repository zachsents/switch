import { describe, expect, test } from "bun:test"
import net from "node:net"

import { Camera } from "./camera.ts"
import type { Eye } from "./camera.ts"
import { collapse, isUnreachable, Reach, realProbes } from "./reach.ts"
import type { Began, Ended, Probes } from "./reach.ts"

const NO_ROUTE = "Camera: Connection to tcp://192.0.2.10:322?timeout=0 failed: No route to host"

const fakeProbes = (): Probes & { calls: number } => {
  const p = {
    calls: 0,
    process: async () => {
      p.calls += 1
      return await Promise.resolve({
        pid: 10,
        ppid: 1,
        parent: "launchd",
        responsible: 9,
        responsibleAlive: false,
        responsibleCommand: null,
      })
    },
    extension: async () => await Promise.resolve({ ok: false, detail: "EHOSTUNREACH" }),
    child: async () => await Promise.resolve({ ok: false, detail: "No route to host" }),
    outside: async () => await Promise.resolve({ ok: true, detail: "succeeded" }),
    log: async () => await Promise.resolve(["denied 9"]),
  }
  return p
}

const watched = (online: () => boolean, probes: Probes = fakeProbes()) => {
  let now = 1_000_000
  const began: Began[] = []
  const ended: Ended[] = []
  const reach = new Reach({
    printer: "h2c",
    name: () => "H2C",
    host: () => "192.0.2.10",
    port: 322,
    online,
    began: (b) => {
      began.push(b)
    },
    ended: (e) => {
      ended.push(e)
    },
    probes,
    now: () => now,
  })
  return {
    reach,
    began,
    ended,
    advance: (ms: number) => {
      now += ms
    },
  }
}

const settle = async () => {
  await Bun.sleep(5)
}

describe("reach", () => {
  test("only unreachable failures count, not a refusal or a timeout", () => {
    expect(isUnreachable(NO_ROUTE)).toBe(true)
    expect(isUnreachable("connect EHOSTUNREACH 192.168.1.52:6000")).toBe(true)
    expect(
      isUnreachable("Camera port 322 is closed; turn on LAN Only Liveview on the printer"),
    ).toBe(false)
    expect(isUnreachable("Camera timed out")).toBe(false)
  })

  test("the same log message over and over is one line, at its last time, counted", () => {
    expect(
      collapse([
        "2026-12-11 12:30:02.824 E  UserEventAgent[561:3af7440] [com.apple.networkextension:] Failed to get the signing identifier for 65227: No such process",
        "2026-12-11 12:30:02.826 Df runningboardd[635:3af9c12] [com.apple.runningboard:process] Can't lookup pid 65227 because it does not exist",
        "2026-12-11 12:30:07.908 E  UserEventAgent[561:3afc442] [com.apple.networkextension:] Failed to get the signing identifier for 65227: No such process",
      ]),
    ).toEqual([
      "2026-12-11 12:30:02.826 Df runningboardd[635:3af9c12] [com.apple.runningboard:process] Can't lookup pid 65227 because it does not exist",
      "2026-12-11 12:30:07.908 E  UserEventAgent[561:3afc442] [com.apple.networkextension:] Failed to get the signing identifier for 65227: No such process (x2)",
    ])
  })

  test("two minutes unreachable with status up: one diagnosis, then one end when frames come", async () => {
    const probes = fakeProbes()
    const w = watched(() => true, probes)
    for (let i = 0; i < 24; i += 1) {
      w.reach.saw(NO_ROUTE)
      w.advance(5000)
    }
    await settle()
    expect(w.began).toHaveLength(0)
    w.reach.saw(NO_ROUTE)
    w.reach.tick()
    w.advance(5000)
    w.reach.saw(NO_ROUTE)
    await settle()
    expect(w.began).toHaveLength(1)
    expect(probes.calls).toBe(1)
    const [b] = w.began
    expect(b?.printer).toBe("h2c")
    expect(b?.ip).toBe("192.0.2.10")
    expect(b?.forMs).toBe(120_000)
    expect(b?.failures).toBe(25)
    expect(b?.diagnosis.process.responsible).toBe(9)
    expect(b?.diagnosis.probes.outside.ok).toBe(true)
    expect(b?.diagnosis.log).toEqual(["denied 9"])
    w.advance(60_000)
    w.reach.saw(null)
    w.reach.saw(null)
    await settle()
    expect(w.ended).toHaveLength(1)
    expect(w.ended[0]?.reason).toBe("camera works again")
    expect(w.ended[0]?.forMs).toBe(185_000)
    expect(w.began).toHaveLength(1)
  })

  test("nothing while the status connection is down too, and a streak cut by it starts over", async () => {
    let online = false
    const w = watched(() => online)
    for (let i = 0; i < 30; i += 1) {
      w.reach.saw(NO_ROUTE)
      w.advance(5000)
    }
    w.reach.tick()
    await settle()
    expect(w.began).toHaveLength(0)
    online = true
    w.reach.saw(NO_ROUTE)
    w.advance(60_000)
    w.reach.saw(NO_ROUTE)
    await settle()
    expect(w.began).toHaveLength(0)
  })

  test("an episode ends when the camera stops trying, and a new streak is a new episode", async () => {
    const w = watched(() => true)
    w.reach.saw(NO_ROUTE)
    w.advance(121_000)
    w.reach.saw(NO_ROUTE)
    await settle()
    expect(w.began).toHaveLength(1)
    w.advance(121_000)
    w.reach.tick()
    await settle()
    expect(w.ended.map((e) => e.reason)).toEqual(["camera stopped trying"])
    w.reach.saw(NO_ROUTE)
    w.advance(121_000)
    w.reach.saw(NO_ROUTE)
    await settle()
    expect(w.began).toHaveLength(2)
  })

  test.skipIf(process.platform !== "darwin")(
    "a fake camera that refuses: a real Camera's unreachable streak is diagnosed with real probes",
    async () => {
      // The fake camera: a port that refuses every connection.
      const server = net.createServer()
      const listening = Promise.withResolvers<undefined>()
      server.listen(0, "127.0.0.1", () => {
        listening.resolve(undefined)
      })
      await listening.promise
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      const closed = Promise.withResolvers<undefined>()
      server.close(() => {
        closed.resolve(undefined)
      })
      await closed.promise
      // The camera's own pulls fail as they did in the episodes.
      const eye: Eye = (_id, _signal, _onFrame, onEnd) => {
        setTimeout(() => {
          onEnd(`Camera: Connection to tcp://127.0.0.1:${port}?timeout=0 failed: No route to host`)
        }, 1)
      }
      const camera = new Camera("fake", eye)
      const began: Began[] = []
      const ended: Ended[] = []
      const reach = new Reach({
        printer: "fake",
        name: () => "Fake",
        host: () => "127.0.0.1",
        port,
        online: () => true,
        began: (b) => {
          began.push(b)
        },
        ended: (e) => {
          ended.push(e)
        },
        probes: realProbes,
        afterMs: 50,
      })
      camera.watch((p) => {
        reach.saw(p)
      })
      // Held, as a timelapse holds it: it tries again every 5 s.
      camera.hold()
      const until = Date.now() + 110_000
      while (began.length === 0 && Date.now() < until) {
        // Waiting on the real probes and the log.
        // oxlint-disable-next-line no-await-in-loop
        await Bun.sleep(100)
      }
      camera.stop()
      expect(began).toHaveLength(1)
      const d = began[0]?.diagnosis
      console.error(JSON.stringify(began[0], null, 2))
      expect(d?.process.pid).toBe(process.pid)
      expect(d?.process.responsible).toBeGreaterThan(0)
      expect(d?.probes.extension.ok).toBe(false)
      expect(d?.probes.extension.detail).toContain("ECONNREFUSED")
      expect(d?.probes.child.ok).toBe(false)
      expect(d?.probes.child.detail).toMatch(/refused/iu)
      expect(d?.probes.outside.ok).toBe(false)
      expect(d?.probes.outside.detail).toMatch(/refused/iu)
      expect(Array.isArray(d?.log)).toBe(true)
      reach.saw(null)
      await Bun.sleep(10)
      expect(ended.map((e) => e.reason)).toEqual(["camera works again"])
    },
    120_000,
  )
})
