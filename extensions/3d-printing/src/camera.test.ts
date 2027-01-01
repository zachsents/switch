import { describe, expect, test } from "bun:test"

import { Camera, eyeFor, makeRtspsEye, rtspsEye, shapeOf, tlsEye } from "./camera.ts"
import { fakeSpawner } from "./testing.ts"

const conn = { host: "192.0.2.10", serial: "31B8AP000000000", accessCode: "a1b2C3d4" }
const jpegN = (n: number) => Buffer.from([0xff, 0xd8, n, 0xff, 0xd9])

/** A JPEG's start, a table of its own, then its frame header. */
const header = (width: number, height: number) => {
  const size = Buffer.alloc(4)
  size.writeUInt16BE(height, 0)
  size.writeUInt16BE(width, 2)
  const start = [0xff, 0xd8, 0xff, 0xdb, 0, 4, 1, 2, 0xff, 0xc0, 0, 11, 8]
  return Buffer.from([...start, ...size, 1, 1, 0x11, 0, 0xff, 0xd9])
}

describe("camera", () => {
  test("H2C and X1C and P2S get the RTSPS camera, P1S and A1 the port-6000 one", () => {
    expect(eyeFor("H2C")).toBe(rtspsEye)
    expect(eyeFor("X1C")).toBe(rtspsEye)
    expect(eyeFor("P1S")).toBe(tlsEye)
    expect(eyeFor("A1")).toBe(tlsEye)
    expect(eyeFor("P2S")).toBe(rtspsEye)
  })

  test("its shape is its frame's own, and its model's until there's one", async () => {
    expect(shapeOf(header(1680, 1080))).toBe(1680 / 1080)
    expect(shapeOf(jpegN(1))).toBeUndefined()
    const { spawner } = fakeSpawner(({ out, close }) => {
      out(header(1280, 720))
      close(0)
    })
    const camera = new Camera("h2c", makeRtspsEye({ spawner, read: () => conn }), "H2C")
    expect(camera.shape).toBe(1680 / 1080)
    await camera.frame()
    camera.stop()
    expect(camera.shape).toBe(16 / 9)
    expect(new Camera("p1s", tlsEye, "P1S").shape).toBe(16 / 9)
  })

  test("an RTSPS camera gives every frame from one session, which ends when let go", async () => {
    let more: (() => void) | undefined
    const { spawner, calls } = fakeSpawner(({ out }) => {
      out(jpegN(1))
      more = () => {
        out(jpegN(2))
      }
    })
    const camera = new Camera("h2c", makeRtspsEye({ spawner, read: () => conn }))
    const first = await camera.frame()
    expect(first?.source).toBe("live")
    expect(first?.jpeg[2]).toBe(1)
    more?.()
    const later = await camera.frame()
    expect(later?.source).toBe("live")
    expect(later?.jpeg[2]).toBe(2)
    expect(calls).toHaveLength(1)
    camera.stop()
    expect(camera.latest?.source).toBe("kept")
    await Bun.sleep(0)
    expect(calls[0]?.closed).toBe(true)
  })

  test("a new session waits until the last one's ffmpeg has exited, though it ignores SIGTERM", async () => {
    const { spawner, calls } = fakeSpawner(({ out }) => {
      out(jpegN(1))
    }, "SIGKILL")
    const open: number[] = []
    const counted: typeof spawner = (cmd, args) => {
      open.push(calls.filter((c) => !c.closed).length)
      return spawner(cmd, args)
    }
    const camera = new Camera("h2c", makeRtspsEye({ spawner: counted, read: () => conn }))
    await camera.frame()
    camera.stop()
    const again = await camera.frame()
    expect(again?.source).toBe("live")
    camera.stop()
    expect(open).toEqual([0, 0])
  })

  test("a camera that goes silent ends the session, and says so once it has", async () => {
    const { spawner, calls } = fakeSpawner(({ out }) => {
      out(jpegN(1))
    }, "SIGKILL")
    const ended = Promise.withResolvers<string>()
    const eye = makeRtspsEye({ spawner, silentMs: 20, read: () => conn })
    eye("h2c", new AbortController().signal, () => {}, ended.resolve)
    expect(await ended.promise).toBe("Camera timed out")
    expect(calls[0]?.closed).toBe(true)
  })

  test("a failing RTSPS camera shows no frame and says why, without the code", async () => {
    const { spawner } = fakeSpawner(({ err, close }) => {
      err(Buffer.from(`rtsps://bblp:${conn.accessCode}@x:322 Connection refused\n`))
      close(1)
    })
    const camera = new Camera("h2c", makeRtspsEye({ spawner, read: () => conn }))
    const frame = await camera.frame()
    camera.stop()
    expect(frame).toBeUndefined()
    expect(camera.problem).toContain("LAN Only Liveview")
    expect(camera.problem).not.toContain(conn.accessCode)
  })

  test("after a failure, a kept frame is never passed off as live", async () => {
    let fail: (() => void) | undefined
    const { spawner } = fakeSpawner(({ out, close }) => {
      out(jpegN(7))
      fail = () => {
        close(1)
      }
    })
    const camera = new Camera("h2c", makeRtspsEye({ spawner, read: () => conn }))
    const first = await camera.frame()
    expect(first?.source).toBe("live")
    fail?.()
    await Bun.sleep(0)
    expect(camera.latest?.source).toBe("kept")
    camera.stop()
  })
})
