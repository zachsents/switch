// A chart Switch's own chart parts can't draw, a Vega-Lite spec a client asks a picture of
// (`widget_plot`), as SVG. Vega takes a second to load and as long as its spec's rows need to run,
// never on the core's thread: a child of its own draws each (`switch plot`, plot-draw.ts).
import { Option, Schema } from "effect"

export interface Plotting {
  /** The Vega-Lite spec, its data in it. */
  readonly spec: unknown
  readonly dark: boolean
  /** The room it has. */
  readonly w: number
  readonly h: number
}

/** The drawing and its size, or why there's none, in Vega's words. */
export type Plotted =
  | { readonly svg: string; readonly w: number; readonly h: number }
  | { readonly wrong: string }

export type Plot = (p: Plotting) => Promise<Plotted>

/** A chart takes a fraction of this; one that hasn't drawn by then is stopped. */
const PLOT_MS = 15_000

const decodePlotted = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ svg: Schema.String, w: Schema.Finite, h: Schema.Finite }),
      Schema.Struct({ wrong: Schema.String }),
    ]),
  ),
)

/** Draws each in a child: `argv`, this program run as `plot`. */
export const plotIn =
  (argv: readonly string[]): Plot =>
  async (p) => {
    const child = Bun.spawn([...argv], {
      stdin: new Blob([JSON.stringify(p)]),
      stdout: "pipe",
      stderr: "pipe",
      timeout: PLOT_MS,
    })
    const [said, erred] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    await child.exited
    return Option.getOrElse(decodePlotted(said), () => ({
      wrong:
        child.signalCode === null
          ? `Not drawn: ${erred.trim().split("\n").at(-1) ?? ""}`
          : `Not drawn within ${String(PLOT_MS / 1000)} s`,
    }))
  }
