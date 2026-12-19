// Headless Chrome on the web build: each page as drawn, and everything it logged.
// `node web/shots.mjs <out dir>`, with web/serve.ts up on 8080 (a core behind it) and 8081 (none).
import { mkdirSync, writeFileSync } from "node:fs"
import { chromium } from "playwright-core"

const out = process.argv[2] ?? "web-shots"
mkdirSync(out, { recursive: true })
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

// On a Mac, Chrome's own GPU path (Metal under ANGLE and Dawn), not SwiftShader.
// Its pixel density set as a Retina display's is (not Playwright's emulation, which a page's
// canvas can't tell from a real one), and at 1x.
const mac = {
  "mac-2x": ["--enable-unsafe-webgpu", "--window-size=1280,800", "--force-device-scale-factor=2"],
  "mac-1x": ["--enable-unsafe-webgpu", "--window-size=1280,800", "--force-device-scale-factor=1"],
}
const linux = {
  // WebGPU on SwiftShader's Vulkan; gpui falls back to WebGL2 by itself where there's no adapter.
  webgpu: [
    "--enable-unsafe-webgpu",
    "--enable-features=Vulkan",
    "--use-angle=swiftshader",
    "--use-webgpu-adapter=swiftshader",
    "--enable-unsafe-swiftshader",
    "--ignore-gpu-blocklist",
  ],
  // No WebGPU at all: the WebGL2 path.
  webgl2: ["--disable-features=WebGPU", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
}

const pages = [
  { name: "connected", url: "http://127.0.0.1:8080/?socket=ws://127.0.0.1:4871", type: true },
  { name: "fixture", url: "http://127.0.0.1:8081/?fixture&socket=ws://127.0.0.1:9" },
]

const modes = process.platform === "darwin" ? mac : linux
for (const [mode, args] of Object.entries(modes)) {
  const browser = await chromium.launch({
    executablePath:
      process.env.CHROME ??
      (process.platform === "darwin"
        ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        : "/usr/bin/google-chrome"),
    headless: true,
    args,
  })
  for (const p of pages) {
    const context = await browser.newContext(
      process.platform === "darwin" ? { viewport: null } : { viewport: { width: 1280, height: 800 } },
    )
    const page = await context.newPage()
    const log = []
    page.on("console", (m) => log.push(`[${m.type()}] ${m.text()}`))
    page.on("pageerror", (e) => log.push(`[pageerror] ${e.message}\n${e.stack ?? ""}`))
    page.on("requestfailed", (r) => log.push(`[requestfailed] ${r.url()} ${r.failure()?.errorText}`))
    const started = Date.now()
    await page.goto(p.url, { waitUntil: "load", timeout: 120_000 }).catch((e) => log.push(`[goto] ${e}`))
    await wait(30_000)
    const name = `${mode}-${p.name}`
    await page.screenshot({ path: `${out}/${name}.png` }).catch((e) => log.push(`[shot] ${e}`))
    if (p.type) {
      // Into the box the page put the focus in, as a person types.
      await page.mouse.click(640, 760).catch(() => {})
      await page.keyboard.type("hello from a browser", { delay: 40 }).catch((e) => log.push(`[type] ${e}`))
      await wait(1500)
      await page.screenshot({ path: `${out}/${name}-typed.png` }).catch(() => {})
      await page.keyboard.press("Enter").catch(() => {})
      await wait(8000)
      await page.screenshot({ path: `${out}/${name}-sent.png` }).catch(() => {})
    }
    const gpu = await page
      .evaluate(async () => {
        const a = navigator.gpu ? await navigator.gpu.requestAdapter().catch(() => null) : null
        return { webgpu: Boolean(navigator.gpu), adapter: a ? a.info?.description || a.info?.vendor || "yes" : null }
      })
      .catch((e) => ({ error: String(e) }))
    const dpr = await page.evaluate(() => [devicePixelRatio, innerWidth, innerHeight]).catch(() => null)
    log.push(`[probe] ${JSON.stringify(gpu)} dpr, width, height ${JSON.stringify(dpr)} after ${Date.now() - started} ms`)
    writeFileSync(`${out}/${name}.log`, log.join("\n"))
    await context.close()
  }
  await browser.close()
}
