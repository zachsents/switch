// Nov 30 to Dec 26 no hook of a session on a machine besides the core's ran: Claude Code refused its
// address. Its host relays them on loopback now, and a core that's away, slow or refusing never holds
// a call past the one wait.
import { afterEach, expect, test } from "bun:test"

import { hookRelay } from "./hook-relay.ts"

const stops: (() => Promise<void>)[] = []
afterEach(async () => {
  await Promise.all(
    stops.splice(0).map(async (stop) => {
      await stop()
    }),
  )
})

const coreOf = (fetch: (request: Request) => Response | Promise<Response>) => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch })
  stops.push(async () => {
    await server.stop(true)
  })
  return `http://127.0.0.1:${server.port}`
}

const relayTo = (core: string, waitMs?: number, quietMs?: number) => {
  const relay = hookRelay(core, waitMs, quietMs)
  stops.push(relay.stop)
  return `http://127.0.0.1:${relay.port}`
}

const ask = async (url: string) =>
  await fetch(url, { method: "POST", body: JSON.stringify({ tool_name: "Bash" }) })

const statusOf = async (url: string) => {
  const res = await ask(url)
  return res.status
}

test("a hook reaches the core whole, its token with it, and the answer comes back", async () => {
  const heard: string[] = []
  const at = relayTo(
    coreOf(async (request) => {
      const { pathname, search } = new URL(request.url)
      heard.push(`${pathname}${search} ${await request.text()}`)
      return Response.json({ said: 1 })
    }),
  )
  const res = await ask(`${at}/hooks/pre-tool?token=t`)
  expect(await res.json()).toEqual({ said: 1 })
  expect(heard).toEqual(['/hooks/pre-tool?token=t {"tool_name":"Bash"}'])
})

test("nothing but the two hooks passes, and the core's refusal comes back as it is", async () => {
  let asked = 0
  const at = relayTo(
    coreOf(() => {
      asked += 1
      return new Response(null, { status: 401 })
    }),
  )
  expect(await statusOf(`${at}/apps`)).toBe(404)
  expect(await statusOf(`${at}/hooks/pre-tool/../../blobs`)).toBe(404)
  const read = await fetch(`${at}/hooks/pre-tool`)
  expect(read.status).toBe(404)
  expect(asked).toBe(0)
  expect(await statusOf(`${at}/hooks/stop`)).toBe(401)
})

test("a core that's away is answered for at once", async () => {
  const at = relayTo("http://127.0.0.1:1", 5000)
  const start = performance.now()
  expect(await statusOf(`${at}/hooks/pre-tool`)).toBe(503)
  expect(performance.now() - start).toBeLessThan(1000)
})

test("a stalled core costs one wait, not one a call, and is asked again after", async () => {
  let asked = 0
  let stalled = true
  const at = relayTo(
    coreOf(async () => {
      asked += 1
      if (stalled) {
        await Bun.sleep(1000)
      }
      return Response.json({})
    }),
    100,
    300,
  )
  expect(await statusOf(`${at}/hooks/pre-tool`)).toBe(503)
  stalled = false
  const start = performance.now()
  expect(await statusOf(`${at}/hooks/pre-tool`)).toBe(503)
  expect(performance.now() - start).toBeLessThan(80)
  expect(asked).toBe(1)
  await Bun.sleep(320)
  expect(await statusOf(`${at}/hooks/pre-tool`)).toBe(200)
})
