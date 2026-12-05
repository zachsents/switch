// The picture reader on this Mac's own Vision. Each scenario runs in a Bun of its own, its home
// fresh and its helper's source marked with this run, so the helper is a program (by name) macOS
// has never compiled Vision's accurate model for: the first read finds the accurate reader cold, as
// it is after the helper changes or macOS drops its compiled model.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Schema } from "effect"

const mac = process.platform === "darwin"
const home = mkdtempSync(path.join(tmpdir(), "switch-pictures-test-"))
const run = `${Date.now()}-${Math.random().toString(36).slice(2)}`

afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})

const PICTURE = String.raw`import AppKit
let img = NSImage(size: NSSize(width: 600, height: 120))
img.lockFocus()
NSColor.white.setFill(); NSRect(x: 0, y: 0, width: 600, height: 120).fill()
("Hello picture reader 42" as NSString).draw(at: NSPoint(x: 20, y: 40), withAttributes: [.font: NSFont.systemFont(ofSize: 36), .foregroundColor: NSColor.black])
img.unlockFocus()
FileHandle.standardOutput.write(NSBitmapImageRep(data: img.tiffRepresentation!)!.representation(using: .png, properties: [:])!)`

const decodeTimed = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        ms: Schema.Finite,
        mode: Schema.optional(Schema.String),
        slow: Schema.optional(Schema.String),
        text: Schema.String,
      }),
    ),
  ),
)

/** Runs `steps` (a script's body, with `png`, `readText`, `timed` and the module) in a Bun at `home`. */
const scenario = async (steps: string) => {
  const script = `
import { mock } from "bun:test"
const sourcePath = ${JSON.stringify(path.join(import.meta.dir, "pictures-source.ts"))}
const real = (await import(sourcePath)).source
mock.module(sourcePath, () => ({ source: real + "\\n// test ${run}\\n" }))
const m = await import(${JSON.stringify(path.join(import.meta.dir, "pictures.ts"))})
const { readText } = m
const swift = Bun.spawn(["swift", "-e", ${JSON.stringify(PICTURE)}], { stdout: "pipe", stderr: "ignore" })
const png = await new Response(swift.stdout).bytes()
await m.fillBoxes(png, []) // builds the helper; filling needs no text reader
const out = []
const timed = async () => {
  const started = Date.now()
  const read = await readText(png)
  out.push({ ms: Date.now() - started, mode: read.mode, slow: read.slow, text: read.lines.map((l) => l.text).join(" ") })
}
${steps}
console.log(JSON.stringify(out))
process.exit(0)
`
  const proc = Bun.spawn(["bun", "-e", script], {
    env: { ...process.env, HOME: home },
    stdout: "pipe",
    stderr: "inherit",
  })
  const out = await new Response(proc.stdout).text()
  await proc.exited
  return decodeTimed(out.trim().split("\n").at(-1) ?? "[]")
}

test.skipIf(!mac)(
  "a cold accurate reader doesn't hold a picture: it's read fast, and says so",
  async () => {
    const [first, next] = await scenario("await timed(); await timed()")
    expect(first?.ms).toBeLessThan(12_000)
    expect(first?.mode).toBe("fast")
    expect(first?.slow).toBeString()
    expect(first?.text).toContain("reader 42")
    // While it loads apart, the next is read fast at once.
    expect(next?.ms).toBeLessThan(3000)
    expect(next?.mode).toBe("fast")
  },
  60_000,
)

test.skipIf(!mac)(
  "once the accurate reader is loaded, pictures are read accurately",
  async () => {
    const [read] = await scenario(`
await m.warm()
const until = Date.now() + 280_000
while (m.accurateState() !== "ready" && Date.now() < until) {
  if (m.accurateState() === "failed") await m.warm()
  await Bun.sleep(1000)
}
await timed()`)
    expect(read?.mode).toBe("accurate")
    expect(read?.slow).toBeUndefined()
    expect(read?.text).toContain("Hello picture reader 42")
  },
  300_000,
)
