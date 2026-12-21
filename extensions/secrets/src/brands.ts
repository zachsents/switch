// Brands: how a request's page looks to the person it's sent to. A brand is a name, a logo, an
// accent colour and a footer, kept by id in `brands.json` in the vault's folder; each request picks
// one, and one that picks none (or one since deleted) is drawn neutral: no name, no logo, ink for
// its accent. Nothing here is secret, so it's kept as plain JSON.
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

import { Schema } from "effect"
import { writeFileAtomic } from "switch-ext-kit"

/** The most a logo may be, as a data URI or SVG markup. */
const MOST_LOGO = 96_000
const ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u
const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/iu

export const Brand = Schema.Struct({
  /** How a request names it: lowercase letters, digits and dashes. */
  id: Schema.String,
  /** The name the page shows beside the logo. */
  name: Schema.String,
  /** A data: URI (SVG, PNG, JPEG or WebP); "" for none. */
  logo: Schema.String,
  /** A #hex colour for the send key and the page's marks. */
  accent: Schema.String,
  /** A line at the page's foot ("Questions: ops@example.com"); "" for none. */
  footer: Schema.String,
  /** A link on the footer's name, opened in a new tab; "" for none. */
  site: Schema.String,
})
export type Brand = typeof Brand.Type

export const BrandInput = Schema.Struct({
  id: Schema.String,
  name: Schema.optionalKey(Schema.String),
  /** SVG markup, or a data: URI. "" removes it. */
  logo: Schema.optionalKey(Schema.String),
  accent: Schema.optionalKey(Schema.String),
  footer: Schema.optionalKey(Schema.String),
  site: Schema.optionalKey(Schema.String),
})
export type BrandInput = typeof BrandInput.Type

/** A page with no brand. */
export const NEUTRAL: Brand = {
  id: "",
  name: "",
  logo: "",
  accent: "",
  footer: "",
  site: "",
}

const decodeAll = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ brands: Schema.Array(Brand) })),
)

const fileOf = (folder: string) => path.join(folder, "brands.json")

/** Every brand, by name. */
export const all = (folder: string): readonly Brand[] => {
  const file = fileOf(folder)
  if (!existsSync(file)) {
    return []
  }
  const read = decodeAll(readFileSync(file, "utf-8"))
  return read._tag === "Some" ? read.value.brands.toSorted((a, b) => a.id.localeCompare(b.id)) : []
}

const write = (folder: string, brands: readonly Brand[]) => {
  writeFileAtomic(fileOf(folder), `${JSON.stringify({ brands }, null, 2)}\n`, 0o600)
}

/** The brand `id` names; neutral for "" or one that's gone. */
export const brandOf = (folder: string, id: string): Brand =>
  id === "" ? NEUTRAL : (all(folder).find((b) => b.id === id) ?? NEUTRAL)

/** The brand whose name is `name` (a request made before brands, by who it said was asking). */
export const brandNamed = (folder: string, name: string): Brand | undefined => {
  const want = name.trim().toLowerCase()
  return want === "" ? undefined : all(folder).find((b) => b.name.trim().toLowerCase() === want)
}

const logoOf = (given: string) => {
  const logo = given.trim()
  if (logo === "") {
    return ""
  }
  const uri = logo.startsWith("<")
    ? `data:image/svg+xml;base64,${Buffer.from(logo).toString("base64")}`
    : logo
  if (!/^data:image\/(?:svg\+xml|png|jpeg|webp)(?:;base64)?,/u.test(uri)) {
    throw new Error("A logo is SVG markup or a data: URI of an SVG, PNG, JPEG or WebP image")
  }
  if (uri.length > MOST_LOGO) {
    throw new Error(`A logo is at most ${Math.round(MOST_LOGO / 1000)} KB`)
  }
  return uri
}

const siteOf = (given: string) => {
  const site = given.trim()
  if (site === "") {
    return ""
  }
  const url = URL.parse(site)
  if (url?.protocol !== "https:" && url?.protocol !== "mailto:") {
    throw new Error("A site is an https: or mailto: link")
  }
  return url.href
}

/** Makes a brand, or changes the parts given of one. */
export const save = (folder: string, input: BrandInput): Brand => {
  const id = input.id.trim().toLowerCase()
  if (!ID.test(id)) {
    throw new Error(`${input.id} isn't a brand id: lowercase letters, digits and dashes`)
  }
  const every = all(folder)
  const was = every.find((b) => b.id === id)
  const accent = (input.accent ?? was?.accent ?? "").trim()
  if (accent !== "" && !HEX.test(accent)) {
    throw new Error(`${accent} isn't a #hex colour`)
  }
  const name = (input.name ?? was?.name ?? "").trim()
  if (name === "") {
    throw new Error("A brand has a name")
  }
  const next: Brand = {
    id,
    name,
    logo: input.logo === undefined ? (was?.logo ?? "") : logoOf(input.logo),
    accent: accent.toLowerCase(),
    footer: (input.footer ?? was?.footer ?? "").trim(),
    site: input.site === undefined ? (was?.site ?? "") : siteOf(input.site),
  }
  write(folder, [...every.filter((b) => b.id !== id), next])
  return next
}

/** Forgets a brand: requests that picked it are drawn neutral. */
export const remove = (folder: string, id: string) => {
  const every = all(folder)
  if (!every.some((b) => b.id === id)) {
    throw new Error(`No brand is ${id}`)
  }
  write(
    folder,
    every.filter((b) => b.id !== id),
  )
  return { deleted: id }
}

/** A brand as tools list it: the logo by its size, not its bytes. */
export const shown = (b: Brand) => ({
  id: b.id,
  name: b.name,
  logo: b.logo === "" ? false : `${Math.round(b.logo.length / 100) / 10} KB`,
  ...(b.accent !== "" && { accent: b.accent }),
  ...(b.footer !== "" && { footer: b.footer }),
  ...(b.site !== "" && { site: b.site }),
})
