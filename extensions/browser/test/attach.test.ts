// Files put into a page over the debugger, in a headless Chrome of its own: whole, in the input, the
// picker or the drop zone they were meant for, and heard by the page. Chrome is never given a path,
// which it refuses an extension without access to file URLs ("Not allowed").
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { chosenInput, dropFiles, setFiles } from "../src/attach.ts"
import { withFiles } from "../src/files.ts"
import { isJson } from "../src/chrome.ts"
import { devtools } from "./browser.ts"

const PAGE = `<!doctype html><html><body>
  <input id="many" type="file" multiple><input id="one" type="file">
  <button id="pick">Pick</button><iframe id="frame" src="/frame"></iframe>
  <div id="zone"><p id="words">Drop files here</p></div><div id="plain">Text</div>
  <script>
    const heard = []
    const hear = async (how, files) => {
      for (const f of [...files]) {
        const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", await f.arrayBuffer()))
        heard.push([how, f.name, f.size, f.type, sum.toHex()].join(" "))
      }
    }
    const picker = (doc, how) => () => {
      const made = doc.createElement("input")
      made.type = "file"
      made.onchange = () => hear(how, made.files)
      made.click()
    }
    pick.onclick = picker(document, "picked")
    frame.onload = () => { frame.contentDocument.body.onclick = picker(frame.contentDocument, "framed") }
    many.addEventListener("change", () => hear("many", many.files))
    document.addEventListener("dragover", (e) => e.preventDefault())
    document.addEventListener("drop", (e) => e.preventDefault())
    zone.addEventListener("dragover", (e) => e.preventDefault())
    zone.addEventListener("drop", (e) => { e.preventDefault(); hear("zone", e.dataTransfer.files) })
  </script></body></html>`

const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (req) =>
    new Response(new URL(req.url).pathname === "/frame" ? "<body>Pick</body>" : PAGE, {
      headers: { "content-type": "text/html" },
    }),
})
const dir = mkdtempSync(path.join(tmpdir(), "attach-test-"))
const big = path.join(dir, "gerbers.zip")
const small = path.join(dir, "notes é.txt")
let chrome: Awaited<ReturnType<typeof devtools>> | null = null

beforeAll(async () => {
  writeFileSync(big, crypto.getRandomValues(new Uint8Array(65_536)).toHex().repeat(25))
  writeFileSync(small, "hi")
  chrome = await devtools(`http://127.0.0.1:${site.port}/`)
})

afterAll(async () => {
  await chrome?.close()
  await site.stop(true)
  rmSync(dir, { recursive: true, force: true })
})

const send = async (method: string, params = {}) => {
  if (chrome === null) {
    throw new Error("No Chrome")
  }
  return await chrome.send(method, params)
}

const node = async (id: string) => {
  const r = await send("Runtime.evaluate", { expression: `document.getElementById("${id}")` })
  return isJson(r.result) ? String(r.result.objectId) : ""
}

/** What the page heard once it has heard `count` files, and forgets it. */
const heard = async (count: number) => {
  const r = await send("Runtime.evaluate", {
    expression: `(async () => {
      for (let i = 0; i < 100 && heard.length < ${count}; i++) await new Promise((r) => setTimeout(r, 20))
      return heard.splice(0)
    })()`,
    awaitPromise: true,
    returnByValue: true,
  })
  return isJson(r.result) ? r.result.value : null
}

const line = async (how: string, file: string, type: string) => {
  const bytes = await Bun.file(file).arrayBuffer()
  const sum = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
  return `${how} ${path.basename(file)} ${bytes.byteLength} ${type} ${sum}`
}

test("files of several MB reach a file input whole, and the page hears its change", async () => {
  await setFiles(send, await node("many"), [big, small])
  expect(await heard(2)).toEqual([
    await line("many", big, "application/zip"),
    await line("many", small, "text/plain"),
  ])
})

test("an input the page makes to press, in it or in a frame, takes them through its picker", async () => {
  await send("Page.setInterceptFileChooserDialog", { enabled: true })
  for (const [how, pressed] of [
    ["picked", "pick"],
    ["framed", "frame.contentDocument.body"],
  ] as const) {
    const opened = chrome?.next("Page.fileChooserOpened")
    await send("Runtime.evaluate", { expression: `${pressed}.click()`, userGesture: true })
    await setFiles(send, await chosenInput(send, (await opened) ?? {}), [big])
    expect(await heard(1)).toEqual([await line(how, big, "application/zip")])
  }
})

test("an input that takes one file refuses two", async () => {
  expect(await setFiles(send, await node("one"), [big, small]).catch(String)).toContain(
    "takes one file",
  )
})

test("a drop zone takes a drop on what's in it; a guard on the whole page doesn't count as one", async () => {
  expect(await dropFiles(send, await node("words"), [big])).toBe(true)
  expect(await heard(1)).toEqual([await line("zone", big, "application/zip")])
  expect(await dropFiles(send, await node("plain"), [big])).toBe(false)
  expect(await heard(0)).toEqual([])
})

const read = async (given: string) =>
  await withFiles([given], async ([p = ""]) => ({ p, text: await Bun.file(p).text() }))

test("another Mac's file comes through the core, and nothing of it is left here or there", async () => {
  const calls: string[] = []
  const core = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const { pathname } = new URL(req.url)
      calls.push(`${req.method} ${pathname}`)
      if (pathname === "/widgets/macos-laptop/exec") {
        const asked: unknown = await req.json()
        const src = isJson(asked) && isJson(asked.env) ? asked.env.SRC : null
        return Response.json({
          structuredContent:
            src === "~/a b.pdf" ? { code: 0, stdout: `{"hash":"abc"}` } : { code: 2 },
        })
      }
      if (pathname.startsWith("/widgets/")) {
        const text = "No app macos-nowhere; there's hosts-laptop, macos-laptop"
        return Response.json({ isError: true, content: [{ type: "text", text }] })
      }
      return req.method === "DELETE" ? Response.json({ dropped: true }) : new Response("bytes")
    },
  })
  const was = process.env.SWITCH_URL
  process.env.SWITCH_URL = `http://127.0.0.1:${core.port}`
  try {
    const got = await read("laptop:~/a b.pdf")
    expect(path.basename(got.p)).toBe("a b.pdf")
    expect(got.text).toBe("bytes")
    expect(await Bun.file(got.p).exists()).toBe(false)
    expect(calls).toEqual([
      "POST /widgets/macos-laptop/exec",
      "GET /blobs/abc",
      "DELETE /blobs/abc",
    ])
    expect(await read("laptop:/none").catch(String)).toContain("No file at /none on laptop")
    expect(await read("nowhere:/x").catch(String)).toContain(
      "No Mac named nowhere to bring a file from; there's laptop",
    )
  } finally {
    if (was === undefined) {
      delete process.env.SWITCH_URL
    } else {
      process.env.SWITCH_URL = was
    }
    await core.stop(true)
  }
})
