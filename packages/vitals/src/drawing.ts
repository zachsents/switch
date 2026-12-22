// A machine drawn isometric for the vitals widget's picture: what each extension draws its machines
// with (their picture.ts), to their sizes in millimetres, lit from the front left. Each part is an
// extruded rounded rectangle; its sides and top are shaded by which way they face. What's drawn is
// written two ways as it's drawn: as SVG, for the widget's page, and as the script of a Jot `canvas`
// (its calls: Jot's docs/ESCAPES.md), for its Jot.
export type V3 = readonly [number, number, number]

export const C = Math.cos(Math.PI / 6)

/** World (x right, y toward the front, z up) to the picture's plane, y down. */
export const iso = ([x, y, z]: V3): readonly [number, number] => [(x - y) * C, (x + y) / 2 - z]

export const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
export const scale = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k]
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const unit = (a: V3) => scale(a, 1 / Math.hypot(...a))

/** Toward the viewer, and toward the light. */
const VIEWER = unit([1, 1, 1])
const LIGHT = unit([-0.2, 0.55, 1])

const rgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16))
const hex = (c: readonly number[]) =>
  `#${c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`

/** A finish: its colour turned fully away from the light, and fully toward it. */
export interface Finish {
  readonly dark: string
  readonly lit: string
}
/** What a machine stands on, set in under it. */
export const UNDERSIDE: Finish = { dark: "#151516", lit: "#4a4b4e" }

/** `color` moved `t` of the way toward white, or toward black when `t` is negative. */
export const tint = (color: string, t: number) =>
  hex(rgb(color).map((v) => (t >= 0 ? v + (255 - v) * t : v * (1 + t))))

export const shade = (finish: Finish, normal: V3) => {
  const t = 0.4 + 0.6 * Math.max(0, dot(unit(normal), LIGHT))
  const [d, l] = [rgb(finish.dark), rgb(finish.lit)]
  return hex(d.map((v, i) => v + ((l[i] ?? v) - v) * t))
}

/** A rounded rectangle's outline, counter-clockwise in its plane, each point with its outward normal. */
export const outline = (w: number, h: number, r: number) => {
  const c = Math.max(0.01, Math.min(r, w / 2, h / 2))
  const steps = 10
  const corners = [
    [w / 2 - c, h / 2 - c, 0],
    [-(w / 2 - c), h / 2 - c, 90],
    [-(w / 2 - c), -(h / 2 - c), 180],
    [w / 2 - c, -(h / 2 - c), 270],
  ] as const
  return corners.flatMap(([a, b, from]) =>
    Array.from({ length: steps + 1 }, (_, i) => {
      const t = ((from + (90 * i) / steps) * Math.PI) / 180
      return { a: a + c * Math.cos(t), b: b + c * Math.sin(t), na: Math.cos(t), nb: Math.sin(t) }
    }),
  )
}

/** Where a rounded rectangle lies: its centre, its two in-plane axes and its normal. */
export interface Plane {
  readonly at: V3
  readonly u: V3
  readonly v: V3
  readonly n: V3
}

export const FLAT: Omit<Plane, "at"> = { u: [1, 0, 0], v: [0, 1, 0], n: [0, 0, 1] }
/** On a front face, looking toward +y. */
export const FRONT: Omit<Plane, "at"> = { u: [1, 0, 0], v: [0, 0, 1], n: [0, 1, 0] }

export const point = (p: Plane, a: number, b: number, t = 0): V3 =>
  add(add(add(p.at, scale(p.u, a)), scale(p.v, b)), scale(p.n, t))

type Point = readonly [number, number]

const path = (points: readonly Point[]) =>
  `M${points.map(([x, y]) => `${x.toFixed(2)} ${y.toFixed(2)}`).join("L")}Z`

/** Colours along a straight line on the picture's plane. */
export interface Gradient {
  readonly from: Point
  readonly to: Point
  readonly stops: readonly (readonly [at: number, color: string])[]
}

/** A rectangle lying flat: its corner toward the back left, its width and its depth. */
export interface Cell {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly d: number
}

/** A stroke as wide as it says in millimetres, round at its ends, see-through as far as `opacity`. */
interface Stroke {
  readonly width: number
  readonly opacity: number
}

// The script's numbers, as short as they show.
const num = (v: number, digits = 2) =>
  String(Number(v.toFixed(digits)) || 0).replace(/^(?<sign>-?)0\./u, "$<sign>.")
const nums = (...all: number[]) => all.map((v) => num(v)).join(",")
const ink = (fill: string | Gradient) =>
  typeof fill === "string"
    ? `"${fill}"`
    : `linear(${nums(...fill.from, ...fill.to)},[${fill.stops.map(([at, c]) => `[${num(at, 3)},"${c}"]`).join(",")}])`

/** `points` as path data for the script, each from the one before it, in tenths of a millimetre. */
const trail = (points: readonly Point[]) => {
  const tenths = points.map(([x, y]) => [Math.round(x * 10), Math.round(y * 10)] as const)
  return tenths
    .map(([x, y], i) => {
      const [px, py] = tenths[i - 1] ?? [0, 0]
      const [dx, dy] = [num((x - px) / 10), num((y - py) / 10)]
      return `${["M", "l"][i] ?? " "}${dx}${dy.startsWith("-") ? "" : " "}${dy}`
    })
    .join("")
}

/** `all` without what a straight line between those kept passes within `most` of. */
const thin = <T>(all: readonly T[], off: (a: T, b: T, p: T) => number, most: number): T[] => {
  const [a, b] = [all[0], all.at(-1)]
  if (a === undefined || b === undefined || all.length < 3) {
    return [...all]
  }
  const offs = all.map((p) => off(a, b, p))
  const worst = Math.max(...offs.slice(1, -1))
  const at = offs.indexOf(worst, 1)
  return worst <= most
    ? [a, b]
    : [...thin(all.slice(0, at + 1), off, most).slice(0, -1), ...thin(all.slice(at), off, most)]
}
const offLine = (a: Point, b: Point, p: Point) => {
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]]
  const long = Math.hypot(dx, dy)
  return long === 0
    ? Math.hypot(p[0] - a[0], p[1] - a[1])
    : Math.abs((p[0] - a[0]) * dy - (p[1] - a[1]) * dx) / long
}
type Stop = Gradient["stops"][number]
const offBlend = (a: Stop, b: Stop, p: Stop) => {
  const t = b[0] > a[0] ? (p[0] - a[0]) / (b[0] - a[0]) : 0
  const [from, to] = [rgb(a[1]), rgb(b[1])]
  return Math.max(
    ...rgb(p[1]).map((v, i) => Math.abs(v - (from[i] ?? 0) * (1 - t) - (to[i] ?? 0) * t)),
  )
}

// The page's rim round a cap is black at 16% in light and nothing in dark. A canvas's script isn't
// told which it's in, only given the ink by name, near black in light and near white in dark: so its
// rim is two strokes, black and then ink, as much of each as leaves a cap this bright 16% darker in
// light and as it was in dark.
const RIM = 0.16
const INK = { light: 10, dark: 237 }
const rim = (color: string) => {
  const bright = Math.max(1, rgb(color).reduce((a, b) => a + b, 0) / 3)
  const second = (RIM * bright) / (INK.dark - INK.light)
  const first = 1 - (bright - INK.dark * second) / ((1 - second) * bright)
  return nums(Math.max(0, first), second)
}

// A shadow's spread by its blur: Tukey's scale (4.91) over how far a step on the ground's plane
// moves its edge on the page (cos 30°).
const SOFT = 5.67

// What the script draws with. `f` is a rounded rectangle on a plane as path data: the plane's two
// axes, its centre, its size, its corners. `cap` fills one and rims it, `band` fills a run of sides,
// `flat` draws on the ground's plane raised by z, in millimetres, and `px` is a pixel's width.
const HELPERS = `const f = ([a, b, c, d], x, y, w, h, r) => {
  w /= 2, h /= 2, r = Math.max(0, Math.min(r, w, h))
  const at = (s, t) => (x + a * s + c * t).toFixed(3) + " " + (y + b * s + d * t).toFixed(3) + " ", q = r * .448
  const corner = ([s, t]) => {
    const p = [at(s * (w - r), t * h), at(s * (w - q), t * h), at(s * w, t * (h - q)), at(s * w, t * (h - r))]
    return s * t > 0 ? p : p.reverse()
  }
  return "M" + [[1, 1], [1, -1], [-1, -1], [-1, 1]].map((s) => corner(s).join("").replace(" ", ",").replace(" ", "C")).join("L") + "Z"
}
const cap = (d, fill, dark, ink) => {
  shape(d, { fill, stroke: \`rgb(0 0 0 / \${dark})\`, width: px })
  shape(d, { fill: "none", stroke: "fg", width: px, alpha: ink })
}
const band = (d, fill) => shape(d, { fill, stroke: fill, width: px, join: "round" })
const flat = (z, draw) => (save(), translate(0, -z), scale(1.2247, .7071), rotate(Math.PI / 4), draw(), restore())`

/** What's drawn so far, back to front, and how far it reaches on the page. */
export class Drawing {
  private readonly parts: string[] = []
  private readonly defs: string[] = []
  /** The same as the script's calls, and the axes of the planes they lie on, by the name each has there. */
  private readonly calls: string[] = []
  private readonly axes = new Map<string, string>()
  private minX = Infinity
  private minY = Infinity
  private maxX = -Infinity
  private maxY = -Infinity

  project(p: V3) {
    const q = iso(p)
    this.minX = Math.min(this.minX, q[0])
    this.maxX = Math.max(this.maxX, q[0])
    this.minY = Math.min(this.minY, q[1])
    this.maxY = Math.max(this.maxY, q[1])
    return q
  }

  /** `fill` as SVG names it. */
  private painted(fill: string | Gradient) {
    if (typeof fill === "string") {
      return fill
    }
    const id = `g${this.defs.length}`
    const [[x1, y1], [x2, y2]] = [fill.from, fill.to]
    const stops = fill.stops.map(([at, c]) => `<stop offset="${at}" stop-color="${c}"/>`)
    this.defs.push(
      `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${x1.toFixed(2)}" y1="${y1.toFixed(2)}" x2="${x2.toFixed(2)}" y2="${y2.toFixed(2)}">${stops.join("")}</linearGradient>`,
    )
    return `url(#${id})`
  }

  /** The script's name for a plane's axes. */
  private axesOf(plane: Omit<Plane, "at">) {
    const axes = [...iso(plane.u), ...iso(plane.v)].map((v) => num(v, 4)).join(", ")
    const name = this.axes.get(axes) ?? `p${this.axes.size}`
    this.axes.set(axes, name)
    return name
  }

  /** A rounded rectangle as the script's path data. */
  private rounded(plane: Plane, w: number, h: number, r: number) {
    return `f(${this.axesOf(plane)},${nums(...iso(plane.at), w, h, r)})`
  }

  /** A flat rounded rectangle in `plane`, with a pixel's line round it in `edge` if there's one. */
  face(plane: Plane, w: number, h: number, r: number, fill: string | Gradient, edge?: string) {
    const points = outline(w, h, r).map((o) => this.project(point(plane, o.a, o.b)))
    const line =
      edge === undefined
        ? ""
        : ` stroke="${edge}" stroke-width="1" vector-effect="non-scaling-stroke"`
    this.parts.push(`<path d="${path(points)}" fill="${this.painted(fill)}"${line}/>`)
    const how =
      edge === undefined ? ink(fill) : `{ fill: ${ink(fill)}, stroke: "${edge}", width: px }`
    this.calls.push(`shape(${this.rounded(plane, w, h, r)}, ${how})`)
  }

  /** A soft shadow under a footprint `width` × `depth`, its strength the page's `--shadow`. */
  shadow(width: number, depth: number, r: number) {
    const blur = Math.max(width, depth) * 0.035
    const [w, d] = [width * 1.02, depth * 1.02]
    const plane = { at: [0, 0, 0], ...FLAT } as const
    const points = outline(w, d, r).map((o) => this.project(point(plane, o.a, o.b)))
    this.defs.push(
      `<filter id="soft" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="${blur.toFixed(1)}"/></filter>`,
    )
    this.parts.push(
      `<path d="${path(points)}" fill="#000" filter="url(#soft)" style="opacity:var(--shadow)"/>`,
    )
    // A canvas has no blur: footprints over one another, from past its edge to inside it, spaced as a
    // blur's edge falls off (Tukey's lambda, near a Gaussian's quantiles), add up to the page's 28% in
    // light. Not more of them, each fainter: at 2/255 the web and the apps round each apart, and it
    // shows. In dark they stay at 28% where the page has 80%, as its script isn't told which it's in:
    // on a ground that dark, at most 10 levels of 255 lighter.
    this.calls.push(
      `for (let i = .5; i < 21; i++) {
  const e = ${num(SOFT * blur)} * ((1 - i / 21) ** .14 - (i / 21) ** .14)
  shape(f(${this.axesOf(plane)}, 0, 0, ${num(w)} + 2 * e, ${num(d)} + 2 * e, ${num(r + blur)} + e), "#00000004")
}`,
    )
  }

  /**
   * A rounded rectangle in `plane` drawn out `depth` along its normal (or back, when negative):
   * its sides toward the viewer, then its cap toward the viewer. With `round`, the edge of the cap
   * is rounded over that far.
   */
  slab(plane: Plane, w: number, h: number, r: number, depth: number, finish: Finish, round = 0) {
    const ring = outline(w, h, r)
    const up = depth >= 0 ? plane.n : scale(plane.n, -1)
    const capT = depth
    const sideT = depth - Math.sign(depth) * round
    const normal = (o: { na: number; nb: number }) =>
      add(scale(plane.u, o.na), scale(plane.v, o.nb))
    const facing = ring.map((o) => dot(normal(o), VIEWER) > 0)
    // The visible side, as a run round the ring from where it turns toward the viewer.
    const start = facing.findIndex(
      (f, i) => f && facing[(i - 1 + ring.length) % ring.length] !== true,
    )
    const run: number[] = []
    if (start !== -1) {
      run.push((start - 1 + ring.length) % ring.length)
      for (let k = 0; k < ring.length && facing[(start + k) % ring.length] === true; k += 1) {
        run.push((start + k) % ring.length)
      }
      run.push((run.at(-1) ?? 0) + 1)
    }
    const band = (from: number, to: number, inset: number, tilt: number) => {
      const lower = run.map((i) => {
        const o = ring[i % ring.length]
        return o ? this.project(point(plane, o.a, o.b, from)) : ([0, 0] as const)
      })
      const upper = run.map((i) => {
        const o = ring[i % ring.length]
        return o
          ? this.project(point(plane, o.a - o.na * inset, o.b - o.nb * inset, to))
          : ([0, 0] as const)
      })
      const colors = run.map((i) => {
        const o = ring[i % ring.length]
        return shade(finish, o ? add(normal(o), scale(up, tilt)) : up)
      })
      // The page's is drawn piece by piece, each piece's edge in its own colour over the seams.
      for (let k = 0; k + 1 < run.length; k += 1) {
        const quad = [lower[k], lower[k + 1], upper[k + 1], upper[k]].flatMap((p) => (p ? [p] : []))
        const c = colors[k] ?? "#000"
        this.parts.push(
          `<path d="${path(quad)}" fill="${c}" stroke="${c}" stroke-width="1" vector-effect="non-scaling-stroke"/>`,
        )
      }
      // The script's is one shape. Seen along the way it's drawn out, it turns one way from edge to
      // edge, so one gradient straight across that way shades it smoothly.
      const [ex, ey] = iso(up)
      const long = Math.hypot(ex, ey)
      const across = lower.map(([x, y]) => (y * ex - x * ey) / long)
      const [near, far] = [Math.min(...across), Math.max(...across)]
      // The run's two ends can lie past those edges, turning back.
      const ends = [across.indexOf(near), across.indexOf(far)].toSorted((p, q) => p - q)
      const seen = <T>(all: readonly T[]) => all.slice(ends[0], (ends[1] ?? 0) + 1)
      const on = (t: number): Point => [(-ey * t) / long, (ex * t) / long]
      const stops = seen(
        across.map((t, k): Stop => [(t - near) / (far - near || 1), colors[k] ?? "#000000"]),
      ).toSorted((p, q) => p[0] - q[0])
      const fill = ink({ from: on(near), to: on(far), stops: thin(stops, offBlend, 1) })
      // Rounded over, it goes on past them, behind the cap.
      const [low, high] = tilt > 0 ? [lower, upper] : [seen(lower), seen(upper)]
      const edge = [...thin(low, offLine, 0.04), ...thin(high.toReversed(), offLine, 0.04)]
      this.calls.push(`band("${trail(edge)}Z", ${fill})`)
    }
    if (run.length > 0) {
      band(0, sideT, 0, 0)
      if (round > 0) {
        band(sideT, capT, round, 1)
      }
    }
    if (dot(up, VIEWER) > 0) {
      const cap = outline(w - 2 * round, h - 2 * round, r - round).map((o) =>
        this.project(point(plane, o.a, o.b, capT)),
      )
      // Brushed light across it, brightest at the back left.
      const xs = cap.map((p) => p[0])
      const ys = cap.map((p) => p[1])
      const color = shade(finish, up)
      const fill: Gradient = {
        from: [Math.min(...xs), Math.min(...ys)],
        to: [Math.max(...xs), Math.max(...ys)],
        stops: [
          [0, tint(color, 0.35)],
          [0.55, color],
          [1, tint(color, -0.06)],
        ],
      }
      this.parts.push(`<path class="cap" d="${path(cap)}" fill="${this.painted(fill)}"/>`)
      const top = { ...plane, at: point(plane, 0, 0, capT) }
      this.calls.push(
        `cap(${this.rounded(top, w - 2 * round, h - 2 * round, r - round)}, ${ink(fill)}, ${rim(color)})`,
      )
      return fill
    }
    return null
  }

  /** Rectangles lying flat at height `z`, all in `fill`: a keyboard's keys. */
  cells(z: number, cells: readonly Cell[], fill: string) {
    const outlines = cells.map(({ x, y, w, d }) => {
      const corners: V3[] = [
        [x, y, z],
        [x + w, y, z],
        [x + w, y + d, z],
        [x, y + d, z],
      ]
      return path(corners.map((c) => this.project(c)))
    })
    this.parts.push(`<path d="${outlines.join("")}" fill="${fill}"/>`)
    // The script's, a run of alike ones evenly apart as one: the first, how many, and how far apart.
    const runs: { first: Cell; n: number; step: number }[] = []
    for (const c of cells.toSorted((a, b) => a.y - b.y || a.x - b.x)) {
      const last = runs.at(-1)
      const alike =
        last !== undefined &&
        num(last.first.y) === num(c.y) &&
        num(last.first.w) === num(c.w) &&
        num(last.first.d) === num(c.d)
      const step = last ? (c.x - last.first.x) / last.n : 0
      if (alike && (last.n === 1 || num(step) === num(last.step))) {
        last.n += 1
        last.step = step
      } else {
        runs.push({ first: c, n: 1, step: 0 })
      }
    }
    const list = runs.map(({ first: c, n, step }) => `[${nums(c.x, c.y, c.w, c.d, n, step)}]`)
    this.calls.push(
      `flat(${num(z)}, () => {
  for (const [x, y, w, d, n, step] of [${list.join(",")}])
    for (let i = 0; i < n; i++) rect(x + i * step, y, w, d, "${fill}")
})`,
    )
  }

  /** Lines through `runs` of points on the page, in black. */
  lines(runs: readonly (readonly Point[])[], { width, opacity }: Stroke) {
    const d = runs.map((run) => path(run).slice(0, -1)).join("")
    const w = num(width)
    this.parts.push(
      `<path d="${d}" fill="none" stroke="#000" stroke-width="${w}" stroke-linecap="round" opacity="${num(opacity)}"/>`,
    )
    this.calls.push(
      `shape("${runs.map((run) => trail(thin(run, offLine, 0.04))).join("")}", { stroke: "#000", width: ${w}, cap: "round", alpha: ${num(opacity)} })`,
    )
  }

  /**
   * A mark cut in the surface at height `z`, `size` tall: `shapes` (path data in units of its height,
   * x right and y toward the front) in `dark`, over the same moved `shift` in `lit`, with a round bite
   * out of both that shows the surface, `under`.
   */
  mark(
    z: number,
    size: number,
    {
      shapes,
      bite,
      dark,
      lit,
      shift,
      under,
    }: {
      readonly shapes: readonly string[]
      readonly bite: { readonly x: number; readonly y: number; readonly r: number }
      readonly dark: string
      readonly lit: string
      readonly shift: number
      readonly under: string | Gradient
    },
  ) {
    const id = `m${this.defs.length}`
    this.defs.push(
      `<mask id="${id}" maskUnits="userSpaceOnUse" x="-1" y="-1" width="2" height="2"><rect x="-1" y="-1" width="2" height="2" fill="#fff"/><circle cx="${num(bite.x)}" cy="${num(bite.y)}" r="${num(bite.r)}" fill="#000"/></mask>`,
    )
    const t = `matrix(${(C * size).toFixed(3)} ${(size / 2).toFixed(3)} ${(-C * size).toFixed(3)} ${(size / 2).toFixed(3)} 0 ${(-z).toFixed(3)})`
    const copy = (dy: number, fill: string) =>
      `<g transform="translate(0 ${dy.toFixed(4)})">${shapes.map((d) => `<path d="${d}" fill="${fill}"/>`).join("")}</g>`
    this.parts.push(
      `<g transform="${t}"><g mask="url(#${id})">${copy(shift, lit)}${copy(0, dark)}</g></g>`,
    )
    this.calls.push(
      `flat(${num(z)}, () => {
  scale(${num(size)})
  translate(0, ${num(shift, 4)})
  for (const fill of ["${lit}", "${dark}"]) {
    ${shapes.map((d) => `shape("${d}", fill)`).join("\n    ")}
    translate(0, ${num(-shift, 4)})
  }
})`,
    )
    const hole = { at: [bite.x * size, bite.y * size, z], ...FLAT } as const
    this.calls.push(
      `shape(${this.rounded(hole, 2 * bite.r * size, 2 * bite.r * size, bite.r * size)}, ${ink(under)})`,
    )
  }

  /** Where it lies on the page: its left, its top, its width and its height, `margin` round it. */
  private box(margin: number) {
    return [
      this.minX - margin,
      this.minY - margin,
      this.maxX - this.minX + 2 * margin,
      this.maxY - this.minY + 2 * margin,
    ] as const
  }

  /** Both ways of it, `margin` round it. */
  done(margin: number): Picture {
    return { svg: this.svg(margin), script: this.script(margin) }
  }

  private svg(margin: number) {
    const [x, y, w, h] = this.box(margin)
    return `<svg viewBox="${x.toFixed(1)} ${y.toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)}" role="img" aria-hidden="true"><defs>${this.defs.join("")}</defs>${this.parts.join("")}</svg>`
  }

  /** The canvas's script: as large as fits, in its middle, as the page's SVG. */
  private script(margin: number) {
    const [x, y, w, h] = this.box(margin)
    const axes = [...this.axes].map(([v, name]) => `${name} = [${v}]`)
    return `still(() => {
const k = Math.min(w / ${num(w, 1)}, h / ${num(h, 1)}), px = 1 / k, ${axes.join(", ")}
${HELPERS}
translate(w / 2, h / 2), scale(k), translate(${num(-x - w / 2, 1)}, ${num(-y - h / 2, 1)})
${this.calls.join("\n")}
})`
  }
}

/** A machine's picture: SVG markup, and the script of a Jot `canvas` that draws the same. */
export interface Picture {
  readonly svg: string
  readonly script: string
}
