import { expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server"

import { callersFault, lostLink } from "./failing.ts"
import { runTool } from "./gateway.ts"

const SILENCE_MS = 100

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
