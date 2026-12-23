// Moves Switch's Jot to a commit of its repository: `bun scripts/jot-pin.ts <commit>`. The compiler is
// kept here built (packages/gateway/src/jot/jot.wasm, with the commit it's from in pin.json), and so is
// what a published page draws a widget with (built/, from the same commit), so nothing is fetched when
// Switch is installed, built or run. The commit is checked out in a folder of its own, deleted after; its
// packages are kept (~/.cache/switch/jot-pin) until its lockfile changes.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"

import { buildPage } from "./jot-page/build.ts"

const repository = "zachsents/jot"
const commit = process.argv.at(2) ?? ""
if (!/^[0-9a-f]{40}$/u.test(commit)) {
  console.error("bun scripts/jot-pin.ts <commit, all 40 characters>")
  process.exit(2)
}
const dir = path.resolve(import.meta.dir, "../packages/gateway/src/jot")
const checkout = mkdtempSync(path.join(tmpdir(), "jot-pin-"))
const run = (cwd: string, ...argv: string[]) => {
  const { exitCode, stderr } = Bun.spawnSync(argv, { cwd, stderr: "pipe" })
  if (exitCode !== 0) {
    throw new Error(`${argv.join(" ")}: ${stderr.toString().trim()}`)
  }
}
process.on("exit", () => {
  rmSync(checkout, { recursive: true, force: true })
})
run(checkout, "git", "init", "-q")
run(checkout, "git", "sparse-checkout", "set", "src")
run(
  checkout,
  "git",
  "fetch",
  "-q",
  "--depth=1",
  "--filter=blob:none",
  `https://github.com/${repository}`,
  commit,
)
run(checkout, "git", "checkout", "-q", "FETCH_HEAD")
// Its packages as its lockfile has them, none of their install scripts run: kept by the lockfile's hash,
// a whole install or none, since installing and deleting them is nearly all the time this takes.
const cache = path.join(homedir(), ".cache/switch/jot-pin")
const manifests = ["package.json", "package-lock.json"]
const asked = await Promise.all(
  manifests.map(async (name) => await Bun.file(path.join(checkout, name)).text()),
)
const hash = new Bun.CryptoHasher("sha256").update(asked.join("\n")).digest("hex")
const packages = path.join(cache, hash.slice(0, 16))
if (!existsSync(packages)) {
  mkdirSync(cache, { recursive: true })
  const making = mkdtempSync(path.join(cache, "making-"))
  process.on("exit", () => {
    rmSync(making, { recursive: true, force: true })
  })
  for (const name of manifests) {
    copyFileSync(path.join(checkout, name), path.join(making, name))
  }
  run(making, "npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error")
  for (const old of readdirSync(cache).filter((name) => !name.startsWith("making-"))) {
    rmSync(path.join(cache, old), { recursive: true, force: true })
  }
  renameSync(making, packages)
}
symlinkSync(path.join(packages, "node_modules"), path.join(checkout, "node_modules"))
const wasm = await Bun.file(path.join(checkout, "src/lang/jot.wasm")).arrayBuffer()
// It has to be one this side knows how to call before it replaces the one that is.
const { exports } = await WebAssembly.instantiate(await WebAssembly.compile(wasm), {})
for (const name of ["memory", "jot_compile", "jot_to_surface"]) {
  if (!(name in exports)) {
    throw new Error(`The compiler at ${commit} has no ${name}`)
  }
}
const page = await buildPage(checkout)
await Bun.write(path.join(dir, "jot.wasm"), wasm)
await Bun.write(path.join(dir, "built/page.txt"), page.script)
await Bun.write(path.join(dir, "built/chart.txt"), page.chart)
await Bun.write(path.join(dir, "built/sandbox.txt"), page.sandbox)
await Bun.write(path.join(dir, "built/style.txt"), page.css)
await Bun.write(path.join(dir, "pin.json"), `${JSON.stringify({ repository, commit }, null, 2)}\n`)
console.log(`Jot at ${commit.slice(0, 8)}: ${String(wasm.byteLength)} bytes. Run bun run check.`)
