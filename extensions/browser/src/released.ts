// What the vault released to the browser (a password, a card's number or code), remembered only as
// its length and a keyed hash, so it's masked in everything the browser says back: a page's words,
// a field's value, a script's result, the console and the network. One long enough to be its own
// (6 characters or more) is masked wherever it shows; a short code (a card's 3 digits, a PIN) only
// where nothing else can be meant: near a code's name on its line, or as all there is to say (a
// script that read the field).
import { randomBytes } from "node:crypto"

/** Shorter than this, a value is any number's: masked only by its context. */
const ALONE = 6
/** How far either side of a code's name a short one is looked for, on its line. */
const NEAR = 160
/** What names a short code (the core's redact.ts's CODE_LABEL, the same words). */
const CODE_NAME =
  /(?<![\p{L}\p{N}])(?:cvc2?|cvv2?|csc|cid|security[ _-]?code|card[ _-]?code|verification[ _-]?(?:code|value)|pin(?:[ _-]?(?:code|number))?|passcode|one[ _-]?time[ _-]?(?:code|password|passcode)|otp|cc[ _-]?csc)(?![\p{L}])/giu
const MASK = "[secret]"

const key = randomBytes(16).toString("hex")
const hashOf = (text: string) => Bun.hash(`${key}${text}`).toString(16)

interface Kept {
  readonly length: number
  readonly hash: string
}

const kept: Kept[] = []

/** Remembers a released value, by its length and hash: never the value. */
export const keepReleased = (value: string) => {
  if (value.length >= 3) {
    const entry = { length: value.length, hash: hashOf(value) }
    if (!kept.some((k) => k.hash === entry.hash)) {
      kept.push(entry)
    }
  }
}

/** Forgets every released value (tests). */
export const forgetReleased = () => {
  kept.length = 0
}

const isShort = (k: Kept) => k.length < ALONE

/** `text` with each long released value masked, wherever it is. */
const maskLong = (text: string) => {
  let out = text
  for (const k of kept.filter((x) => !isShort(x))) {
    for (let i = 0; i + k.length <= out.length; i += 1) {
      if (hashOf(out.slice(i, i + k.length)) === k.hash) {
        out = `${out.slice(0, i)}${MASK}${out.slice(i + k.length)}`
        i += MASK.length - 1
      }
    }
  }
  return out
}

/** Whether `token` is a short released value. */
const shortOne = (token: string) =>
  kept.some((k) => isShort(k) && k.length === token.length && hashOf(token) === k.hash)

/** The spans of short released values near a code's name, on its line. */
const shortSpans = (text: string) => {
  const spans: [number, number][] = []
  for (const m of text.matchAll(CODE_NAME)) {
    const lineStart = text.lastIndexOf("\n", m.index) + 1
    const lineEnd = text.indexOf("\n", m.index)
    const from = Math.max(lineStart, m.index - NEAR)
    const to = Math.min(lineEnd === -1 ? text.length : lineEnd, m.index + m[0].length + NEAR)
    for (const t of text
      .slice(from, to)
      .matchAll(/(?<![\p{L}\p{N}.])[\p{L}\p{N}]{3,5}(?![\p{L}\p{N}])/gu)) {
      if (shortOne(t[0])) {
        spans.push([from + t.index, from + t.index + t[0].length])
      }
    }
  }
  return spans
}

/** `text` with every released value masked, as this module's head says. */
export const maskReleased = (text: string) => {
  if (kept.length === 0) {
    return text
  }
  const out = maskLong(text)
  // All there is: a script's result, a field's value, maybe quoted.
  const whole = /^\s*(?<quote>["'`]?)(?<code>[\p{L}\p{N}]{3,5})\k<quote>\s*$/u.exec(out)?.groups
    ?.code
  if (whole !== undefined && shortOne(whole)) {
    return out.replace(whole, MASK)
  }
  const spans = shortSpans(out)
    .toSorted((a, b) => a[0] - b[0])
    .filter((s, i, all) => i === 0 || s[0] >= (all[i - 1]?.[1] ?? 0))
  let masked = ""
  let at = 0
  for (const [start, end] of spans) {
    masked += `${out.slice(at, start)}${MASK}`
    at = end
  }
  return masked + out.slice(at)
}
