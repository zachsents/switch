// The sandbox a widget's script runs in, as Jot's renderer starts one on a page: its script is held by the
// page (packages/gateway/src/jot/page.ts), and what it draws comes back as pictures (sandbox.ts), put on
// the page's own canvas. A canvas a worker draws on itself shows nothing in Safari, or in print.
interface Message {
  readonly t?: string
  readonly canvas?: OffscreenCanvas
  readonly bitmap?: ImageBitmap
  readonly w?: number
  readonly h?: number
  readonly dpr?: number
}

/** The page's canvas for each one given to a sandbox. */
const shownOn = new WeakMap<OffscreenCanvas, HTMLCanvasElement>()
HTMLCanvasElement.prototype.transferControlToOffscreen = function transferControlToOffscreen() {
  const its = new OffscreenCanvas(1, 1)
  shownOn.set(its, this)
  return its
}

/** How long a script that ran has to draw something, before a print goes on without it. */
const FIRST_DRAW_MS = 500

const drawing: Promise<unknown>[] = []
Object.assign(globalThis, { drawing })

export default class PageWorker extends Worker {
  private shown: HTMLCanvasElement | null = null
  private size = ""

  constructor() {
    const script = document.querySelector("#jot-sandbox")?.textContent ?? ""
    super(URL.createObjectURL(new Blob([script], { type: "text/javascript" })))
    const { promise, resolve } = Promise.withResolvers<undefined>()
    // A print waits for it (preview.ts).
    drawing.push(promise)
    this.addEventListener("message", ({ data }: MessageEvent<Message>) => {
      if (data.t === "picture" && data.bitmap !== undefined) {
        this.show(data.bitmap)
        resolve(undefined)
      } else if (data.t === "error") {
        resolve(undefined)
      } else if (data.t === "ready") {
        setTimeout(resolve, this.shown === null ? 0 : FIRST_DRAW_MS)
      }
    })
  }

  private show(bitmap: ImageBitmap) {
    if (this.shown !== null) {
      this.shown.width = bitmap.width
      this.shown.height = bitmap.height
      this.shown.getContext("2d")?.drawImage(bitmap, 0, 0)
    }
    bitmap.close()
  }

  override postMessage(message: Message, given: Transferable[] | StructuredSerializeOptions = {}) {
    if (message.t === "init" && message.canvas !== undefined) {
      this.shown = shownOn.get(message.canvas) ?? null
    }
    // A new size wipes what's drawn, so one that's no news isn't sent; nor is none at all, a canvas out of
    // sight in a tab not shown, which can't be drawn at it.
    const { t, w = 0, h = 0, dpr = 1 } = message
    const size = [w, h, dpr].join("x")
    const news = w > 0 && h > 0 && size !== this.size
    if (t === "init" || t === "resize") {
      this.size = news ? size : this.size
    }
    if (t !== "resize" || news) {
      super.postMessage(message, Array.isArray(given) ? { transfer: given } : given)
    }
  }
}
