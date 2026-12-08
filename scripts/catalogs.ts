// Every component desktop's catalogs draw (each catalog's `match name` in apps/desktop/src/widgets),
// the iPhone's draw too: Switch's own and its charts (Catalogs.swift, Charts.swift), and A2UI's
// basic one (Basic.swift). A name only desktop has fails.
const read = async (path: string) => await Bun.file(path).text()
const drawn = (text: string) =>
  [
    ...(/match name \{(?<arms>[^}]*)\}/u
      .exec(text)
      ?.groups?.arms?.matchAll(/"(?<name>\w+)" =>/gu) ?? []),
  ].map((m) => m.groups?.name ?? "")
const named = (text: string, name: RegExp) =>
  [...text.matchAll(name)].map((m) => m.groups?.name ?? "")

const desktop = "apps/desktop/src/widgets"
// The desktop's alone, for now: Document opens the reader, a window of its own the iPhone lacks.
const desktopOnly = new Set(["Document"])
const iphone = "apps/iphone/Switchboard/Widgets"
const switchNames = /ComponentImplementation\(\s*name: "(?<name>\w+)"/gu
const pairs = [
  {
    catalog: "Switch's",
    desktop: [
      ...drawn(await read(`${desktop}/house/mod.rs`)),
      ...drawn(await read(`${desktop}/charts/mod.rs`)),
    ],
    iphone: [
      ...named(await read(`${iphone}/Catalogs.swift`), switchNames),
      ...named(await read(`${iphone}/Charts.swift`), switchNames),
    ],
  },
  {
    catalog: "the basic",
    desktop: drawn(await read(`${desktop}/basic/mod.rs`)),
    iphone: named(await read(`${iphone}/Basic.swift`), /"(?<name>\w+)": \{ AnyView/gu),
  },
]

for (const p of pairs) {
  const missing = p.desktop.filter((n) => !p.iphone.includes(n) && !desktopOnly.has(n))
  if (p.desktop.length === 0 || missing.length > 0) {
    console.error(
      `The iPhone's ${p.catalog} catalog lacks ${missing.join(", ") || "desktop's (none read)"}`,
    )
    process.exitCode = 1
  }
}
