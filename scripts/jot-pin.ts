// Moves Switch's Jot to a commit of its repository: `bun scripts/jot-pin.ts <commit>`. The compiler is
// kept here built (packages/gateway/src/jot/jot.wasm, with the commit it's from in pin.json), so
// nothing is fetched when Switch is installed, built or run.
import path from "node:path"

const repository = "zachsents/jot"
const commit = process.argv.at(2) ?? ""
if (!/^[0-9a-f]{40}$/u.test(commit)) {
  console.error("bun scripts/jot-pin.ts <commit, all 40 characters>")
  process.exit(2)
}
const dir = path.resolve(import.meta.dir, "../packages/gateway/src/jot")
const from = `https://raw.githubusercontent.com/${repository}/${commit}/src/lang/jot.wasm`
const res = await fetch(from)
if (!res.ok) {
  throw new Error(`${from}: ${String(res.status)}`)
}
const wasm = await res.arrayBuffer()
// It has to be one this side knows how to call before it replaces the one that is.
const { exports } = await WebAssembly.instantiate(await WebAssembly.compile(wasm), {})
for (const name of ["memory", "jot_compile", "jot_to_surface"]) {
  if (!(name in exports)) {
    throw new Error(`${from} has no ${name}`)
  }
}
await Bun.write(path.join(dir, "jot.wasm"), wasm)
await Bun.write(path.join(dir, "pin.json"), `${JSON.stringify({ repository, commit }, null, 2)}\n`)
console.log(`Jot at ${commit.slice(0, 8)}: ${String(wasm.byteLength)} bytes. Run bun run check.`)
