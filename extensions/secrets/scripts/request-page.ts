// Builds a request's public page (app/request) and keeps it in src/request-page.json: its script,
// its styles, and a digest of the sources it was built from, which the tests check is current.
// Run after changing the page: `bun run page`.
import { readFileSync, rmSync } from "node:fs"
import path from "node:path"

import { pageSource } from "../src/request-source.ts"

const root = path.resolve(import.meta.dir, "..")
const out = path.join(root, ".request-build")
const built = Bun.spawnSync(["bunx", "vite", "build", "-c", "vite.request.config.ts"], {
  cwd: root,
  stdout: "inherit",
  stderr: "inherit",
})
if (built.exitCode !== 0) {
  process.exit(built.exitCode ?? 1)
}
// An inline script ends at the first "</script", wherever it is.
const js = readFileSync(path.join(out, "page.js"), "utf-8")
  .trim()
  .replaceAll("</script", "<\\/script")
const css = readFileSync(path.join(out, "page.css"), "utf-8").trim()
rmSync(out, { recursive: true, force: true })
await Bun.write(
  path.join(root, "src", "request-page.json"),
  `${JSON.stringify({ source: pageSource(root), js, css })}\n`,
)
console.log(`request page: ${Math.round((js.length + css.length) / 1024)} KB`)
