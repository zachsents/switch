// `switch plot`: one chart, its request on stdin, its drawing on stdout (plot.ts). The same frame Jot's
// web renderer gives a spec (github.com/zachsents/jot, src/render/web/escapes/chart.ts), in Switch's
// colors. Its expressions are interpreted, never made into code, and it loads nothing.
import { Schema } from "effect"
import { Error as ErrorLevel, parse, View } from "vega"
import type { LoggerInterface } from "vega"
import { expressionInterpreter } from "vega-interpreter"
import { compile } from "vega-lite"
import type { TopLevelSpec } from "vega-lite"

import type { Plotted, Plotting } from "./plot.ts"

/** Switch's default theme as a chart takes it (the desktop's `src/look.rs`): words, lines and series. */
const COLORS = {
  light: {
    ink: "#0a0a0a",
    ink2: "#555555",
    line: "#c8c8c8",
    hair: "#e8e8e8",
    series: [
      "#2a78d6",
      "#eb6834",
      "#1baf7a",
      "#eda100",
      "#e87ba4",
      "#008300",
      "#6250d6",
      "#e34948",
    ],
  },
  dark: {
    ink: "#ededed",
    ink2: "#a1a1a1",
    line: "#2c2c2c",
    hair: "#1c1c1c",
    series: [
      "#3987e5",
      "#d95926",
      "#199e70",
      "#c98500",
      "#d55181",
      "#008300",
      "#9085e9",
      "#e66767",
    ],
  },
}

const FONT = "system-ui, -apple-system, sans-serif"

const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      spec: Schema.Record(Schema.String, Schema.Unknown),
      dark: Schema.Boolean,
      w: Schema.Finite,
      h: Schema.Finite,
    }),
  ),
)

const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v))
    : {}

const configOf = (dark: boolean) => {
  const { ink, ink2, line, hair, series } = COLORS[dark ? "dark" : "light"]
  const label = { labelColor: ink2, titleColor: ink2 }
  const small = { labelFontSize: 10, titleFontSize: 10, titleFontWeight: 500 }
  return {
    font: FONT,
    view: { stroke: null },
    axis: {
      ...label,
      ...small,
      gridColor: hair,
      domainColor: line,
      tickColor: line,
    },
    legend: { ...label, ...small, orient: "top", symbolSize: 60 },
    title: { color: ink, subtitleColor: ink2 },
    header: label,
    text: { color: ink },
    mark: { color: series[0] },
    range: { category: series },
    line: { strokeWidth: 2 },
  }
}

/** Whether it's one view repeated by a channel. */
const hasFacet = (spec: Record<string, unknown>) => {
  const encoding = record(spec.encoding)
  return ["facet", "row", "column"].some((k) => k in encoding)
}

/** The fields of a spec's own rows, as its first has them. */
const fieldsOf = (data: unknown) => {
  const { values } = record(data)
  return Array.isArray(values) ? Object.keys(record(values[0])) : []
}

const refuse = async () =>
  await Promise.reject(new Error("a chart's data goes in its spec: nothing is loaded"))

/** One view, sized to its room; several side by side keep their own sizes. */
const PLACED = ["facet", "repeat", "concat", "hconcat", "vconcat"]

/** A Vega-Lite spec is whatever its agent wrote: Vega's own compiler is what checks it. */
const isSpec = (spec: Record<string, unknown>): spec is Record<string, unknown> & TopLevelSpec =>
  Object.keys(spec).length > 0

export const drawPlot = async ({ spec: given, dark, w, h }: Plotting): Promise<Plotted> => {
  const own = record(given)
  const single = !PLACED.some((k) => k in own) && !hasFacet(own)
  const spec = {
    $schema: "https://vega.github.io/schema/vega-lite/v6.json",
    background: "transparent",
    ...(single && { width: w, height: h, autosize: { type: "fit", contains: "padding" } }),
    ...own,
    // A room's width said by its page: here the room is known.
    ...(single && own.width === "container" && { width: w }),
    ...(single && own.height === "container" && { height: h }),
    config: { ...configOf(dark), ...record(own.config) },
  }
  if (!isSpec(own) || !isSpec(spec)) {
    return { wrong: "The spec must be one Vega-Lite object" }
  }
  const wrong: string[] = []
  const warned: string[] = []
  const logger: LoggerInterface = {
    level: () => logger,
    error: (...said: readonly unknown[]) => {
      wrong.push(said.map(String).join(" "))
      return logger
    },
    warn: (...said: readonly unknown[]) => {
      warned.push(said.map(String).join(" "))
      return logger
    },
    info: () => logger,
    debug: () => logger,
  }
  const view = new View(parse(compile(spec, { logger }).spec, undefined, { ast: true }), {
    renderer: "none",
    expr: expressionInterpreter,
    logLevel: ErrorLevel,
    logger,
    loader: { load: refuse, sanitize: refuse, http: refuse, file: refuse },
  })
  const svg = await view.toSVG()
  view.finalize()
  // An extent without end of a field its rows don't have is a wrong name, in the spec's own words.
  const has = fieldsOf(own.data)
  const missing = warned.filter((x) => {
    const field = /infinite extent for field "(?<field>[^"]+)"/iu.exec(x)?.groups?.field
    return field === undefined
      ? /loading failed/iu.test(x)
      : has.length > 0 && !has.includes(field) && JSON.stringify(own).includes(`"field":"${field}"`)
  })
  if (wrong.length > 0 || missing.length > 0) {
    const names = has.length > 0 ? ` (the data's fields are: ${has.join(", ")})` : ""
    return { wrong: `${[...wrong, ...missing].slice(0, 3).join("; ")}${names}` }
  }
  const size = /\bwidth="(?<w>[\d.]+)" height="(?<h>[\d.]+)"/u.exec(svg)?.groups
  return { svg, w: Number(size?.w ?? w), h: Number(size?.h ?? h) }
}

/** The child's run: one request read, one answer written. */
export const plot = async () => {
  let said: Plotted
  try {
    said = await drawPlot(decode(await Bun.stdin.text()))
  } catch (error) {
    // A spec Vega doesn't take comes back whole in its words: what's wrong is after it.
    const why = error instanceof Error ? error.message : String(error)
    said = {
      wrong: why.replace(/^Invalid specification [\s\S]*\. Make sure/u, "Not a chart: make sure"),
    }
  }
  await Bun.write(Bun.stdout, JSON.stringify(said))
}
