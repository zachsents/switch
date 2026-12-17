// Dec 11: a turn asked SolidCraft to hide `body:base`, a body its open design didn't have, and
// SolidCraft said so; passed on as an error, it was filed as the extension failing. A no to what the
// caller sent is a refusal (`check`), which never counts toward that; SolidCraft failing stays an error.
import path from "node:path"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Rejected } from "switch-ext-kit"

import { solidcraftApp } from "./app.ts"
import { Upstream } from "./upstream.ts"

const fake = path.join(import.meta.dir, "fake-solidcraft.ts")

const execute = async (args: Record<string, unknown>) => {
  const upstream = new Upstream([process.execPath, fake], () => [])
  await upstream.ready()
  try {
    const t = solidcraftApp(upstream).tools.find((x) => x.name === "execute")
    if (t === undefined) {
      throw new Error("no execute")
    }
    return await Effect.runPromise(Effect.flip(t.run(args)))
  } finally {
    upstream.stop()
  }
}

/** The words of a refusal (`check`), or null for anything else. */
const refusal = (error: unknown) =>
  error instanceof Rejected && error.check === true ? error.reason : null

test("a name the open design doesn't have is a refusal", async () => {
  const error = await execute({ command: "browser.visibility", params: { items: ["body:base"] } })
  expect(refusal(error)).toContain("no sketch, body, construction item or joint `body:base`")
})

test("an argument missing, as JSON-RPC's Invalid params, is a refusal", async () => {
  expect(refusal(await execute({}))).toContain("missing required argument `command`")
})

test("SolidCraft failing at the work stays an error", async () => {
  const error = await execute({ command: "extrude" })
  expect(refusal(error)).toBeNull()
  expect(String(error)).toContain("extrude failed")
})

test("a batch whose step the caller got wrong is a refusal, one the kernel failed is an error", async () => {
  const bad = await execute({ command: "batch.position" })
  expect(refusal(bad)).toContain("is not on a face of a body")
  expect(refusal(await execute({ command: "batch.kernel" }))).toBeNull()
})

test("a file outside its folders is a refusal that says how to export inside one and copy out", async () => {
  const error = await execute({ command: "export.outside" })
  const why = refusal(error)
  expect(why).toContain("outside the folders this agent may use (/h/SolidCraft, /h/SolidCraft/t)")
  expect(why).toContain("~/SolidCraft/<task>")
  expect(why).toContain("copy")
  expect(why).not.toContain("allow another folder")
})
