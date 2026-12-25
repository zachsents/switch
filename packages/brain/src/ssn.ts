// US Social Security numbers, by shape: redact.ts names each ("[SSN]"), and a host blanks each where
// it lies in the logs written there (`blankSsns`, core's log-blanks.ts). Three ways they're known:
// - grouped 3-2-4 by one separator, in the ranges the SSA gives out: a phone's 3-3-4, a date and a
//   longer ID never read as one, nor does what's named an order's, a phone's or a tracking number;
// - after a name for one ("SSN", "payeeSsn", "Social Security number"), with no separators or any,
//   past only what a form, JSON or a page's outline puts between the two;
// - before its name, in a field whose value comes first (`value="…" name="ssn"`).
// Nine digits with no name near them are any ID, and stay.

/** Between groups; a file read a byte at a time shows the last two as their UTF-8's bytes. */
const SEP = String.raw`(?:[-\u2010-\u2015 ]|\u00a0|\u00e2\u0080[\u0090-\u0095]|\u00c2\u00a0)`
/** Not in a word, a decimal or a longer ID; an escaped line's end or tab (`\n`) is no word. */
const APART = String.raw`(?:(?<![\w.-])|(?<=\\[nrt]))`
const GROUPED = new RegExp(
  String.raw`${APART}(?!000|666|9)\d{3}(${SEP})(?!00)\d{2}\1(?!0000)\d{4}(?![\w-]|\.\d)`,
  "gu",
)
/** A country's code before it (`+82 …`), or what names another number: it's that. */
const OTHER_BEFORE =
  /(?:\+\d{1,3}[ -]?|\b(?:order|invoice|tracking|part|phone|tel|fax|mobile|call)s?(?:[ _-]*(?:number|num|no|id))?[^\p{L}\p{N}\n]{0,6})$/iu

/** Names one: in words, and at the end of a key in camel case (`payeeSsn`, `payeeSSN`). */
const LABEL = String.raw`(?:(?:(?<![A-Za-z0-9])|(?<=\\[nrt]))(?:[Ss][Ss][Nn]|[Ii][Tt][Ii][Nn]|SS#)|(?<=[a-z0-9])S(?:sn|SN)|[Ss](?:ocial|OCIAL)[ _-]*[Ss](?:ecurity|ECURITY)|[Ss]eguro [Ss]ocial)(?![a-z])`
/** What stands between a name and its number: punctuation and a field's own words, never another key. */
const BETWEEN = String.raw`(?:\\[nrt]|,\s*(?=\\*["']?(?i:value|text|content|label|desc|name|type|tin)\b)|\[ref=\w+\]|[\s"'${"`"}\\:=#()\[\]*_|<>/.-]|(?i:number|num|no|is|was|or|ein|tin|value|text|content|label|desc|description|name|type|placeholder|password|input|field|textbox|string|td|th|dt|dd|tr|span|div|strong|b|p|tax(?:payer)?[ _-]*id(?:entification)?)(?![A-Za-z0-9]))`
/** Words of a sentence up to a colon ("SSN for Jane Doe: …"), none naming another number. */
const SENTENCE = String.raw`(?:(?!(?i:order|invoice|account|acct|phone|tel|routing|ref|tracking|confirm|ticket|case|zip|\bid\b|\bein\b))[^\d\n,;:{}]){0,60}[:=]\s*["'\\]{0,4}`
const LOOSE = String.raw`\d{3}(?:${SEP}|\.){0,3}\d{2}(?:${SEP}|\.){0,3}\d{4}`
const AFTER_LABEL = new RegExp(
  String.raw`(?:${LABEL})(?:${BETWEEN}{0,80}|${SENTENCE})(?<!\d)(${LOOSE})(?![\d]|-\d)`,
  "gdu",
)
const BEFORE_LABEL = new RegExp(
  String.raw`(?i:value)\\*["']?\s*[:=]\s*\\*["'](${LOOSE})\\*["']${BETWEEN}{0,60}(?:${LABEL})`,
  "gdu",
)
const HAS_LABEL = new RegExp(LABEL, "u")

/** All one digit: a blank or a placeholder. */
const placeholder = (s: string) => new Set(s.replaceAll(/\D/gu, "")).size === 1

/** Each SSN in `text`: where it starts and ends (UTF-16), in no order; one found two ways is there twice. */
export const ssnsIn = (text: string) => {
  const out: { start: number; end: number }[] = []
  for (const m of text.matchAll(GROUPED)) {
    const { index } = m
    const end = index + m[0].length
    // Spaced, one of a row of numbers is a column of a table.
    const row =
      !m[0].includes("-") &&
      (/\d[ ]$/u.test(text.slice(0, index).slice(-2)) || /^ \d/u.test(text.slice(end, end + 2)))
    if (!row && !OTHER_BEFORE.test(text.slice(Math.max(0, index - 40), index))) {
      out.push({ start: index, end })
    }
  }
  if (HAS_LABEL.test(text)) {
    for (const re of [AFTER_LABEL, BEFORE_LABEL]) {
      for (const m of text.matchAll(re)) {
        const at = m.indices?.[1]
        if (at !== undefined && !placeholder(m[1] ?? "")) {
          out.push({ start: at[0], end: at[1] })
        }
      }
    }
  }
  return out
}

const KEY = new RegExp(
  String.raw`(?:${LABEL})(?:[ _-]*(?:number|num|no|value|Number|Num|No|Value))?$`,
  "u",
)
const ALONE = new RegExp(String.raw`^\s*${LOOSE}\s*$`, "u")
/** A record's own word for what it holds (`{label: "SSN", value: …}`). */
const HOLDS = /^(?:value|text|content|input|answer|data)$/iu

/**
 * Whether a record's value under `key` is an SSN alone: its key names one, or another of its strings
 * does and this is its value. A number counts, as its nine digits.
 */
export const ssnHeld = (record: object, key: string, value: unknown) => {
  if ((typeof value !== "string" && typeof value !== "number") || !ALONE.test(String(value))) {
    return false
  }
  return (
    !placeholder(String(value)) &&
    (KEY.test(key) ||
      (HOLDS.test(key) &&
        Object.entries(record).some(
          ([k, v]) => k !== key && typeof v === "string" && v.length < 200 && HAS_LABEL.test(v),
        )))
  )
}

const OPEN = new RegExp(
  String.raw`(?:(?:${LABEL})${BETWEEN}{0,80}[\d\s.-]{0,16}|(?<!\d)\d{3}${SEP}(?:\d{1,2}(?:${SEP}\d{0,4})?)?)$`,
  "u",
)

/**
 * Where an SSN that `text` ends partway through may begin, or its length: streamed text is stored in
 * pieces, and one split between two would be known in neither.
 */
export const ssnOpen = (text: string) => {
  const from = Math.max(0, text.length - 200)
  const m = OPEN.exec(text.slice(from))
  return m === null ? text.length : from + m.index
}

/**
 * `text` with each SSN's digits X, the same length: a log blanked in place keeps every other byte
 * where it was. A bare number in JSON stays one, all 9s. The same string when it held none.
 */
export const blankSsns = (text: string) => {
  let out = text
  for (const { start, end } of ssnsIn(text)) {
    const bare =
      /^\d+$/u.test(text.slice(start, end)) &&
      /[:[,]\s*$/u.test(text.slice(Math.max(0, start - 8), start)) &&
      /^\s*[,}\]]/u.test(text.slice(end, end + 8))
    out =
      out.slice(0, start) +
      text.slice(start, end).replaceAll(/\d/gu, bare ? "9" : "X") +
      out.slice(end)
  }
  return out
}
