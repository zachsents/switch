// An approved send that rsynced 320 MB before it answered was cut at the client's default 60 s and
// reported "Couldn't reach it", while it went through 44 s later (Nov 23). A tool's progress keeps
// its call open; one silent too long answers that it may still have gone through.
import { expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server"

import { callersFault, lostLink } from "./failing.ts"
import { runTool } from "./gateway.ts"

const SILENCE_MS = 100

/** A tool that answers after `forMs`, saying how it's going every `everyMs` when asked to. */
const linked = async (forMs: number, everyMs: number) => {
  const mcp = new McpServer({ name: "slow", version: "1" }, { capabilities: { tools: {} } })
  mcp.server.setRequestHandler("tools/list", () => ({ tools: [] }))
  mcp.server.setRequestHandler("tools/call", async (request, ctx) => {
    const token = request.params._meta?.progressToken
    let step = 0
    const ticking = setInterval(() => {
      step += 1
      if (token !== undefined) {
        ctx.mcpReq
          .notify({
            method: "notifications/progress",
            params: { progressToken: token, progress: step },
          })
          .catch(() => {
            /* the caller went */
          })
      }
    }, everyMs)
    await Bun.sleep(forMs)
    clearInterval(ticking)
    return { content: [{ type: "text", text: "sent" }] }
  })
  const [near, far] = InMemoryTransport.createLinkedPair()
  await mcp.connect(far)
  const client = new Client({ name: "switch", version: "1" })
  await client.connect(near)
  return client
}

test("a call that says how it's going runs past the silence to its answer", async () => {
  const client = await linked(SILENCE_MS * 3, SILENCE_MS / 2)
  const result = await runTool(client, { name: "send", arguments: {} }, SILENCE_MS)
  expect(result.isError).not.toBe(true)
  expect(result.content).toEqual([{ type: "text", text: "sent" }])
})

test("a silent call times out saying it may still have gone through", async () => {
  const client = await linked(SILENCE_MS * 3, SILENCE_MS * 10)
  const result = await runTool(client, { name: "send", arguments: {} }, SILENCE_MS)
  expect(result.isError).toBe(true)
  const [first] = result.content
  expect(first?.type === "text" && first.text).toContain("may still have gone through")
})

// Dec 8: the mini dropped off the network at 22:33; printers' status calls in flight ended
// "Connection closed" and three in a row raised "its tools keep failing", while the machine's going
// was the trouble, recorded on its own. A call whose link closes under it isn't the tools failing.
test("a call whose link closes under it is a lost link, not its tools failing", async () => {
  const mcp = new McpServer({ name: "going", version: "1" }, { capabilities: { tools: {} } })
  mcp.server.setRequestHandler("tools/list", () => ({ tools: [] }))
  mcp.server.setRequestHandler("tools/call", async () => {
    await mcp.close()
    return { content: [] }
  })
  const [near, far] = InMemoryTransport.createLinkedPair()
  await mcp.connect(far)
  const client = new Client({ name: "switch", version: "1" })
  await client.connect(near)
  let ended: unknown = null
  try {
    await runTool(client, { name: "x", arguments: {} }, SILENCE_MS * 50)
  } catch (error) {
    ended = error
  }
  expect(lostLink(ended)).toBe(true)
  expect(lostLink(new Error("disk full"))).toBe(false)
})

// Dec 11: a turn named a body SolidCraft's open design didn't have, and the no was filed as the
// extension failing. MCP's Invalid params (a tool it doesn't have, arguments it won't take) is the
// caller's to fix, never counted toward the app failing; a fault of its own still is.
test("an app's Invalid params is the caller's fault, not its tools failing", async () => {
  const mcp = new McpServer({ name: "strict", version: "1" }, { capabilities: { tools: {} } })
  mcp.registerTool("known", { description: "" }, () => ({ content: [] }))
  const [near, far] = InMemoryTransport.createLinkedPair()
  await mcp.connect(far)
  const client = new Client({ name: "switch", version: "1" })
  await client.connect(near)
  let ended: unknown = null
  try {
    await runTool(client, { name: "unknown", arguments: {} }, SILENCE_MS * 50)
  } catch (error) {
    ended = error
  }
  expect(callersFault(ended)).toBe(true)
  expect(lostLink(ended)).toBe(false)
  expect(callersFault(new Error("disk full"))).toBe(false)
})
