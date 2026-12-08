// Reading Slack's JSON without trusting its shape.

export type Raw = Readonly<Record<string, unknown>>

export const isRec = (v: unknown): v is Raw =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/** An object, else an empty one. */
export const rec = (v: unknown): Raw => (isRec(v) ? v : {})

/** The objects in an array, else none. */
export const arr = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter(isRec) : [])

/** A string, else empty. */
export const str = (v: unknown): string => (typeof v === "string" ? v : "")

/** The first of these that isn't empty. */
export const first = (...vs: readonly string[]) => vs.find((v) => v !== "") ?? ""

export const parse = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
