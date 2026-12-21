// What a request's page is given, in its `cfg` block: shared by the extension that writes it and the
// page (app/request) that reads it. Never a value, only what the page asks for.

export interface PageBrand {
  readonly name: string
  /** A data: URI, or "". */
  readonly logo: string
  /** A #hex colour, or "" for the neutral ink. */
  readonly accent: string
  readonly footer: string
  readonly site: string
}

export interface PageField {
  /** What the post names it by: f1, f2… or "notes". */
  readonly id: string
  readonly label: string
  readonly help: string
  /** `text`: several lines (a note); `secret`: one line, hidden as it's typed. */
  readonly input: "secret" | "text"
  readonly optional: boolean
  readonly received: boolean
}

export interface PageConfig {
  /** `open`: the form; `closed`: it ended or has everything; `missing`: no such link. */
  readonly state: "open" | "closed" | "missing"
  readonly brand: PageBrand
  readonly title: string
  readonly message: string
  readonly fields: readonly PageField[]
  /** When it stops taking sends, ms. */
  readonly ends: number
  /** The request's one-time public key (base64) and the binding each value is sealed to. */
  readonly key: string
  readonly binding: string
}

/** What a send answers. */
export interface SendReply {
  readonly received?: readonly string[]
  readonly waiting?: readonly string[]
  readonly closed?: boolean
  readonly error?: string
}
