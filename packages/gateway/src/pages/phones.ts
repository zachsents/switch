// A page's phone numbers made links, as the apps' chats make them (the desktop's autolink.rs, the
// iPhone's AutoLink.swift): a US number as people write one, `tel:+1` and its ten digits, so a
// click calls it. `scripts/autolink-cases.json` holds every surface to the same answers.

/**
 * `+1` or `1` maybe, the area code (in parentheses or not), then the exchange and the line, with
 * spaces, dots or dashes between; or `+1` and ten digits. Area codes and exchanges start 2 to 9,
 * so a date, a version or an order number isn't one.
 */
const PHONE =
  /(?:\+1[ .-]?|1[ .-])?(?:\([2-9]\d{2}\) ?|[2-9]\d{2}[ .-])[2-9]\d{2}[ .-]\d{4}|\+1[2-9]\d{9}/gu

const joined = (c: string | undefined, also: string) =>
  c !== undefined && (/[\p{L}\p{N}]/u.test(c) || also.includes(c))

/**
 * Each phone number in the words: where it starts and ends, and its link. None touching a letter, a
 * digit or what makes it part of something else (`#`, `$`, `/`, `@`, a `-` or `.` going on to
 * digits).
 */
export const phonesIn = (text: string) =>
  [...text.matchAll(PHONE)].flatMap((m) => {
    const start = m.index
    const end = start + m[0].length
    const next = text[end]
    const then = text[end + 1]
    if (joined(text[start - 1], "_-.+/#$@&=?") || joined(next, "_/@")) {
      return []
    }
    if (next !== undefined && "-.".includes(next) && then !== undefined && /\d/u.test(then)) {
      return []
    }
    const digits = m[0].replaceAll(/\D/gu, "")
    return [{ start, end, url: `tel:+1${digits.slice(-10)}` }]
  })

const SKIP = new Set(["a", "code", "pre", "script", "style", "textarea", "button"])

/** HTML with the phone numbers in its words made links: none in a link, code or a script. */
export const phoneLinked = (html: string) => {
  let inside = 0
  return html
    .split(/(?<tag><[^>]*>)/u)
    .map((part) => {
      const tag = /^<(?<close>\/?)(?<name>[a-z][a-z0-9-]*)/iu.exec(part)?.groups
      if (tag?.name !== undefined) {
        if (SKIP.has(tag.name.toLowerCase()) && !part.endsWith("/>")) {
          inside = Math.max(0, inside + (tag.close === "/" ? -1 : 1))
        }
        return part
      }
      if (inside > 0 || part.startsWith("<")) {
        return part
      }
      let out = ""
      let at = 0
      for (const p of phonesIn(part)) {
        out += `${part.slice(at, p.start)}<a href="${p.url}">${part.slice(p.start, p.end)}</a>`
        at = p.end
      }
      return out + part.slice(at)
    })
    .join("")
}
