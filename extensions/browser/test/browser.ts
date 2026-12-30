// A headless Chrome of its own (a fresh profile in a temporary folder, never the user's) that loads a
// local fixture with the page script, runs a probe after it and answers what the probe returned.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { isJson } from "../src/chrome.ts"
import type { Json } from "../src/chrome.ts"

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
const SCRIPT = readFileSync(path.join(import.meta.dir, "..", "src", "page.js"), "utf-8")

/** `probe`'s body runs in the fixture once it's laid out, with `__switch` installed; what it returns comes back. */
export const probe = async (fixture: string, body: string, width = 1000, height = 700) => {
  const dir = mkdtempSync(path.join(tmpdir(), "page-test-"))
  try {
    const html = readFileSync(path.join(import.meta.dir, "fixtures", fixture), "utf-8").replace(
      "</body>",
      `<script>${SCRIPT}</script><script>
        let said
        try { said = { value: (() => { ${body} })() } } catch (e) { said = { error: String(e) } }
        const out = document.createElement("pre")
        out.id = "probe"
        out.textContent = btoa(encodeURIComponent(JSON.stringify(said)))
        document.body.append(out)
      </script></body>`,
    )
    const page = path.join(dir, fixture)
    writeFileSync(page, html)
    const proc = Bun.spawn(
      [
        CHROME,
        "--headless=new",
        `--user-data-dir=${path.join(dir, "profile")}`,
        `--window-size=${width},${height}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--use-mock-keychain",
        "--password-store=basic",
        "--dump-dom",
        `file://${page}`,
      ],
      { stdout: "pipe", stderr: "ignore" },
    )
    const [code, dom] = await Promise.all([proc.exited, new Response(proc.stdout).text()])
    const found = /<pre id="probe">(?<said>[^<]*)<\/pre>/u.exec(dom)?.groups?.said
    if (code !== 0 || found === undefined) {
      throw new Error(`Chrome exited ${code} without the probe's answer`)
    }
    const said: unknown = JSON.parse(decodeURIComponent(atob(found)))
    if (typeof said !== "object" || said === null) {
      throw new TypeError("The probe answered nothing")
    }
    if ("error" in said) {
      throw new Error(String(said.error))
    }
    return "value" in said ? said.value : undefined
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * A headless Chrome of its own driven over its debugger, on a page at `url`, loaded with its frames:
 * `send` runs a command in the page's session, as the extension's own tab does.
 */
export const devtools = async (url: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), "devtools-test-"))
  const proc = Bun.spawn(
    [
      CHROME,
      "--headless=new",
      `--user-data-dir=${path.join(dir, "profile")}`,
      "--window-size=1000,700",
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      "--use-mock-keychain",
      "--password-store=basic",
      "about:blank",
    ],
    { stdout: "ignore", stderr: "ignore" },
  )
  const close = async () => {
    proc.kill()
    await proc.exited
    rmSync(dir, { recursive: true, force: true })
  }
  try {
    const active = path.join(dir, "profile", "DevToolsActivePort")
    const until = Date.now() + 15_000
    let port = ""
    while (port === "") {
      if (Date.now() > until) {
        throw new Error("Chrome opened no debugger port")
      }
      await Bun.sleep(50)
      port = existsSync(active) ? (readFileSync(active, "utf-8").split("\n")[0] ?? "") : ""
    }
    const listed = await fetch(`http://127.0.0.1:${port}/json`)
    const targets: unknown = await listed.json()
    const page: unknown = Array.isArray(targets)
      ? targets.find((t: unknown) => isJson(t) && t.type === "page")
      : undefined
    if (!isJson(page) || typeof page.webSocketDebuggerUrl !== "string") {
      throw new Error("Chrome has no page to drive")
    }
    const ws = new WebSocket(page.webSocketDebuggerUrl)
    const opened = Promise.withResolvers<boolean>()
    ws.addEventListener("open", () => {
      opened.resolve(true)
    })
    ws.addEventListener("error", () => {
      opened.reject(new Error("Chrome's debugger refused"))
    })
    await opened.promise
    let next = 0
    const replies = new Map<number, (reply: Json) => void>()
    const events = new Map<string, (params: Json) => void>()
    ws.addEventListener("message", (e) => {
      const m: unknown = JSON.parse(String(e.data))
      if (!isJson(m)) {
        return
      }
      if (typeof m.id === "number") {
        replies.get(m.id)?.(m)
      } else if (typeof m.method === "string") {
        events.get(m.method)?.(isJson(m.params) ? m.params : {})
      }
    })
    const send = async (method: string, params: Json = {}) => {
      next += 1
      const reply = Promise.withResolvers<Json>()
      replies.set(next, (m) => {
        if (isJson(m.error)) {
          reply.reject(new Error(`${method}: ${String(m.error.message)}`))
        } else {
          reply.resolve(isJson(m.result) ? m.result : {})
        }
      })
      ws.send(JSON.stringify({ id: next, method, params }))
      return await reply.promise
    }
    await send("Page.enable")
    const loaded = Promise.withResolvers<boolean>()
    events.set("Page.loadEventFired", () => {
      loaded.resolve(true)
    })
    await send("Page.navigate", { url })
    await loaded.promise
    return {
      send,
      /** The debugger's next report of `method`: what it said. */
      next: async (method: string) => {
        const said = Promise.withResolvers<Json>()
        events.set(method, said.resolve)
        return await said.promise
      },
      close: async () => {
        ws.close()
        await close()
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}
