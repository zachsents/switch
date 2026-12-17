// The print watcher: while a print runs, a camera frame every few minutes, judged against the print's
// start and its last frames by a cheap vision model, and by a stronger one only when the cheap one sees
// something off, and a second opinion when that one is sure. A failure the judge is sure of and the
// second opinion agrees with, or the judge is sure of twice running (spaghetti, a part knocked loose
// or fallen, a layer shift, a blob, support gone, nothing growing), skips that object on a plate of several labelled
// objects, else pauses the job, and puts one urgent card up with the frames. Every verdict is kept with
// its frames (watch/verdicts.jsonl, watch/frames/<job>/) to review false alarms, and what it costs.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { appendFile, writeFile } from "node:fs/promises"
import path from "node:path"

import type { PlateObject } from "./skip.ts"

/** How often a running print's camera is looked at. */
export const WATCH_MS = Math.max(1, Number(process.env.PRINTERS_WATCH_MINUTES ?? "3")) * 60_000
/** The model every frame goes to. */
export const SCREEN = process.env.PRINTERS_WATCH_SCREEN ?? "anthropic/claude-haiku-5.5"
/** The model a frame goes to when the screen sees something off. */
export const JUDGE = process.env.PRINTERS_WATCH_JUDGE ?? "openai/gpt-6.1-sol"
/** A second opinion when the judge is sure: it acts at once if this agrees, else on the judge's next check. */
export const SECOND = process.env.PRINTERS_WATCH_SECOND ?? "google/gemini-3.8-flash"
/** The second opinion's confidence that agrees. */
export const AGREE = 0.6
/** on: act on a failure; log: judge and keep verdicts, never act; off: no watching. */
export const MODE = (process.env.PRINTERS_WATCH ?? "on").toLowerCase()
/** The judge's confidence a failure needs. */
export const SURE = 0.8
/** Checks in a row the judge must be sure on to act without the second opinion agreeing. */
export const STRIKES = Math.max(1, Number(process.env.PRINTERS_WATCH_STRIKES ?? "2"))
/** Frames a check sends besides the reference: the last few looks. */
const RECENT = 3
/** A frame older than this isn't the camera now. */
const FRESH_MS = 60_000
/** Frames of checks that didn't act are deleted after this. */
const KEEP_MS = 14 * 86_400_000

export const KINDS = [
  "none",
  "spaghetti",
  "detached",
  "fallen",
  "layer_shift",
  "blob",
  "support",
  "not_growing",
  "other",
] as const

export interface Verdict {
  readonly view: "clear" | "partly" | "obscured"
  readonly verdict: "ok" | "watch" | "failure" | "unknown"
  readonly kind: string
  readonly where: string
  /** The plate's object it is, by its number, when the plate lists several. */
  readonly object: number | null
  readonly confidence: number
  readonly why: string
}

export interface Seen extends Verdict {
  readonly model: string
  readonly ms: number
  readonly cost: number
}

export const SYSTEM = `You watch a 3D printer's chamber camera for print failures, for a print shop. You see a reference frame from early in this print, then frames from the last few checks in time order, the last one now. Compare them: what was on the plate, what grew, what moved.

FAILURE (needs a person now): spaghetti or a growing tangle/ball of loose filament; a part or prime/purge tower knocked loose, lifted, tipped over, dragged or lying somewhere it wasn't; a layer shift (the top of a part offset from its base); a blob or clump of plastic on the nozzle or part; support that broke away so the part prints in the air; the part not growing while the layers go up.
NOT A FAILURE: one or a few stray strings or wisps; a small fallen support twig or purge scrap lying on the bed; glare, reflections, plate markings or logos; the toolhead hiding the part; motion blur; fixtures of the printer; normal supports, brims, rafts and prime towers; the part simply being small.
If the plate isn't clearly visible in the latest frames, the view is obscured: say "unknown", never failure.
Be conservative: say "failure" only when you'd stop the print yourself; "watch" when something looks off but you're not sure.

Answer with JSON only:
{"view":"clear|partly|obscured","verdict":"ok|watch|failure|unknown","kind":"${KINDS.join("|")}","where":"which part / where on the plate, or empty","object":the failed object's number from the plate's list, or null,"confidence":0.0-1.0,"why":"at most 20 words"}`

const num = (x: unknown, d: number) => (typeof x === "number" && Number.isFinite(x) ? x : d)
const str = (x: unknown) => (typeof x === "string" ? x : "")
const oneOf = <T extends string>(x: unknown, all: readonly T[], d: T): T =>
  all.find((a) => a === x) ?? d

/** A model's answer as a verdict; one that isn't JSON is "unknown", never a failure. */
export const verdictOf = (text: string): Verdict => {
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  let raw: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1))
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      raw = Object.fromEntries(Object.entries(parsed))
    }
  } catch {
    return {
      view: "obscured",
      verdict: "unknown",
      kind: "none",
      where: "",
      object: null,
      confidence: 0,
      why: `unreadable answer: ${text.slice(0, 80)}`,
    }
  }
  const object = typeof raw.object === "number" && Number.isInteger(raw.object) ? raw.object : null
  return {
    view: oneOf(raw.view, ["clear", "partly", "obscured"], "obscured"),
    verdict: oneOf(raw.verdict, ["ok", "watch", "failure", "unknown"], "unknown"),
    kind: oneOf(raw.kind, KINDS, "other"),
    where: str(raw.where),
    object,
    confidence: Math.min(1, Math.max(0, num(raw.confidence, 0))),
    why: str(raw.why),
  }
}

/** What a check tells the model about the print, besides its frames. */
export interface Print {
  readonly name: string
  readonly model: string
  readonly note?: string
  readonly file: string
  readonly layer: number
  readonly layers: number
  readonly objects: readonly PlateObject[]
  readonly skipped: readonly number[]
  /** Someone resumed it after an earlier alarm. */
  readonly resumed: boolean
}

export const promptOf = (p: Print, frames: number) => {
  const lines = [
    `Printer ${p.name}, a Bambu ${p.model}. Plate: ${p.file}.`,
    `Progress: layer ${String(p.layer)} of ${String(p.layers)}.`,
  ]
  if (p.note !== undefined && p.note !== "") {
    lines.push(`In view and not a print: ${p.note}.`)
  }
  if (p.objects.length > 1) {
    lines.push(
      `Its objects (number. name, where on the plate as seen from the printer's front):\n${p.objects
        .map(
          (o) =>
            `${String(o.index)}. ${o.name}${o.where === undefined ? "" : `, ${o.where}`}${p.skipped.includes(o.id) ? " (skipped: no longer printed, its leftovers may stay)" : ""}`,
        )
        .join("\n")}`,
    )
  }
  if (p.resumed) {
    lines.push(
      "Someone looked at this print after an earlier alarm and resumed it, and the reference is from then: flag only a new failure, or one clearly worse than in the reference.",
    )
  }
  lines.push(
    `Frames: the reference, then the last ${String(frames - 1)} looks a few minutes apart, the last one now.`,
  )
  return lines.join("\n")
}

/** What a printer's look needs from the extension. */
export interface Host {
  readonly see: (
    model: string,
    system: string,
    prompt: string,
    images: readonly Uint8Array[],
  ) => Promise<{ readonly text: string; readonly ms: number; readonly cost: number }>
  /** The camera now, or undefined when there's none. */
  readonly frame: (
    printer: string,
  ) => Promise<
    { readonly jpeg: Uint8Array; readonly at: number; readonly live: boolean } | undefined
  >
  /** The plate's objects, when it was sent from here. */
  readonly objects: (file: string) => Promise<readonly PlateObject[] | null>
  /** Skips objects; answers what it did. */
  readonly skip: (printer: string, ids: readonly number[]) => Promise<string>
  readonly pause: (printer: string) => Promise<void>
  /** Puts the card up; answers its id. */
  readonly card: (c: Card) => Promise<string>
  readonly closeCard: (id: string) => Promise<void>
  /** A file in the core's blobs: its key. */
  readonly blob: (jpeg: Uint8Array) => Promise<string>
  readonly caught: (c: Caught) => void
  readonly log: (words: string) => void
}

export interface Card {
  readonly printer: string
  readonly title: string
  readonly body: string
  readonly urgent: boolean
  readonly options: readonly string[]
  readonly frames: readonly string[]
  readonly space?: string
}

export interface Caught {
  readonly printer: string
  readonly name: string
  readonly job: string
  readonly file: string
  readonly layer: number
  readonly kind: string
  readonly where: string
  readonly why: string
  readonly confidence: number
  readonly action: "skipped" | "paused" | "logged"
  readonly object?: string
  readonly item?: string
}

/** A printer as a look sees it. */
export interface Running {
  readonly id: string
  readonly name: string
  readonly model: string
  readonly note?: string
  readonly state: string
  readonly file: string
  readonly layer: number
  readonly layers: number
  readonly job: string
  readonly space?: string
  readonly skipped: readonly number[]
}

interface Shot {
  readonly file: string
  readonly at: number
  readonly layer: number
}

interface Watched {
  readonly job: string
  shots: Shot[]
  ref: Shot | undefined
  strikes: number
  at: number
  busy: boolean
  /** The card it put up for this job, open until the printer runs again or stops. */
  card: string | undefined
  paused: boolean
  resumed: boolean
}

export interface Ledger {
  readonly day: string
  frames: number
  checks: number
  judged: number
  cost: number
  caught: number
}

const dayOf = (at: number) => new Date(at).toLocaleDateString("en-CA")

/** Reads the kept verdicts: every check's line, newest last. */
export const verdicts = (dir = "watch"): Record<string, unknown>[] =>
  existsSync(path.join(dir, "verdicts.jsonl"))
    ? readFileSync(path.join(dir, "verdicts.jsonl"), "utf-8")
        .split("\n")
        .filter((l) => l !== "")
        .flatMap((l) => {
          try {
            const v: unknown = JSON.parse(l)
            return typeof v === "object" && v !== null
              ? [Object.fromEntries(Object.entries(v))]
              : []
          } catch {
            return []
          }
        })
    : []

/** The card's title and words for what it saw and did. */
export const cardText = (
  p: Running,
  v: Verdict,
  action: Caught["action"],
  did: string,
  target: PlateObject | undefined,
) => {
  const kind = v.kind.replace("_", " ")
  const saw = `${p.file}, layer ${String(p.layer)} of ${String(p.layers)}. Saw ${kind}${v.where === "" ? "" : ` (${v.where})`}: ${v.why}`
  if (action === "skipped" && target !== undefined) {
    return {
      title: `${p.name}: ${target.name} failed, skipped it`,
      body: `${saw}\n\nSkipped it; the rest go on.`,
    }
  }
  if (action === "paused") {
    return {
      title: `${p.name} paused: ${kind}`,
      body: `${saw}\n\nPaused the job${did === "" ? "" : `; ${did}`}. Resume once it's cleared, or stop it.`,
    }
  }
  return { title: `${p.name}: looks like ${kind}`, body: `${saw}\n\nWatching only, nothing done.` }
}

export class Watch {
  private readonly host: Host
  private readonly watched = new Map<string, Watched>()
  /** Frames, checks and dollars by day and printer. */
  readonly ledger = new Map<string, Ledger>()
  private readonly going = new Set<Promise<void>>()

  private readonly dir: string
  private readonly frames: string
  private readonly file: string

  /** `dir`: where its verdicts and frames are kept (tests set it). */
  constructor(host: Host, dir = "watch") {
    this.host = host
    this.dir = path.resolve(dir)
    this.frames = path.join(this.dir, "frames")
    this.file = path.join(this.dir, "verdicts.jsonl")
    mkdirSync(this.frames, { recursive: true })
    for (const v of verdicts(this.dir)) {
      const at = num(v.at, 0)
      const printer = str(v.printer)
      const l = this.entry(printer, at)
      l.frames += 1
      l.checks += 1
      l.cost += num(v.cost, 0)
      l.judged += v.judge === undefined ? 0 : 1
      l.caught += v.action === undefined ? 0 : 1
    }
    this.prune()
  }

  private entry(printer: string, at: number) {
    const key = `${dayOf(at)} ${printer}`
    let l = this.ledger.get(key)
    if (l === undefined) {
      l = { day: dayOf(at), frames: 0, checks: 0, judged: 0, cost: 0, caught: 0 }
      this.ledger.set(key, l)
    }
    return l
  }

  /** On each of a printer's reports: a look when one is due. */
  look(p: Running, now = Date.now()) {
    if (MODE === "off") {
      return
    }
    let w = this.watched.get(p.id)
    if (w?.job !== p.job) {
      w = {
        job: p.job,
        shots: [],
        ref: undefined,
        strikes: 0,
        at: 0,
        busy: false,
        card: undefined,
        paused: false,
        resumed: false,
      }
      this.watched.set(p.id, w)
    }
    if (p.state !== "RUNNING") {
      if (p.state === "PAUSE") {
        w.strikes = 0
        w.paused = true
      }
      return
    }
    if (w.paused) {
      // Running again after a pause: what's on the plate now is the new normal.
      w.paused = false
      w.resumed = w.card !== undefined || w.resumed
      w.shots = []
      w.ref = undefined
      w.strikes = 0
      this.settle(w)
    }
    if (w.busy || now - w.at < WATCH_MS || p.layer < 2) {
      return
    }
    w.busy = true
    w.at = now
    const going = this.guarded(p, w, now)
    this.going.add(going)
  }

  private async guarded(p: Running, w: Watched, now: number) {
    try {
      await this.check(p, w, now)
    } catch (error) {
      this.host.log(`watch ${p.id}: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      w.busy = false
    }
  }

  /** Once the looks under way are done. */
  async drained() {
    await Promise.all(this.going)
    this.going.clear()
  }

  /** A job that ended or is running again: its card closes. */
  ended(printer: string) {
    const w = this.watched.get(printer)
    if (w !== undefined) {
      this.settle(w)
      this.watched.delete(printer)
    }
  }

  private settle(w: Watched) {
    if (w.card !== undefined) {
      const id = w.card
      w.card = undefined
      this.host.closeCard(id).catch(() => {
        /* a card already answered stays as it is */
      })
    }
  }

  /** A fresh frame kept on disk as this look's, or undefined when the camera has none now. */
  private async shoot(p: Running, now: number): Promise<Shot | undefined> {
    const frame = await this.host.frame(p.id)
    if (frame === undefined || !frame.live || now - frame.at > FRESH_MS) {
      return undefined
    }
    const folder = path.join(this.frames, p.job.replaceAll(/[^\w.-]/gu, "_"))
    mkdirSync(folder, { recursive: true })
    const file = path.join(folder, `${String(frame.at)}.jpg`)
    await writeFile(file, frame.jpeg)
    return { file, at: frame.at, layer: p.layer }
  }

  private async check(p: Running, w: Watched, now: number) {
    const shot = await this.shoot(p, now)
    if (shot === undefined) {
      return
    }
    w.ref ??= shot
    w.shots = [...w.shots, shot].slice(-RECENT)
    const l = this.entry(p.id, now)
    l.frames += 1
    if (w.shots.length < RECENT) {
      return
    }
    const used = w.shots[0] === w.ref ? w.shots : [w.ref, ...w.shots]
    const images = await Promise.all(used.map(async (s) => await Bun.file(s.file).bytes()))
    const objects = (await this.host.objects(p.file).catch(() => null)) ?? []
    const prompt = promptOf({ ...p, objects, resumed: w.resumed }, used.length)
    const { screen, judge, second, sure, agreed, cost } = await this.judged(prompt, images)
    w.strikes = sure ? w.strikes + 1 : 0
    l.checks += 1
    l.cost += cost
    l.judged += judge === undefined ? 0 : 1
    const acted =
      sure && judge !== undefined && (agreed || w.strikes >= STRIKES) && w.card === undefined
        ? await this.act(p, w, judge, objects, used)
        : undefined
    l.caught += acted === undefined ? 0 : 1
    const line = {
      at: now,
      printer: p.id,
      job: p.job,
      file: p.file,
      layer: p.layer,
      layers: p.layers,
      frames: used.map((s) => s.file),
      screen,
      ...(judge === undefined ? {} : { judge }),
      ...(second === undefined ? {} : { second }),
      strikes: w.strikes,
      cost,
      ...acted,
    }
    await appendFile(this.file, `${JSON.stringify(line)}\n`)
  }

  /** The screen's look, the judge's when it sees something off, the second opinion's when the judge is sure. */
  private async judged(prompt: string, images: readonly Uint8Array[]) {
    const screen = await this.ask(SCREEN, prompt, images)
    const judge =
      screen.verdict === "watch" || screen.verdict === "failure"
        ? await this.ask(JUDGE, prompt, images)
        : undefined
    const sure = judge?.verdict === "failure" && judge.confidence >= SURE
    const second = sure ? await this.ask(SECOND, prompt, images) : undefined
    const agreed = second?.verdict === "failure" && second.confidence >= AGREE
    const cost = screen.cost + (judge?.cost ?? 0) + (second?.cost ?? 0)
    return { screen, judge, second, sure, agreed, cost }
  }

  private async ask(model: string, prompt: string, images: readonly Uint8Array[]): Promise<Seen> {
    const r = await this.host.see(model, SYSTEM, prompt, images)
    return { ...verdictOf(r.text), model, ms: r.ms, cost: r.cost }
  }

  /** Skips the failed object when the judge names one of several left, else pauses. */
  private async handle(p: Running, v: Seen, objects: readonly PlateObject[]) {
    const live = objects.filter((o) => !p.skipped.includes(o.id))
    const target =
      v.object === null || live.length < 2 ? undefined : live.find((o) => o.index === v.object)
    if (MODE !== "on") {
      return { action: "logged" as const, did: "" }
    }
    if (target !== undefined) {
      try {
        return { action: "skipped" as const, did: await this.host.skip(p.id, [target.id]), target }
      } catch (error) {
        await this.host.pause(p.id)
        return { action: "paused" as const, did: `the skip failed (${String(error)})` }
      }
    }
    await this.host.pause(p.id)
    return { action: "paused" as const, did: "" }
  }

  private async act(
    p: Running,
    w: Watched,
    v: Seen,
    objects: readonly PlateObject[],
    used: readonly Shot[],
  ) {
    const { action, did, target } = await this.handle(p, v, objects)
    const frames = await Promise.all(
      used.slice(-2).map(async (s) => await this.host.blob(await Bun.file(s.file).bytes())),
    )
    const kind = v.kind.replace("_", " ")
    const text = cardText(p, v, action, did, target)
    let item: string | undefined
    try {
      item = await this.host.card({
        printer: p.id,
        ...text,
        urgent: action === "paused",
        options: action === "paused" ? ["Resume", "Stop"] : [],
        frames,
        ...(p.space === undefined ? {} : { space: p.space }),
      })
      w.card = item
    } catch (error) {
      this.host.log(`watch ${p.id}: card failed: ${String(error)}`)
    }
    this.host.caught({
      printer: p.id,
      name: p.name,
      job: p.job,
      file: p.file,
      layer: p.layer,
      kind,
      where: v.where,
      why: v.why,
      confidence: v.confidence,
      action,
      ...(target === undefined ? {} : { object: target.name }),
      ...(item === undefined ? {} : { item }),
    })
    return {
      action,
      ...(target === undefined ? {} : { object: target.name }),
      ...(item === undefined ? {} : { item }),
    }
  }

  /** Frames of checks that didn't act go after KEEP_MS; those of a catch stay. */
  private prune() {
    const keep = new Set(
      verdicts(this.dir)
        .filter((v) => v.action !== undefined)
        .flatMap((v) => (Array.isArray(v.frames) ? v.frames.map(String) : [])),
    )
    const old = Date.now() - KEEP_MS
    for (const job of existsSync(this.frames) ? readdirSync(this.frames) : []) {
      const folder = path.join(this.frames, job)
      for (const f of readdirSync(folder)) {
        const file = path.join(folder, f)
        if (!keep.has(file) && statSync(file).mtimeMs < old) {
          rmSync(file)
        }
      }
    }
  }
}
