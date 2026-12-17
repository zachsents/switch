// A stand-in for SolidCraft's MCP server, for the tests: its `execute` answers as SolidCraft does to
// a name the open design doesn't have, a missing argument and a kernel that fails.
import { createInterface } from "node:readline"

import { asJson } from "./upstream.ts"

const answer = (id: unknown, result: Record<string, unknown>) => {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...result })}\n`)
}

const said = (text: string) => ({ result: { content: [{ type: "text", text }], isError: true } })

for await (const line of createInterface({ input: process.stdin })) {
  const message = asJson(JSON.parse(line)) ?? {}
  if (message.id === undefined) {
    continue
  }
  if (message.method === "initialize") {
    answer(message.id, { result: { instructions: "" } })
  } else if (message.method === "tools/list") {
    answer(message.id, {
      result: { tools: [{ name: "execute", inputSchema: { type: "object" }, annotations: {} }] },
    })
  } else {
    const command = asJson(asJson(message.params)?.arguments)?.command
    if (command === undefined) {
      answer(message.id, {
        error: { code: -32_602, message: "execute: missing required argument `command`" },
      })
    } else if (command === "browser.visibility") {
      answer(
        message.id,
        said(
          "invalid parameters for `browser.visibility`: no sketch, body, construction item or joint `body:base`",
        ),
      )
    } else if (command === "export.outside") {
      answer(
        message.id,
        said(
          "export: /x/a.glb: /x/a.glb: outside the folders this agent may use (/h/SolidCraft, /h/SolidCraft/t); allow another folder with `--allow-path DIR`",
        ),
      )
    } else if (command === "batch.position") {
      answer(
        message.id,
        said(
          '{ "ok": false, "failed": { "command": "solid.hole", "error": "invalid parameters for `solid.hole`: `position` [0, 17, 5] is not on a face of a body", "index": 6 } }',
        ),
      )
    } else if (command === "batch.kernel") {
      answer(
        message.id,
        said(
          '{ "ok": false, "failed": { "command": "extrude", "error": "extrude failed: no shell", "index": 2 } }',
        ),
      )
    } else {
      answer(message.id, said("extrude failed: the kernel couldn't close the shell"))
    }
  }
}
