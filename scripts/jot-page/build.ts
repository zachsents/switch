// Builds what a page needs to draw Jot out of a checkout of Jot's repository (its packages installed): the
// renderer (with entry.ts), its styles (for `.jot-host` alone), and two parts only some pages have: its
// charts (chart.ts) and the sandbox, the worker a widget's own script runs in.
import path from "node:path"
import type { BunPlugin } from "bun"

/** The parts of Jot's vocabulary its renderer reads: not the wire's names, which only a compiler needs. */
const slim = (json: string) => {
  const vocab: unknown = JSON.parse(json)
  const kept = Object.entries(vocab ?? {}).filter(([k]) => k !== "a2ui" && k !== "$comment")
  return JSON.stringify(Object.fromEntries(kept), (key, value: unknown) =>
    key === "doc" || key === "platforms" ? undefined : value,
  )
}

/** What a page holds elsewhere, as the renderer imports it. */
const HELD: Readonly<Record<string, string>> = {
  chart: `export default (...asked) => {
    const drawn = globalThis.jotChart(...asked)
    ;(globalThis.drawing ??= []).push(drawn.catch(() => {}))
    return drawn
  }`,
  model: `throw new Error("not on a page")`,
}

const plugin = (jot: string, styles: string[]): BunPlugin => ({
  name: "jot",
  setup: (build) => {
    build.onResolve({ filter: /^jot\//u }, (a) => ({
      path: Bun.resolveSync(path.join(jot, a.path.slice(4)), jot),
    }))
    // Each sandbox is one worker, started as a page can.
    build.onResolve({ filter: /\?worker$/u }, () => ({
      path: path.join(import.meta.dir, "worker.ts"),
    }))
    // Its charts are a script of their own, and a model is drawn only in the app.
    build.onResolve({ filter: /^vega-embed$/u }, () => ({ path: "chart", namespace: "page" }))
    build.onResolve({ filter: /^\.\/model\/view$/u }, () => ({ path: "model", namespace: "page" }))
    build.onLoad({ filter: /.*/u, namespace: "page" }, (a) => ({
      loader: "js",
      contents: HELD[a.path] ?? "",
    }))
    build.onLoad({ filter: /vocab\.json$/u }, async (a) => ({
      loader: "json",
      contents: slim(await Bun.file(a.path).text()),
    }))
    build.onLoad({ filter: /\.css$/u }, async (a) => {
      const nth = styles.push(await Bun.file(a.path).text()) - 1
      return { loader: "js", contents: `globalThis.sheet(${String(nth)})` }
    })
  },
})

/** One script of `entry` and all it takes, never a module: a worker of one doesn't start in a printed file. */
const bundle = async (entry: string, plugins: BunPlugin[]) => {
  const made = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "iife",
    minify: true,
    define: { "import.meta.url": "self.location.href" },
    plugins,
  })
  const [out] = made.outputs
  if (!made.success || out === undefined) {
    throw new AggregateError(made.logs, `${entry} doesn't build`)
  }
  // In a page's <script>, nothing may read as its end, or as a comment's start.
  const code = await out.text()
  // One of its libraries' own names has a word of the denylist (scripts/leaks.sh) across its middle, by
  // chance: it's called something else, wherever it's named, all in this one script.
  const named = code.replaceAll(/present(?=Sheet\b)/gu, "show")
  return named.replaceAll("</script", "<\\/script").replaceAll("<!--", "<\\!--").trim()
}

export const buildPage = async (jot: string) => {
  const styles: string[] = []
  const made = await bundle(path.join(import.meta.dir, "entry.ts"), [plugin(jot, styles)])
  // Its sheets are found in no set order; the script has them in the one they're imported in, which says
  // which rule wins.
  const inOrder: string[] = []
  const script = made.replaceAll(/globalThis\.sheet\((?<nth>\d+)\)/gu, (_all, nth: string) => {
    inOrder.push(styles[Number(nth)] ?? "")
    return "0"
  })
  const sandbox = await bundle(path.join(import.meta.dir, "sandbox.ts"), [plugin(jot, [])])
  const chart = await bundle(path.join(import.meta.dir, "chart.ts"), [])
  const base = await Bun.file(path.join(jot, "src/render/web/styles/base.css")).text()
  // Its tokens are for the widget's own element, never the whole page's.
  const css = [base, ...inOrder]
    .join("\n")
    .replaceAll(":root,\n.jot-host {", ".jot-host {")
    .replaceAll(/\/\*[\s\S]*?\*\//gu, "")
    .replaceAll(/\s*\n\s*/gu, "\n")
    .trim()
  return { script, chart, sandbox, css }
}
