// A request's page: what the extension put in its `cfg` block, drawn once. No sign-in, no other
// address: the one request it makes goes back to the page's own.
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import type { PageConfig } from "../../src/request-config.ts"
import "./index.css"
import { Page } from "./page.tsx"

const isConfig = (x: unknown): x is PageConfig =>
  typeof x === "object" && x !== null && "state" in x && "brand" in x && "fields" in x

const lin = (c: number) => (c <= 0.04 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)

/** Ink or white, whichever reads better on `hex`. */
const onAccent = (hex: string) => {
  const full = hex.length === 4 ? hex.replaceAll(/[0-9a-f]/giu, (c) => c + c) : hex
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map(
    (i) => Number.parseInt(full.slice(i, i + 2), 16) / 255,
  )
  const luminance = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
  return (luminance + 0.05) / 0.053 > 1.05 / (luminance + 0.05) ? "#0a0a0a" : "#ffffff"
}

const cfg: unknown = JSON.parse(document.querySelector("#cfg")?.textContent ?? "null")
const root = document.querySelector("#root")

if (isConfig(cfg) && cfg.brand.accent !== "") {
  document.documentElement.style.setProperty("--accent", cfg.brand.accent)
  document.documentElement.style.setProperty("--on-accent", onAccent(cfg.brand.accent))
}

if (root && isConfig(cfg)) {
  createRoot(root).render(
    <StrictMode>
      <Page cfg={cfg} />
    </StrictMode>,
  )
}
