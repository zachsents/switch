// `sb request macos@<mac> transfer_file`, as old appendages (google's Drive upload) still call it:
// the file or folder comes from that Mac to here through the core's blobs. A stand-in core keeps
// the blobs and runs the other Mac's `macos_exec` in a shell here.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterAll, expect, test } from "bun:test"
import { Schema } from "effect"

const Exec = Schema.decodeUnknownSync(
  Schema.Struct({ command: Schema.String, env: Schema.Record(Schema.String, Schema.String) }),
)
const Said = Schema.decodeUnknownSync(
  Schema.Struct({
    ok: Schema.Boolean,
    output: Schema.Struct({ written: Schema.Struct({ path: Schema.String }) }),
  }),
)

const dir = mkdtempSync(path.join(tmpdir(), "sb-transfer-"))
const blobs = new Map<string, Uint8Array>()
const calls: string[] = []

const core = Bun.serve({
  port: 0,
  fetch: async (req) => {
    const url = new URL(req.url)
    if (url.pathname === "/blobs" && req.method === "PUT") {
      // Put by the other Mac, with its own credential: this machine (the core's) has none to lend.
      if (req.headers.get("authorization") !== "Bearer theirs") {
        return new Response("unauthorized", { status: 401 })
      }
      const bytes = new Uint8Array(await req.arrayBuffer())
      const hash = createHash("sha256").update(bytes).digest("hex")
      blobs.set(hash, bytes)
      return Response.json({ hash, bytes: bytes.length })
    }
    if (url.pathname.startsWith("/blobs/")) {
      const bytes = blobs.get(url.pathname.slice("/blobs/".length))
      return bytes === undefined ? new Response("gone", { status: 404 }) : new Response(bytes)
    }
    const [app = "", tool = ""] = url.pathname.split("/").slice(2)
    calls.push(`${app}_${tool}`)
    if (app !== "macos-other" || tool !== "exec") {
      return Response.json({
        isError: true,
        content: [{ type: "text", text: `Tool ${tool} not found` }],
      })
    }
    const given = Exec(await req.json())
    const proc = Bun.spawn(["/bin/sh", "-c", given.command], {
      env: { ...process.env, SWITCH_URL: url.origin, SWITCH_TOKEN: "theirs", ...given.env },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    return Response.json({ structuredContent: { code, stdout, stderr } })
  },
})

afterAll(() => {
  void core.stop(true)
  rmSync(dir, { recursive: true, force: true })
})

const sb = async (...args: string[]) => {
  const proc = Bun.spawn(["bun", path.join(import.meta.dir, "main.ts"), "sb", ...args], {
    env: {
      ...process.env,
      SWITCH_CORE: `http://127.0.0.1:${core.port}`,
      SWITCH_MACHINE: "here",
      SB_INSTANCE: "google@here",
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { code, out, err }
}

test("a file on another Mac comes here", async () => {
  const from = path.join(dir, "there", "picture.jpg")
  mkdirSync(path.dirname(from), { recursive: true })
  writeFileSync(from, "jpeg bytes")
  const dest = path.join(dir, "here", "picture.jpg")
  const { code, out } = await sb(
    "request",
    "macos@other",
    "transfer_file",
    "--args",
    JSON.stringify({ path: from, to: "macos@here", dest }),
  )
  expect(code).toBe(0)
  const said = Said(JSON.parse(out) as unknown)
  expect(said.ok).toBe(true)
  expect(said.output.written.path).toBe(dest)
  expect(readFileSync(dest, "utf-8")).toBe("jpeg bytes")
  expect(calls).not.toContain("macos-other_transfer_file")
})

test("a folder on another Mac comes here whole", async () => {
  const from = path.join(dir, "there", "renders")
  mkdirSync(path.join(from, "sub"), { recursive: true })
  writeFileSync(path.join(from, "sub", "a.txt"), "a")
  const dest = path.join(dir, "here", "renders")
  const { code } = await sb(
    "request",
    "macos@other",
    "transfer_file",
    "--args",
    JSON.stringify({ path: from, dest }),
  )
  expect(code).toBe(0)
  expect(readFileSync(path.join(dest, "sub", "a.txt"), "utf-8")).toBe("a")
})

test("a missing file says which, and on which Mac", async () => {
  const missing = path.join(dir, "there", "nope.jpg")
  const { code, err } = await sb(
    "request",
    "macos@other",
    "transfer_file",
    "--args",
    JSON.stringify({ path: missing, dest: path.join(dir, "here", "nope.jpg") }),
  )
  expect(code).toBe(1)
  expect(err).toContain(`transfer_file from other: no file ${missing}`)
  expect(existsSync(path.join(dir, "here", "nope.jpg"))).toBe(false)
})
