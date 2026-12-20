// An extension is installed as its folder packed (pack.ts: a link out of it packed as what it points
// to) with its dependencies from npm, switch-ext-kit among them as published, never the workspace's.
// So each import it makes resolves in that pack: a relative one to a file packed with it, one of the
// kit's to a module and name the published kit has. On Dec 19 the macOS extension imported
// switch-ext-kit/poll, which only the workspace's kit had, and failed to load on every Mac.
import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Schema } from "effect"

const repo = path.resolve(import.meta.dir, "../../..")
const KIT = "switch-ext-kit"
const transpiler = new Bun.Transpiler({ loader: "ts" })

const Registry = Schema.Struct({
  versions: Schema.Record(
    Schema.String,
    Schema.Struct({ dist: Schema.Struct({ tarball: Schema.String }) }),
  ),
})
const KitPackage = Schema.Struct({
  exports: Schema.Record(
    Schema.String,
    Schema.Union([Schema.String, Schema.Struct({ default: Schema.String })]),
  ),
})
const ExtPackage = Schema.Struct({ dependencies: Schema.Record(Schema.String, Schema.String) })
const jsonOf = (file: string): unknown => JSON.parse(readFileSync(file, "utf-8"))

// The extension's source files as the pack lays them out, by their path in it, links followed.
const filesOf = (dir: string, at = ""): string[] =>
  readdirSync(path.join(dir, at)).flatMap((name) => {
    const rel = path.join(at, name)
    if (name === "node_modules" || name.startsWith(".")) {
      return []
    }
    const s = statSync(path.join(dir, rel))
    if (s.isDirectory()) {
      return filesOf(dir, rel)
    }
    return /\.tsx?$/u.test(name) ? [rel] : []
  })

// The names a file imports from each module, besides the module: `import { a, b as c } from "m"`.
const namedImports = (code: string) =>
  [
    ...code.matchAll(
      /^\s*import\s+(?!type\b)\{(?<names>[^}]*)\}\s*from\s*["'](?<from>[^"']+)["']/gmu,
    ),
  ].map((m) => ({
    from: m.groups?.from ?? "",
    names: (m.groups?.names ?? "")
      .split(",")
      .map((n) => n.trim())
      .filter((n) => n !== "" && !n.startsWith("type "))
      .map((n) => n.split(/\s+as\s+/u)[0] ?? n),
  }))

// The kit as npm has it at the newest version `range` takes, unpacked under `into`.
const published = async (range: string, into: string) => {
  const answer = await fetch(`https://registry.npmjs.org/${KIT}`)
  const meta = Schema.decodeUnknownSync(Registry)(await answer.json())
  const version = Object.keys(meta.versions)
    .filter((v) => !v.includes("-") && Bun.semver.satisfies(v, range))
    .toSorted((a, b) => Bun.semver.order(a, b))
    .at(-1)
  expect(version).toBeDefined()
  const tgz = path.join(into, "kit.tgz")
  const tarball = await fetch(meta.versions[version ?? ""]?.dist.tarball ?? "")
  await Bun.write(tgz, await tarball.arrayBuffer())
  expect(Bun.spawnSync(["tar", "-xzf", tgz, "-C", into]).exitCode).toBe(0)
  return path.join(into, "package")
}

// The file a kit import names in the unpacked kit, by its package.json's exports.
const kitFile = (kit: string, spec: string) => {
  const pkg = Schema.decodeUnknownSync(KitPackage)(jsonOf(path.join(kit, "package.json")))
  const sub = spec === KIT ? "." : `./${spec.slice(KIT.length + 1)}`
  const entry = pkg.exports[sub]
  const file = typeof entry === "string" ? entry : entry?.default
  return file === undefined ? null : path.join(kit, file)
}

test("the macOS extension's imports resolve in its pack, against the kit as npm has it", async () => {
  const ext = path.join(repo, "extensions", "macos")
  const pkg = Schema.decodeUnknownSync(ExtPackage)(jsonOf(path.join(ext, "package.json")))
  const range = pkg.dependencies[KIT] ?? ""
  const tmp = mkdtempSync(path.join(tmpdir(), "packed-imports-"))
  try {
    const kit = await published(range, tmp)
    const unresolved: string[] = []
    for (const rel of filesOf(ext).filter((f) => !/\.test\.tsx?$/u.test(f))) {
      const code = readFileSync(path.join(ext, rel), "utf-8")
      const names = new Map(namedImports(code).map((i) => [i.from, i.names]))
      for (const { path: spec } of transpiler.scanImports(code)) {
        if (spec.startsWith(".")) {
          if (!existsSync(path.join(ext, path.dirname(rel), spec))) {
            unresolved.push(`${rel}: ${spec}`)
          }
          continue
        }
        if (spec !== KIT && !spec.startsWith(`${KIT}/`)) {
          continue
        }
        const file = kitFile(kit, spec)
        if (file === null || !existsSync(file)) {
          unresolved.push(`${rel}: ${spec} (not in ${KIT} ${range} as published)`)
          continue
        }
        const has = new Set(transpiler.scan(readFileSync(file, "utf-8")).exports)
        for (const name of names.get(spec) ?? []) {
          if (!has.has(name)) {
            unresolved.push(`${rel}: ${name} from ${spec} (not in ${KIT} ${range} as published)`)
          }
        }
      }
    }
    expect(unresolved).toEqual([])
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}, 60_000)
