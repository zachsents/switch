// Where a screenshot's region lies in the document, which Chrome's clip takes: the viewport's
// coordinates (as clicks take them, and as a region is asked for) moved by how far the page is
// scrolled, cut to the page. Without that, a scrolled page's shot is of the document's top, and
// clicks from it land the scroll's distance off.
import { isJson } from "./chrome.ts"
import type { Json } from "./chrome.ts"
import { CallerError } from "./caller-error.ts"

const num = (v: unknown) => (typeof v === "number" ? v : null)
const clamp = (v: number, hi: number) => Math.min(Math.max(v, 0), hi)

/**
 * A region (viewport coordinates, the whole viewport when null) as Page.captureScreenshot's clip,
 * from Page.getLayoutMetrics; `beyond` when part of it is past the viewport (captureBeyondViewport,
 * without which it comes back blank); and the region taken, in the viewport's coordinates.
 */
export const clipFor = (
  metrics: Json,
  region: readonly [number, number, number, number] | null,
  zoom: number,
  ratio: number,
) => {
  const view = isJson(metrics.cssVisualViewport) ? metrics.cssVisualViewport : {}
  const content = isJson(metrics.cssContentSize) ? metrics.cssContentSize : {}
  const width = num(view.clientWidth)
  const height = num(view.clientHeight)
  if (width === null || height === null) {
    throw new Error("No viewport")
  }
  const pageZoom = num(view.zoom) ?? 1
  const left = num(view.pageX) ?? 0
  const top = num(view.pageY) ?? 0
  const pageWidth = Math.max(num(content.width) ?? 0, left + width)
  const pageHeight = Math.max(num(content.height) ?? 0, top + height)
  const [a, b, c, d] = region ?? [0, 0, width, height]
  const x0 = clamp(a + left, pageWidth)
  const y0 = clamp(b + top, pageHeight)
  const x1 = clamp(c + left, pageWidth)
  const y1 = clamp(d + top, pageHeight)
  if (x1 - x0 < 1 || y1 - y0 < 1) {
    throw new CallerError(
      `That region is outside the page: it spans x ${Math.round(-left)}–${Math.round(pageWidth - left)}, y ${Math.round(-top)}–${Math.round(pageHeight - top)} in the viewport's coordinates`,
    )
  }
  return {
    clip: {
      x: x0 * pageZoom,
      y: y0 * pageZoom,
      width: (x1 - x0) * pageZoom,
      height: (y1 - y0) * pageZoom,
      scale: zoom / ratio,
    },
    beyond: x0 < left || y0 < top || x1 > left + width || y1 > top + height,
    region: [x0 - left, y0 - top, x1 - left, y1 - top] as const,
    viewport: { width, height },
    size: { width: Math.round((x1 - x0) * zoom), height: Math.round((y1 - y0) * zoom) },
  }
}
