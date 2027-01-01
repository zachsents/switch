// Camera frames for a milestone, taken as it's told, and whether a printing printer's camera gives any.
import type { Frame } from "./camera.ts"

/** A frame older than this isn't the camera now. */
const FRESH_MS = 20_000
/** Between a milestone's two frames: the toolhead hiding the part in one has moved by the other. */
const APART_MS = 10_000
/** How long a milestone that needs looking at tries for a first frame. */
const TRY_MS = 60_000
const AGAIN_MS = 6000
/** How often a printing printer's camera is looked at, and again after it gave nothing. */
const LOOK_MS = 5 * 60_000
const DARK_LOOK_MS = 60_000

export interface Eyes {
  readonly frame: () => Promise<Frame | undefined>
  readonly problem: () => string
  /** A picture in the core's blobs: its key. */
  readonly blob: (jpeg: Uint8Array) => Promise<string>
  readonly wait?: (ms: number) => Promise<void>
  readonly now?: () => number
}

export interface Shots {
  readonly attachments?: readonly {
    readonly blob: string
    readonly name: string
    readonly type: string
    readonly size: number
  }[]
  /** Why there are none. */
  readonly camera?: string
}

const fresh = (f: Frame | undefined, now: number): f is Frame =>
  f !== undefined && f.source === "live" && f.jpeg.length > 0 && now - f.at <= FRESH_MS

/** Up to `count` fresh frames, in time order; for more than one, it keeps trying a minute for the first. */
export const shoot = async (eyes: Eyes, printer: string, count: number): Promise<Shots> => {
  const now = eyes.now ?? Date.now
  const wait =
    eyes.wait ??
    (async (ms: number) => {
      await Bun.sleep(ms)
    })
  const until = now() + (count > 1 ? TRY_MS : 0)
  const taken: Frame[] = []
  const take = async (): Promise<void> => {
    const f = await eyes.frame()
    if (fresh(f, now()) && f.at !== taken.at(-1)?.at) {
      taken.push(f)
    }
    if (taken.length < count && now() < until) {
      await wait(taken.length > 0 ? APART_MS : AGAIN_MS)
      await take()
    }
  }
  await take()
  if (taken.length === 0) {
    return { camera: `No picture: ${eyes.problem() || "the camera gave nothing"}` }
  }
  try {
    const attachments = await Promise.all(
      taken.map(async (f, i) => ({
        blob: await eyes.blob(f.jpeg),
        name: `${printer}-${i + 1}.jpg`,
        type: "image/jpeg",
        size: f.jpeg.length,
      })),
    )
    return { attachments }
  } catch (error) {
    return { camera: `Picture not kept: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/** A printing printer's camera looked at now and then, with no model: since when it gives nothing. */
export class Dark {
  since: number | null = null
  private next = 0
  private busy = false
  private readonly frame: () => Promise<Frame | undefined>

  constructor(frame: () => Promise<Frame | undefined>) {
    this.frame = frame
  }

  /** On each report: a look when one is due. Not printing, nothing is counted. */
  look(printing: boolean, now: number) {
    if (!printing) {
      this.since = null
      this.next = now + DARK_LOOK_MS
      return
    }
    if (!this.busy && now >= this.next) {
      this.busy = true
      void this.check(now)
    }
  }

  private async check(now: number) {
    let ok = false
    try {
      const f = await this.frame()
      ok = fresh(f, Math.max(now, f?.at ?? 0))
    } catch {
      // No picture either.
    }
    this.since = ok ? null : (this.since ?? now)
    this.next = now + (ok ? LOOK_MS : DARK_LOOK_MS)
    this.busy = false
  }
}
