// An extension is installed as its folder packed (pack.ts: a link out of it packed as what it points
// to) with its dependencies from npm, switch-ext-kit among them as published, never the workspace's.
// So each import it makes resolves in that pack: a relative one to a file packed with it, one of the
// kit's to a module and name the published kit has. On Dec 19 the macOS extension imported
// switch-ext-kit/poll, which only the workspace's kit had, and failed to load on every Mac; so every
// extension here that installs the kit is checked, not only that one.
import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Schema } from "effect"

const repo = path.resolve(import.meta.dir, "../../..")
const KIT = "switch-ext-kit"
const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
}
const transpilerOf = (file: string) => (file.endsWith(".tsx") ? transpilers.tsx : transpilers.ts)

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

// A relative import as Bun resolves it: the file itself, with a TypeScript extension, or a folder's index.
const relativeResolves = (from: string, spec: string) => {
  const at = path.join(from, spec)
  return [at, `${at}.ts`, `${at}.tsx`, path.join(at, "index.ts")].some(
    (f) => existsSync(f) && statSync(f).isFile(),
  )
}

// Every extension of this repository that installs the kit from npm, with the range it asks for.
const AnyPackage = Schema.Struct({
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
})
const kitExtensions = readdirSync(path.join(repo, "extensions")).flatMap((name) => {
  const file = path.join(repo, "extensions", name, "package.json")
  const range = existsSync(file)
    ? Schema.decodeUnknownSync(AnyPackage)(jsonOf(file)).dependencies?.[KIT]
    : undefined
  return range === undefined ? [] : [{ name, range }]
})

test("every extension's imports resolve in its pack, against the kit as npm has it", async () => {
  expect(kitExtensions.map((e) => e.name)).toContain("macos")
  const tmp = mkdtempSync(path.join(tmpdir(), "packed-imports-"))
  try {
    const ranges = [...new Set(kitExtensions.map((e) => e.range))]
    const unpacked = await Promise.all(
      ranges.map(async (range, i) => {
        const into = path.join(tmp, String(i))
        await mkdir(into)
        return await published(range, into)
      }),
    )
    const kits = new Map(ranges.map((range, i) => [range, unpacked[i] ?? ""]))
    const unresolved: string[] = []
    for (const { name, range } of kitExtensions) {
      const ext = path.join(repo, "extensions", name)
      const kit = kits.get(range) ?? ""
      for (const rel of filesOf(ext).filter((f) => !/\.test\.tsx?$/u.test(f))) {
        const code = readFileSync(path.join(ext, rel), "utf-8")
        const names = new Map<string, string[]>()
        for (const i of namedImports(code)) {
          names.set(i.from, [...(names.get(i.from) ?? []), ...i.names])
        }
        for (const spec of new Set(
          transpilerOf(rel)
            .scanImports(code)
            .map((i) => i.path),
        )) {
          if (spec.startsWith(".")) {
            if (!relativeResolves(path.join(ext, path.dirname(rel)), spec)) {
              unresolved.push(`${name}/${rel}: ${spec}`)
            }
            continue
          }
          if (spec !== KIT && !spec.startsWith(`${KIT}/`)) {
            continue
          }
          const file = kitFile(kit, spec)
          if (file === null || !existsSync(file)) {
            unresolved.push(`${name}/${rel}: ${spec} (not in ${KIT} ${range} as published)`)
            continue
          }
          const has = new Set(transpilerOf(file).scan(readFileSync(file, "utf-8")).exports)
          for (const imported of names.get(spec) ?? []) {
            if (!has.has(imported)) {
              unresolved.push(
                `${name}/${rel}: ${imported} from ${spec} (not in ${KIT} ${range} as published)`,
              )
            }
          }
        }
      }
    }
    expect(unresolved).toEqual([])
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}, 120_000)
