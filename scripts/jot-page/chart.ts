// The charts of a widget on a page, given to Jot's renderer in place of vega-embed: Vega with its
// expressions interpreted, never made into code, and nothing loaded, in the page's own colors. A script of
// its own, sent only with a page that has a chart (packages/gateway/src/jot/page.ts).
import { Error as ErrorLevel, parse, View } from "vega"
import type { Config, LoggerInterface } from "vega"
import { expressionInterpreter } from "vega-interpreter"
import { compile } from "vega-lite"
import type { TopLevelSpec } from "vega-lite"

const refuse = async () => await Promise.reject(new Error("a page's chart loads nothing"))

const configOf = (host: HTMLElement) => {
  const style = getComputedStyle(host)
  const color = (name: string) => style.getPropertyValue(name).trim()
  const series = Array.from({ length: 8 }, (_, i) => color(`--s${String(i + 1)}`))
  const [ink, quiet, line, faint] = ["--fg", "--muted", "--line", "--soft"].map(color)
  const words = { labelColor: quiet, titleColor: quiet, labelFontSize: 11, titleFontSize: 11 }
  return {
    font: style.fontFamily,
    view: { stroke: null },
    axis: { ...words, titleFontWeight: 400, gridColor: faint, domainColor: line, tickColor: line },
    legend: { ...words, orient: "top", symbolSize: 60 },
    header: words,
    title: { color: ink, subtitleColor: quiet },
    text: { color: ink },
    mark: { color: series[0] },
    range: { category: series },
    line: { strokeWidth: 2 },
  }
}

/** Widest a bar is, and how much of its step at most: Switch's charts, whatever a spec's own bars are. */
const BAR = 24
const BAR_SHARE = 0.7

type Fields = Readonly<Record<string, unknown>>
const fieldsOf = (v: unknown): Fields => (typeof v === "object" && v !== null ? { ...v } : {})

/** A hex color's red, green and blue. */
const parts = (hex: string) => {
  const long = hex.length === 4 ? hex.replaceAll(/[0-9a-f]/giu, "$&$&") : hex
  return [1, 3, 5].map((i) => Number.parseInt(long.slice(i, i + 2), 16))
}

/** The faintest of a color's five shades on `ground`: one part in five of it. */
const least = (color: string, ground: string) => {
  const under = parts(ground)
  return `rgb(${parts(color)
    .map((c, i) => Math.round((c + 4 * (under[i] ?? 0)) / 5))
    .join(",")})`
}

/** Jot's own marks as Switch draws them: bars square and slim, lines straight, no dot on each value. */
const marked = (
  spec: unknown,
  how: {
    readonly step: (encoding: Fields) => number
    readonly ink: (color: unknown) => unknown
    readonly shades: (range: readonly unknown[]) => readonly unknown[]
  },
): unknown => {
  const { step, ink, shades } = how
  const own = fieldsOf(spec)
  const mark = typeof own.mark === "string" ? { type: own.mark } : fieldsOf(own.mark)
  const encoding = fieldsOf(own.encoding)
  const slim =
    mark.type === "bar" && encoding.xOffset === undefined && encoding.yOffset === undefined
  const { cornerRadiusEnd: _round, point: _dots, interpolate, ...rest } = mark
  const line = fieldsOf(mark.line)
  const color = fieldsOf(encoding.color)
  const scale = fieldsOf(color.scale)
  return {
    ...own,
    ...(Array.isArray(scale.range) && {
      encoding: {
        ...encoding,
        color: { ...color, scale: { ...scale, range: shades(scale.range) } },
      },
    }),
    ...(own.mark !== undefined && {
      mark: {
        ...rest,
        ...(mark.color !== undefined && { color: ink(mark.color) }),
        ...(line.color !== undefined && { line: { ...line, color: ink(line.color) } }),
        ...(interpolate !== undefined && interpolate !== "monotone" && { interpolate }),
        ...(slim && { size: Math.max(1, Math.min(BAR, step(encoding) * BAR_SHARE)) }),
      },
    }),
    ...(Array.isArray(own.layer) && {
      layer: own.layer.map((l: unknown) =>
        marked({ ...fieldsOf(l), encoding: fieldsOf(l).encoding ?? own.encoding }, how),
      ),
    }),
  }
}

/** Vega-Lite reads it all and says what's wrong with it itself. */
const isSpec = (v: unknown): v is TopLevelSpec => typeof v === "object" && v !== null

/** As vega-embed is called by Jot: a spec drawn in an element, and what draws it. */
const embed = async (
  host: HTMLElement,
  spec: TopLevelSpec & { width?: unknown; config?: Config; own?: Config },
  { logger }: { logger: LoggerInterface },
) => {
  const wide = spec.width === "container" ? { width: Math.max(60, host.clientWidth) } : {}
  // Jot's own config names its tones; the page's colors go over it.
  const config = { ...spec.config, ...configOf(host) }
  const rows = fieldsOf(spec.data).values
  // How far apart a chart's bars are: its room, shared by the names on that axis.
  const step = ({ x, y }: Fields) => {
    const flat = fieldsOf(x).type === "quantitative"
    const { field } = fieldsOf(flat ? y : x)
    const names = new Set(
      (Array.isArray(rows) ? rows : []).map((r) => String(fieldsOf(r)[String(field)])),
    )
    const room = flat ? Number(fieldsOf(spec).height) || 200 : (wide.width ?? 480) - 40
    return room / Math.max(1, names.size)
  }
  // One series is the first of Switch's colors, not the page's accent.
  const style = getComputedStyle(host)
  const [accent = "", first = "", ground = ""] = [
    "--accent",
    "--s1",
    "--color-background-primary",
  ].map((c) => style.getPropertyValue(c).trim())
  const ink = (color: unknown) => (color === accent ? first : color)
  const shades = (range: readonly unknown[]) =>
    range.at(-1) === accent ? [least(first, ground), first] : range
  // Jot's own chart parts, not a spec an agent wrote: that one is drawn as it's written.
  const drawn =
    host.closest("[data-type=chart]") === null ? marked(spec, { step, ink, shades }) : spec
  const whole: unknown = { ...fieldsOf(drawn), ...wide, config }
  if (!isSpec(whole)) {
    throw new TypeError("not a chart")
  }
  const made = compile(whole, { logger }).spec
  const view = new View(parse(made, undefined, { ast: true }), {
    renderer: "svg",
    container: host,
    hover: true,
    expr: expressionInterpreter,
    logLevel: ErrorLevel,
    logger,
    loader: { load: refuse, sanitize: refuse, http: refuse, file: refuse },
  })
  await view.runAsync()
  const fit = new ResizeObserver(() => {
    if (spec.width === "container" && host.clientWidth > 0) {
      void view.width(host.clientWidth).runAsync()
    }
  })
  fit.observe(host)
  return {
    view,
    finalize: () => {
      fit.disconnect()
      view.finalize()
    },
  }
}

Object.assign(globalThis, { jotChart: embed })
