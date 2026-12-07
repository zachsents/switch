// A space's cover as the apps draw it: a banner across the Mac's rail (a quarter of the window, so
// at most 640 points on a 5K screen) or a phone's width, never taller than a row. Kept at
// `BANNER` pixels wide at most (the widest at 2x), as a JPEG: an image model's 1536 by 512 PNG of
// 1.4 MB is about 130 KB, which every Mac and phone fetches for each space it lists.
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"

export const BANNER = 1280
const QUALITY = 80
/** Smaller is light enough as it is, and made again it would only lose more. */
const LIGHT = 300_000
const SIPS = "/usr/bin/sips"
const MAGICK = ["/usr/bin/magick", "/usr/bin/convert", "/usr/local/bin/magick"].find((p) =>
  existsSync(p),
)

const run = async (argv: readonly string[]) => {
  const proc = Bun.spawn([...argv], { stdout: "pipe", stderr: "ignore" })
  const out = await new Response(proc.stdout).text()
  return (await proc.exited) === 0 ? out : null
}

/** The image at `file` as a banner, or null when it can't be made or wouldn't be smaller (a GIF,
 *  one light already, no scaler on this machine). */
export const bannerOf = (file: string) =>
  Effect.promise(async (): Promise<Uint8Array | null> => {
    const original = Bun.file(file)
    if (original.size <= LIGHT) {
      return null
    }
    const head = new Uint8Array(await original.slice(0, 4).arrayBuffer())
    // A GIF may move: it stays as it is.
    if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46) {
      return null
    }
    const dir = mkdtempSync(path.join(tmpdir(), "switch-banner-"))
    const out = path.join(dir, "banner.jpg")
    try {
      if (MAGICK !== undefined) {
        const argv = [MAGICK, `${file}[0]`, "-auto-orient", "-resize", `${BANNER}x>`]
        const flat = ["-background", "black", "-alpha", "remove", "-strip"]
        const jpeg = ["-sampling-factor", "4:2:0", "-interlace", "JPEG"]
        if (
          (await run([...argv, ...flat, ...jpeg, "-quality", String(QUALITY), `jpeg:${out}`])) ===
          null
        ) {
          return null
        }
      } else if (existsSync(SIPS)) {
        const width = Number(
          /pixelWidth: (?<w>\d+)/u.exec((await run([SIPS, "-g", "pixelWidth", file])) ?? "")?.groups
            ?.w,
        )
        const scale = width > BANNER ? ["--resampleWidth", String(BANNER)] : []
        const jpeg = ["-s", "format", "jpeg", "-s", "formatOptions", String(QUALITY)]
        if ((await run([SIPS, ...scale, ...jpeg, file, "--out", out])) === null) {
          return null
        }
      } else {
        return null
      }
      if (!existsSync(out)) {
        return null
      }
      const bytes = new Uint8Array(await Bun.file(out).arrayBuffer())
      return bytes.length > 0 && bytes.length < original.size ? bytes : null
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
