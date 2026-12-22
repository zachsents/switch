// Jot's sandbox for a widget's own script, as a page has it (worker.ts): after each frame that drew
// something, the page is sent its picture.
import { picture, post } from "./kept.ts"
import "jot/src/render/web/escapes/workers/wasm.worker.ts"

let shown: OffscreenCanvas | null = null
let coming = false

const send = async (canvas: OffscreenCanvas) => {
  coming = false
  if (canvas.width > 0 && canvas.height > 0) {
    const bitmap = await picture(canvas)
    post({ t: "picture", bitmap }, { transfer: [bitmap] })
  }
}

/** The next frame's picture goes to the page, after all that's drawn in this one. */
const drew = (canvas: OffscreenCanvas) => {
  if (canvas === shown && !coming) {
    coming = true
    requestAnimationFrame(() => {
      void send(canvas)
    })
  }
}

addEventListener("message", ({ data }: MessageEvent<{ t?: string; canvas?: OffscreenCanvas }>) => {
  if (data.t === "init" && data.canvas !== undefined) {
    shown = data.canvas
  }
})

const context = OffscreenCanvasRenderingContext2D.prototype
for (const name of [
  "fill",
  "stroke",
  "fillRect",
  "strokeRect",
  "clearRect",
  "fillText",
  "strokeText",
  "drawImage",
  "putImageData",
] as const) {
  const draw: unknown = Reflect.get(context, name)
  if (typeof draw === "function") {
    const drawn = function drawn(this: OffscreenCanvasRenderingContext2D, ...how: unknown[]) {
      drew(this.canvas)
      const made: unknown = Reflect.apply(draw, this, how)
      return made
    }
    Object.defineProperty(context, name, { value: drawn })
  }
}
