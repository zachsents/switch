// Reader: documents of any common kind, read in Switch's own reader, with a word's definition and
// a name's Wikipedia article a selection away, and follow-up questions each in a thread of its own,
// anchored to its passage: asked of Switch itself (switch-ext-kit's `Switch.ask`), a real turn in a
// side thread of the document's space, which the space's chat knows of but never shows. What a
// thread settles, that turn pins to the passage as a note (`annotate`), shown in the margin and
// found again wherever another document mentions its term.
import { Effect, Schema } from "effect"
import {
  AppEvents,
  Caller,
  defineApp,
  defineEvent,
  Host,
  Models,
  Progress,
  sideOfThread,
  sideThread,
  Switch,
  SWITCH_CATALOG,
  tool,
} from "switch-ext-kit"
import type {
  AppEventsService,
  Draft,
  HostService,
  LogService,
  ModelsService,
  SwitchService,
} from "switch-ext-kit"

import { anchor, mention, passage, textsOf, within } from "./anchor.ts"
import { changes } from "./diff.ts"
import { words } from "./formats.ts"
import type { Parsed } from "./formats.ts"
import { link, linkable, names, plainOf } from "./links.ts"
import { define as dictionary, wikiTitle, wikipedia } from "./lookup.ts"
import { docId, fromText, isUrl, readSource } from "./source.ts"
import {
  Answered,
  ArticleSummary,
  Asked,
  Commented,
  DictionaryEntry,
  Highlighted,
  Linked,
  LookedUp,
  Noted,
  NoteKind,
  Opened,
  Quote,
  Resolved,
  Uncommented,
  Unhighlighted,
  Unnoted,
  keep,
  load,
  loadDiff,
  logged,
  read,
  record,
  save,
  saveDiff,
  versionsOf,
} from "./store.ts"
import type {
  By,
  CommentRow,
  Compared,
  CommentThreadRow,
  DocRow,
  HighlightRow,
  LookupRow,
  MessageRow,
  NoteRow,
  Passage,
  Stored,
  ThreadRow,
} from "./store.ts"

const BEAT = 5 * 60_000

export const Heartbeat = defineEvent(
  "reader.heartbeat",
  1,
  Schema.Struct({
    entity: Schema.Literal("sense:reader"),
    summary: Schema.String,
    facts: Schema.Struct({ failing: Schema.NullOr(Schema.String), documents: Schema.Finite }),
  }),
)

const id = (prefix: string) => `${prefix}-${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`

/** Recorded in the reader's log and sent to the brain. */
const happen = (draft: Draft) =>
  Effect.gen(function* happening() {
    yield* record(id("e"), draft)
    const events = yield* AppEvents
    yield* Effect.ignore(events.emit(draft), { log: "Warn" })
  })

const attempt = <A>(f: () => Promise<A>) =>
  Effect.tryPromise({ try: f, catch: (e) => (e instanceof Error ? e : new Error(String(e))) })

const plural = (n: number, one: string) =>
  `${n.toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}`

/** What a document is, in a few words: its pages or words. */
const detailOf = (format: string, sections: number, wordCount: number) =>
  format === "pdf" ? plural(sections, "page") : plural(wordCount, "word")

const decodeQuote = Schema.decodeUnknownSync(Schema.fromJsonString(Quote))

const quoteOf = (s: string | null) => (s === null ? null : decodeQuote(s))

// --- Opening ---

/** Its notable terms linked to Wikipedia, once, after it opens. */
const linkTerms = (stored: Stored) =>
  Effect.gen(function* linking() {
    const models = yield* Models
    const text = plainOf(stored.sections.map((s) => s.markdown).join("\n\n"))
    const sample = text.slice(0, 24_000)
    const asked = yield* Effect.option(
      models.complete(
        "triage",
        "You pick what a reader might look up on Wikipedia in a text: notable real people, places, organizations, works, events, and scientific or technical concepts, each only when its Wikipedia article would be about that very thing. Never common words, and never a story's characters or anyone known only from the text. Answer with a JSON array of strings only: each exactly as it is written in the text, at most 60.",
        sample,
      ),
    )
    const named =
      asked._tag === "Some" ? (/\[[\s\S]*\]/u.exec(asked.value.text)?.[0] ?? "[]") : "[]"
    const parsed: unknown = yield* Effect.try((): unknown => JSON.parse(named)).pipe(
      Effect.orElseSucceed(() => []),
    )
    const said = Array.isArray(parsed)
      ? parsed.filter((t): t is string => typeof t === "string" && text.includes(t))
      : []
    const candidates = [...said, ...names(text).slice(0, 80)]
    const terms = yield* attempt(async () => await linkable(candidates, stored.lang, stored.words))
    const latest = load(stored.doc) ?? stored
    const next: Stored = {
      ...latest,
      sections: link(latest.sections, terms, latest.lang),
      version: latest.version + 1,
      linked: true,
    }
    save(next)
    yield* happen(Linked.make({ doc: next.doc, version: next.version, links: terms.size }))
  })

const viewOf = (doc: string, thread?: string) => ({
  app: "reader",
  name: "document",
  input: thread === undefined ? { doc } : { doc, thread },
})

const field = (p: unknown, k: string) => {
  const v: unknown = typeof p === "object" && p !== null ? Reflect.get(p, k) : undefined
  return typeof v === "string" ? v : ""
}

/** A page by its id or title, as `brain_pages` lists them: its link. */
const pageLink = (wanted: string) =>
  Effect.gen(function* finding() {
    const host = yield* Host
    const got = yield* host.call("brain_pages", {})
    // The tool's result: its structured content holds the list.
    const structured: unknown = Reflect.get(got, "structuredContent")
    const pages: unknown =
      typeof structured === "object" && structured !== null
        ? Reflect.get(structured, "pages")
        : undefined
    const list: readonly unknown[] = Array.isArray(pages) ? pages : []
    const key = wanted
      .replace(/^page:/u, "")
      .trim()
      .toLowerCase()
    const hit =
      list.find((p) => field(p, "id").toLowerCase() === key) ??
      list.find((p) => field(p, "title").toLowerCase() === key)
    return hit === undefined ? null : field(hit, "link")
  })

/** Where a source is: a path or an address as given, a published page by its id or title its link. */
const located = (source: string) =>
  Effect.gen(function* locating() {
    if (source === "") {
      return yield* Effect.fail(new Error("Give a source or text"))
    }
    if (
      isUrl(source) ||
      source.startsWith("/") ||
      source.startsWith("~") ||
      source.startsWith("file:")
    ) {
      return source
    }
    const page = yield* pageLink(source)
    if (page === null) {
      return yield* Effect.fail(new Error(`No file, address or page ${source}`))
    }
    return page
  })

const OpenInput = Schema.Struct({
  source: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
})

/** Reads a source or words given into the reader, keeping its words as a version when they changed. */
const readIn = (input: typeof OpenInput.Type) =>
  Effect.gen(function* opening() {
    let source = input.source?.trim() ?? ""
    let parsed: Parsed
    if (input.text === undefined) {
      source = yield* located(source)
      const from = source
      parsed = yield* attempt(async () => await readSource(from))
    } else {
      const title = input.title ?? "Untitled"
      source ||= `text:${docId(input.text)}`
      parsed = fromText(input.text, title, /^\s*</u.test(input.text))
    }
    const doc = docId(source)
    const before = load(doc)
    const caller = yield* Caller
    const stored: Stored = {
      doc,
      source,
      title: input.title ?? parsed.title,
      format: parsed.format,
      lang: parsed.lang,
      ...(parsed.author !== undefined && { author: parsed.author }),
      words: words(parsed),
      sections: parsed.sections,
      ...(parsed.outline !== undefined && parsed.outline.length > 0 && { outline: parsed.outline }),
      version: (before?.version ?? 0) + 1,
      linked: false,
    }
    // A document read before versions were kept: what it had, as the first.
    if (before !== null && versionsOf(doc).length === 0) {
      keep(doc, markdownOf(before), 0)
    }
    save(stored)
    keep(doc, markdownOf(stored), Date.now())
    yield* happen(
      Opened.make({
        doc,
        title: stored.title,
        format: stored.format,
        source,
        words: stored.words,
        sections: stored.sections.length,
        ...(caller.space !== null && { space: caller.space }),
      }),
    )
    yield* Effect.forkDetach(Effect.ignore(linkTerms(stored), { log: "Warn" }))
    return stored
  })

const open = tool(
  "open",
  {
    description:
      "Opens a document in the reader: `source` is a file path on this machine, a web address (an article, a PDF, an EPUB…), or a published page's link, id or title (`page:<id>`); or give `text` (Markdown or HTML) with a `title`. PDF, EPUB, HTML, Markdown, plain text, DOCX, RTF, DOC, ODT, CSV and code. Returns the document and its `view` (show it with brain_show_widget, or a desktop's open_view). Each read whose words changed is kept as a version, for `diff`.",
    closed: true,
    input: OpenInput,
  },
  (input) =>
    Effect.gen(function* opening() {
      const stored = yield* readIn(input)
      return {
        doc: stored.doc,
        title: stored.title,
        format: stored.format,
        words: stored.words,
        sections: stored.sections.length,
        versions: versionsOf(stored.doc).length,
        view: viewOf(stored.doc),
      }
    }),
)

// --- Comparing ---

/** A document's words as one Markdown text. */
const markdownOf = (s: { readonly sections: readonly { readonly markdown: string }[] }) =>
  s.sections.map((sec) => sec.markdown).join("\n\n")

/** Formats compared line by line, as code; the rest as Markdown reads. */
const isProse = (format: string) => format !== "code" && format !== "table"

const Side = Schema.Struct({
  source: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
})

/** When a version was read, as a label: its day and time. */
const labelAt = (at: number) => {
  if (at === 0) {
    return "Earlier"
  }
  const when = Temporal.Instant.fromEpochMilliseconds(at).toZonedDateTimeISO(
    Temporal.Now.timeZoneId(),
  )
  const day = when.toLocaleString("en-US", { month: "short", day: "numeric" })
  return `${day}, ${when.toLocaleString("en-US", { hour: "numeric", minute: "2-digit" })}`
}

/** One side of a comparison: words given, or a source read (not kept in the reader). */
const compared = (side: typeof Side.Type, fallback: string) =>
  Effect.gen(function* siding() {
    if (side.text !== undefined) {
      return { label: side.label ?? fallback, markdown: side.text, title: null, prose: true }
    }
    const from = yield* located(side.source?.trim() ?? "")
    const parsed = yield* attempt(async () => await readSource(from))
    return {
      label: side.label ?? parsed.title,
      markdown: markdownOf(parsed),
      title: parsed.title,
      prose: isProse(parsed.format),
    }
  })

const diffViewOf = (diff: string) => ({ app: "reader", name: "diff", input: { diff } })

const DiffInput = Schema.Struct({
  doc: Schema.optionalKey(Schema.String),
  from: Schema.optionalKey(Schema.Finite),
  to: Schema.optionalKey(Schema.Finite),
  before: Schema.optionalKey(Side),
  after: Schema.optionalKey(Side),
  title: Schema.optionalKey(Schema.String),
})

const diff = tool(
  "diff",
  {
    description:
      "Shows what changed between two versions of a document, words cut and added marked, the rest folded: `doc` (a document's id, or a source as `open` takes, read again now) compares its kept versions, its latest with the one before unless `from` and `to` (1 the first) say; or `before` and `after`, each `{ source }` (a file, an address, a published page) or `{ text }` (Markdown), with a `label`. Use it instead of pasting a diff. Returns its `view` (show it with brain_show_widget, or a desktop's open_view) and how many words were added and cut.",
    closed: true,
    input: DiffInput,
  },
  (input) =>
    Effect.gen(function* comparing() {
      let made: Omit<Compared, "diff">
      if (input.doc === undefined) {
        if (input.before === undefined || input.after === undefined) {
          return yield* Effect.fail(new Error("Give a doc, or a before and an after"))
        }
        const a = yield* compared(input.before, "Before")
        const b = yield* compared(input.after, "After")
        made = {
          title: input.title ?? b.title ?? a.title ?? "Changes",
          before: { label: a.label, markdown: a.markdown },
          after: { label: b.label, markdown: b.markdown },
          prose: a.prose && b.prose,
        }
      } else {
        const s = load(input.doc) ?? (yield* readIn({ source: input.doc }))
        const kept = versionsOf(s.doc)
        const to = input.to ?? kept.length
        const from = input.from ?? to - 1
        const a = kept[from - 1]
        const b = kept[to - 1]
        if (a === undefined || b === undefined) {
          return yield* Effect.fail(
            new Error(
              kept.length < 2
                ? `${s.title} has one version kept; open it again once it changes`
                : `${s.title} has versions 1 to ${kept.length}`,
            ),
          )
        }
        made = {
          title: input.title ?? s.title,
          before: { label: input.before?.label ?? labelAt(a.at), markdown: a.markdown },
          after: { label: input.after?.label ?? labelAt(b.at), markdown: b.markdown },
          prose: isProse(s.format),
        }
      }
      const key = docId(JSON.stringify(made))
      saveDiff({ diff: key, ...made })
      const c = changes(made.before.markdown, made.after.markdown, made.prose)
      return {
        diff: key,
        title: made.title,
        before: made.before.label,
        after: made.after.label,
        added: c.added,
        removed: c.removed,
        view: diffViewOf(key),
      }
    }),
)

const changesTool = tool(
  "changes",
  {
    description:
      "A diff's rows, as its view draws them: `=` kept, `-` cut, `+` added, `~` a line changed in place with its pieces (`p`: [words, 0 kept | -1 cut | 1 added]); `s` a line's kind (h1 to h3, li, q, tr, code); `a` and `b` its line before and after.",
    readOnly: true,
    input: Schema.Struct({ diff: Schema.String }),
  },
  (input) =>
    Effect.gen(function* showing() {
      const made = loadDiff(input.diff)
      if (made === null) {
        return yield* Effect.fail(new Error(`No diff ${input.diff}`))
      }
      const c = changes(made.before.markdown, made.after.markdown, made.prose)
      return {
        diff: made.diff,
        title: made.title,
        before: made.before.label,
        after: made.after.label,
        prose: made.prose,
        added: c.added,
        removed: c.removed,
        rows: c.rows,
      }
    }),
)

// --- Reading ---

const docRows = read((db) => db.query<DocRow, []>("SELECT * FROM docs ORDER BY opened DESC").all())

const counts = read((db) => {
  const rows = db
    .query<{ doc: string; threads: number }, []>(
      "SELECT doc, COUNT(*) AS threads FROM threads GROUP BY doc",
    )
    .all()
  return new Map(rows.map((r) => [r.doc, r.threads]))
})

const openComments = read((db) => {
  const rows = db
    .query<{ doc: string; open: number }, []>(
      "SELECT doc, COUNT(*) AS open FROM comment_threads WHERE resolved = 0 GROUP BY doc",
    )
    .all()
  return new Map(rows.map((r) => [r.doc, r.open]))
})

const documents = tool(
  "documents",
  {
    description:
      "Documents opened in the reader, the latest first, with how many threads and open comment threads each has.",
    readOnly: true,
  },
  () =>
    Effect.gen(function* listing() {
      const rows = yield* docRows
      const threads = yield* counts
      const unresolved = yield* openComments
      return {
        docs: rows.map((r) => ({
          doc: r.doc,
          title: r.title,
          format: r.format,
          source: r.source,
          detail: detailOf(r.format, r.sections, r.words),
          threads: threads.get(r.doc) ?? 0,
          comments: unresolved.get(r.doc) ?? 0,
          opened: r.opened,
        })),
      }
    }),
)

const Doc = Schema.Struct({ doc: Schema.String })

const stored = (doc: string) =>
  Effect.gen(function* finding() {
    const s = load(doc)
    if (s === null) {
      return yield* Effect.fail(new Error(`No document ${doc}`))
    }
    return s
  })

/** The space a document was opened from, else null. */
const spaceOfDoc = (doc: string) =>
  read(
    (db) =>
      db.query<{ space: string | null }, [string]>("SELECT space FROM docs WHERE doc = ?").get(doc)
        ?.space ?? null,
  )

/**
 * Questions whose answer never came (the reader or Switch restarted while it was coming): asked
 * again with the same id, so Switch's answer is read from the turn that took them in.
 */
export const resume = Effect.gen(function* resuming() {
  const waiting = yield* read((db) =>
    db
      .query<
        {
          thread: string
          doc: string
          quote: string | null
          space: string | null
          message: string
          text: string
        },
        []
      >(
        `SELECT t.id AS thread, t.doc, t.quote, t.space, m.id AS message, m.text FROM threads t
         JOIN messages m ON m.id = (SELECT id FROM messages WHERE thread = t.id ORDER BY time DESC, rowid DESC LIMIT 1)
         WHERE m.role = 'user'`,
      )
      .all(),
  )
  yield* Effect.forEach(
    waiting,
    (w) =>
      Effect.gen(function* again() {
        const s = load(w.doc)
        if (s !== null) {
          yield* askSwitch(s, w.thread, w.message, w.text, quoteOf(w.quote), w.space)
        }
      }),
    { concurrency: 4, discard: true },
  )
})

const threadsOf = (doc: string | null, only?: string) =>
  read((db) => {
    const threads =
      only === undefined
        ? db
            .query<ThreadRow, [string]>("SELECT * FROM threads WHERE doc = ? ORDER BY started")
            .all(doc ?? "")
        : db.query<ThreadRow, [string]>("SELECT * FROM threads WHERE id = ?").all(only)
    const messages = db.query<MessageRow, [string]>(
      "SELECT * FROM messages WHERE thread = ? ORDER BY time, rowid",
    )
    return threads.map((t) => {
      const all = messages.all(t.id)
      return {
        id: t.id,
        doc: t.doc,
        quote: quoteOf(t.quote),
        space: t.space,
        started: t.started,
        updated: t.updated,
        waiting: all.at(-1)?.role === "user",
        messages: all.map((m) => ({
          id: m.id,
          role: m.role,
          text: m.text,
          ...(m.failed !== null && { failed: m.failed }),
        })),
      }
    })
  })

const highlightsOf = (doc: string) =>
  read((db) =>
    db
      .query<HighlightRow, [string]>("SELECT * FROM highlights WHERE doc = ? ORDER BY time")
      .all(doc)
      .map((h) => ({ id: h.id, ...decodeQuote(h.quote) })),
  )

/** What the reader calls on a document, by what each does. */
const tools = {
  content: "content",
  define: "define",
  ask: "ask",
  highlight: "highlight",
  unhighlight: "unhighlight",
  editNote: "edit_note",
  deleteNote: "delete_note",
  comment: "comment",
  editComment: "edit_comment",
  deleteComment: "delete_comment",
  resolve: "resolve",
}

const document = tool(
  "document",
  {
    description:
      "A document's title, kind and size, its highlights, its threads with every message, its notes, the notes from other documents whose term it mentions (`seen`), and its comment threads (`comments`, the user's and yours, resolved ones too), by `doc`; `thread` names one to show open.",
    readOnly: true,
    input: Schema.Struct({ doc: Schema.String, thread: Schema.optionalKey(Schema.String) }),
  },
  (input) =>
    Effect.gen(function* reading() {
      const s = yield* stored(input.doc)
      const all = textsOf(s)
      return {
        doc: s.doc,
        title: s.title,
        format: s.format,
        source: s.source,
        ...(s.author !== undefined && { author: s.author }),
        lang: s.lang,
        detail: detailOf(s.format, s.sections.length, s.words),
        version: s.version,
        open: input.thread ?? "",
        highlights: yield* highlightsOf(s.doc),
        threads: (yield* threadsOf(s.doc)).map((t) => ({
          ...t,
          quote: t.quote === null ? null : anchor(all, t.quote),
        })),
        notes: (yield* noteRows(s.doc)).map((n) => noteOut(n, all)),
        seen: yield* seenIn(s),
        space: (yield* spaceOfDoc(s.doc)) ?? "",
        comments: yield* commentsOf(s),
        // In Jot the desktop's reader takes all it needs from this answer, not from a component.
        widget: "document",
        tools,
      }
    }),
)

const content = tool(
  "content",
  {
    description:
      "A document's words as Markdown, section by section (a PDF's pages, an EPUB's chapters), its notable terms linked to Wikipedia, and its own outline when it has one (a PDF's bookmarks, an EPUB's contents); `from` and `count` take a part.",
    readOnly: true,
    input: Schema.Struct({
      doc: Schema.String,
      from: Schema.optionalKey(Schema.Finite),
      count: Schema.optionalKey(Schema.Finite),
    }),
  },
  (input) =>
    Effect.gen(function* reading() {
      const s = yield* stored(input.doc)
      const from = Math.max(0, input.from ?? 0)
      const to = input.count === undefined ? s.sections.length : from + input.count
      return {
        doc: s.doc,
        version: s.version,
        total: s.sections.length,
        sections: s.sections.slice(from, to).map((sec, i) => ({ index: from + i, ...sec })),
        ...(s.outline !== undefined && { outline: s.outline }),
      }
    }),
)

// --- Looking up ---

/** A selection a dictionary could have: a few words, no sentence. */
const wordish = (s: string) =>
  s.length <= 48 && s.split(/\s+/u).length <= 4 && !/[.!?;:]\s/u.test(s)

const decodeDictionary = Schema.decodeUnknownSync(Schema.fromJsonString(DictionaryEntry))
const decodeArticle = Schema.decodeUnknownSync(Schema.fromJsonString(ArticleSummary))

/** A lookup's kept answer by its key: this document's, else any document's; null if never asked. */
const lookedUp = (key: string, doc: string) =>
  read(
    (db) =>
      db
        .query<LookupRow, [string, string]>(
          "SELECT * FROM lookups WHERE key = ? ORDER BY doc = ? DESC, time DESC LIMIT 1",
        )
        .get(key, doc) ?? null,
  )

/**
 * A term's lookup, kept: this document's, else another's (kept with this one too), else fetched
 * once and kept. `article` when it's a Wikipedia link's, no dictionary asked.
 */
const lookUp = (term: string, lang: string, article: boolean, doc: string) =>
  Effect.gen(function* lookingUp() {
    const key = `${article ? "w" : "t"}:${lang}:${term}`
    const kept = yield* lookedUp(key, doc)
    if (kept !== null) {
      const found = {
        term,
        dictionary: kept.dictionary === null ? null : decodeDictionary(kept.dictionary),
        wikipedia: kept.wikipedia === null ? null : decodeArticle(kept.wikipedia),
      }
      if (kept.doc !== doc) {
        yield* happen(LookedUp.make({ key, ...found, ...(doc !== "" && { doc }) }))
      }
      return found
    }
    const [dict, summary] = yield* Effect.all(
      [
        article ? Effect.succeed(null) : attempt(async () => await dictionary(term, lang)),
        attempt(async () => await wikipedia(term, lang)),
      ],
      { concurrency: 2 },
    )
    // A plain lowercase word the dictionary knows means that, not a show or a band of its name.
    const plainWord =
      !article && dict !== null && !term.includes(" ") && term === term.toLowerCase()
    const found = { term, dictionary: dict, wikipedia: plainWord ? null : summary }
    yield* happen(LookedUp.make({ key, ...found, ...(doc !== "" && { doc }) }))
    return found
  })

const define = tool(
  "define",
  {
    description:
      "What a word or name is: its dictionary senses (Wiktionary) and its Wikipedia article's summary, each when there is a real entry. `term`, or a Wikipedia `url`; `doc` gives the language. Each answer is kept with its document and never fetched twice.",
    readOnly: true,
    input: Schema.Struct({
      term: Schema.optionalKey(Schema.String),
      url: Schema.optionalKey(Schema.String),
      doc: Schema.optionalKey(Schema.String),
    }),
  },
  (input) =>
    Effect.gen(function* defining() {
      const lang = (input.doc === undefined ? null : load(input.doc))?.lang ?? "en"
      const wiki = input.url === undefined ? null : wikiTitle(input.url)
      const term = (wiki?.title ?? input.term ?? "")
        .trim()
        .replaceAll(/^[\s"'“”‘’([{]+|[\s"'“”‘’)\]},.;:!?]+$/gu, "")
      if (term === "") {
        return yield* Effect.fail(new Error("Give a term or url"))
      }
      if (wiki === null && !wordish(term)) {
        return { term, dictionary: null, wikipedia: null }
      }
      return yield* lookUp(term, wiki?.lang ?? lang, wiki !== null, input.doc ?? "")
    }),
)

// --- Highlights ---

const highlight = tool(
  "highlight",
  {
    description:
      "Highlights a passage of a document: `quote` is its section, its exact words, and a little before and after.",
    closed: true,
    input: Schema.Struct({ doc: Schema.String, quote: Quote }),
  },
  (input) =>
    Effect.gen(function* marking() {
      yield* stored(input.doc)
      const made = id("hl")
      yield* happen(Highlighted.make({ doc: input.doc, highlight: made, quote: input.quote }))
      return { highlight: made }
    }),
)

const unhighlight = tool(
  "unhighlight",
  {
    description: "Removes a highlight.",
    closed: true,
    input: Schema.Struct({ doc: Schema.String, highlight: Schema.String }),
  },
  (input) =>
    Effect.gen(function* unmarking() {
      yield* happen(Unhighlighted.make(input))
      return { removed: input.highlight }
    }),
)

const highlights = tool(
  "highlights",
  {
    description: "A document's highlights, in the order they were made.",
    readOnly: true,
    input: Doc,
  },
  (input) =>
    Effect.gen(function* listing() {
      return { highlights: yield* highlightsOf(input.doc) }
    }),
)

// --- Threads ---

/** About how much of the document goes beside a question: the passage's section and its neighbours. */
const AROUND = 12_000

/** The document around `section`: that section, then those either side while they fit. */
const aroundOf = (s: Stored, section: number) => {
  const all = s.sections.map((sec) => {
    const label = sec.label ?? ""
    return label === ""
      ? sec.markdown
      : `[${s.format === "pdf" ? "Page " : ""}${label}]\n${sec.markdown}`
  })
  const at = Math.min(Math.max(section, 0), all.length - 1)
  const picked = new Set<number>([at])
  let size = all[at]?.length ?? 0
  for (let d = 1; d < all.length && size < AROUND; d += 1) {
    for (const i of [at - d, at + d]) {
      const part = all[i]
      if (part !== undefined && !picked.has(i) && size + part.length <= AROUND) {
        picked.add(i)
        size += part.length
      }
    }
  }
  return [...picked]
    .toSorted((x, y) => x - y)
    .map((i) => all[i])
    .join("\n\n[…]\n\n")
}

/** The passage a thread is about, as Switch reads it. */
const passageOf = (s: Stored, quote: Passage) => {
  const label = s.sections[quote.section]?.label ?? ""
  const where = label === "" ? "" : ` (${s.format === "pdf" ? "page " : ""}${label})`
  return `The passage this thread is about${where}:\n<passage>\n${quote.prefix ?? ""}[[${quote.exact}]]${quote.suffix ?? ""}\n</passage>\n(The words in [[ ]] are what they selected.)`
}

/**
 * What goes beside the user's question for Switch: the document, the passage and the words around
 * it. The whole document is a call away (reader_content), so a long one isn't sent with every
 * question.
 */
/** A note, a line of what Switch reads. */
const lineOf = (n: { term: string; text: string }) =>
  `- ${n.term}: ${n.text.replaceAll(/\s+/gu, " ")}`

const contextOf = (
  s: Stored,
  threadId: string,
  quote: Passage | null | undefined,
  noted: readonly NoteRow[],
  seen: readonly { term: string; text: string; source: string }[],
) => {
  const author = s.author ?? ""
  return [
    `They're reading "${s.title}"${author === "" ? "" : ` by ${author}`} (${s.format}, doc ${s.doc}) in the reader, and ask about it there, in reader thread ${threadId}. All of it: reader_content with doc ${s.doc}.`,
    quote === null || quote === undefined ? "" : passageOf(s, quote),
    `<document-excerpt>\n${aroundOf(s, quote?.section ?? 0)}\n</document-excerpt>`,
    "Answer in Markdown (math as $…$ or $$…$$), as briefly as the question allows.",
    "When your answer settles something worth keeping beside the passage (what a term means, an idea explained, where to read more), also pin it there as one note with reader_annotate: kind `definition`, `callout` or `link`, `term` as the text writes it, `text` one plain, specific sentence of at most 25 words (no preamble, no restating the question). When nothing is settled, no note.",
    noted.length === 0
      ? ""
      : `This thread's notes (reader_edit_note to change one rather than add another):\n${noted.map((n) => `${lineOf(n)} (${n.id})`).join("\n")}`,
    seen.length === 0
      ? ""
      : `Noted before, in other documents they read:\n${seen.map((n) => `${lineOf(n)} (in "${n.source}")`).join("\n")}`,
  ]
    .filter((p) => p !== "")
    .join("\n\n")
}

/** What a thread's answer says once Switch's turn is over, or why there's none. */
const answered = (said: readonly string[], status: string, result: string) => {
  const answer = said.join("\n\n").trim()
  if (answer !== "") {
    return { answer }
  }
  return { answer: "", failed: status === "done" ? "No answer" : result || "Can't answer now" }
}

/** A reader thread's side thread with Switch, in its space (else Home). */
const sideOf = (thread: string, space: string | null) =>
  sideThread("reader", space ?? "home", thread)

/** A question asked of Switch about a thread's passage, answered (or failed) in the log. */
const askSwitch = (
  s: Stored,
  thread: string,
  message: string,
  question: string,
  quote: Passage | null | undefined,
  space: string | null,
) =>
  Effect.gen(function* asking() {
    const agent = yield* Switch
    const progress = yield* Progress
    const noted = (yield* noteRows(s.doc)).filter((n) => n.thread === thread)
    // Earlier notes on the terms the passage mentions.
    const seen =
      quote === null || quote === undefined
        ? []
        : (yield* seenIn(s)).filter((n) => mention([quote.exact], n.term) !== null)
    const got = yield* Effect.result(
      agent.ask(
        {
          key: thread,
          id: message,
          text: question,
          note: contextOf(s, thread, quote, noted, seen),
          title: `${s.title}${quote === null || quote === undefined ? "" : `: “${quote.exact.slice(0, 60)}”`}`,
          ...(space !== null && { space }),
        },
        (soFar) => progress(soFar),
      ),
    )
    const result =
      got._tag === "Success"
        ? answered(got.success.said, got.success.status, got.success.result)
        : { answer: "", failed: got.failure.message || "Can't answer now" }
    const side = sideOf(thread, space)
    yield* happen(
      Answered.make({
        doc: s.doc,
        thread,
        message: `${message}-answer`,
        answer: result.answer,
        ...(result.failed !== undefined && { failed: result.failed }),
        ...(side !== null && { side }),
      }),
    )
    return result
  })

/** A thread id a client made itself, so it can show the thread before its answer comes. */
const NEW_THREAD = /^th-[0-9a-z]{6,32}$/u

const ask = tool(
  "ask",
  {
    description:
      "Asks Switch a follow-up question about a document in a thread of its own, never in a space's chat: a new thread about `quote` (a passage), or the next question in `thread`; a new `thread` id (`th-` and 6 to 32 lowercase letters or digits) starts that thread. A real turn of Switch's in a side thread of `space` (else the space the document was opened from, else Home), with the document and the passage beside the question; waits for its answer.",
    closed: true,
    input: Schema.Struct({
      doc: Schema.String,
      question: Schema.String,
      thread: Schema.optionalKey(Schema.String),
      quote: Schema.optionalKey(Quote),
      space: Schema.optionalKey(Schema.String),
    }),
  },
  (input) =>
    Effect.gen(function* asking() {
      const s = yield* stored(input.doc)
      const question = input.question.trim()
      if (question === "") {
        return yield* Effect.fail(new Error("Ask something"))
      }
      const thread = input.thread ?? id("th")
      const before = input.thread === undefined ? [] : yield* threadsOf(null, input.thread)
      const [existing] = before
      if (input.thread !== undefined && existing === undefined && !NEW_THREAD.test(input.thread)) {
        return yield* Effect.fail(new Error(`No thread ${input.thread}`))
      }
      const quote = existing?.quote ?? input.quote
      const message = id("m")
      // A thread stays in the space it started in: the asker's, else the document's.
      const caller = yield* Caller
      const space =
        existing === undefined
          ? (input.space ?? caller.space ?? (yield* spaceOfDoc(s.doc)))
          : existing.space
      const side = sideOf(thread, space)
      yield* happen(
        Asked.make({
          doc: s.doc,
          thread,
          message,
          question,
          ...(existing === undefined && quote !== undefined && quote !== null && { quote }),
          ...(existing === undefined && space !== null && { space }),
          ...(side !== null && { side }),
        }),
      )
      const result = yield* askSwitch(s, thread, message, question, quote, space)
      return { thread, ...result, view: viewOf(s.doc, thread) }
    }),
)

const threads = tool(
  "threads",
  {
    description: "A document's threads, each with its passage and every message.",
    readOnly: true,
    input: Doc,
  },
  (input) =>
    Effect.gen(function* listing() {
      return { threads: yield* threadsOf(input.doc) }
    }),
)

const thread = tool(
  "thread",
  {
    description: "One thread by its id: its document, passage and messages.",
    readOnly: true,
    input: Schema.Struct({ thread: Schema.String }),
  },
  (input) =>
    Effect.gen(function* reading() {
      const [t] = yield* threadsOf(null, input.thread)
      if (t === undefined) {
        return yield* Effect.fail(new Error(`No thread ${input.thread}`))
      }
      return { ...t, view: viewOf(t.doc, t.id) }
    }),
)

// --- Notes ---

/** At most this many notes from other documents beside one. */
const SEEN = 24

const noteRows = (doc: string) =>
  read((db) =>
    db.query<NoteRow, [string]>("SELECT * FROM notes WHERE doc = ? ORDER BY made").all(doc),
  )

const noteRow = (note: string) =>
  read((db) => db.query<NoteRow, [string]>("SELECT * FROM notes WHERE id = ?").get(note) ?? null)

/** A note as its tools give it, its passage where it is now when the document's words are given. */
const noteOut = (n: NoteRow, all: readonly string[] | null) => {
  const quote = decodeQuote(n.quote)
  return {
    id: n.id,
    doc: n.doc,
    kind: n.kind,
    term: n.term,
    text: n.text,
    ...(n.url !== null && { url: n.url }),
    quote: all === null ? quote : anchor(all, quote),
    ...(n.thread !== null && { thread: n.thread }),
  }
}

/**
 * Notes from other documents whose term this one mentions, read from the notes as they are: each
 * term's first, at its first mention here, with the title of the document it's from. None for a
 * term this one has its own note on.
 */
const seenIn = (s: Stored) =>
  Effect.gen(function* finding() {
    const rows = yield* read((db) =>
      db
        .query<NoteRow & { title: string }, [string]>(
          "SELECT n.*, d.title FROM notes n JOIN docs d ON d.doc = n.doc WHERE n.doc != ? ORDER BY n.made",
        )
        .all(s.doc),
    )
    const taken = new Set((yield* noteRows(s.doc)).map((n) => n.term.toLowerCase()))
    const all = textsOf(s)
    const out: (ReturnType<typeof noteOut> & { source: string })[] = []
    for (const n of rows) {
      const term = n.term.toLowerCase()
      if (taken.has(term)) {
        continue
      }
      taken.add(term)
      const at = mention(all, n.term)
      if (at !== null) {
        out.push({ ...noteOut(n, null), quote: at, source: n.title })
      }
    }
    return out.toSorted((a, b) => a.quote.section - b.quote.section).slice(0, SEEN)
  })

/**
 * What a note is pinned from: the thread named, else the reader thread whose side thread the
 * calling turn is, else none; and its document.
 */
const noteSource = (named: string | undefined, docNamed: string | undefined) =>
  Effect.gen(function* finding() {
    const caller = yield* Caller
    const side = caller.thread === null ? null : sideOfThread(caller.thread)
    const from = named ?? (side?.app === "reader" ? side.key : null)
    const [t] = from === null ? [] : yield* threadsOf(null, from)
    if (from !== null && t === undefined) {
      return yield* Effect.fail(new Error(`No thread ${from}`))
    }
    const doc = t?.doc ?? docNamed
    if (doc === undefined) {
      return yield* Effect.fail(new Error("Give a thread, or a doc and a passage"))
    }
    if (t !== undefined && docNamed !== undefined && docNamed !== t.doc) {
      return yield* Effect.fail(new Error(`Thread ${t.id} is about ${t.doc}`))
    }
    return { t, s: yield* stored(doc) }
  })

/** A note's passage: `said` (words in the thread's passage, else the document), else the thread's. */
const passageFor = (s: Stored, own: Passage | null, said: string) => {
  const quote =
    said === ""
      ? own
      : ((own === null ? null : within(own, said)) ?? passage(textsOf(s), said, own?.section ?? 0))
  return quote === null
    ? Effect.fail(
        new Error(said === "" ? "Give a passage" : `No “${said.slice(0, 60)}” in ${s.title}`),
      )
    : Effect.succeed(quote)
}

const annotate = tool(
  "annotate",
  {
    description:
      "Pins a short note to a passage of a document, shown in its margin and beside the first mention of its `term` in other documents: `definition` (what a term means), `callout` (an idea explained) or `link` (where to read more, its `url`). Only for what the user asked: in a reader thread's turn, once the thread has settled something worth keeping (the thread is that turn's own unless `thread` names one; the passage is the thread's, or `passage`, words in it or in the document), or when the user asks for a note (`doc` and `passage`). Never on your own. `text` is one plain, specific sentence of Markdown, at most 25 words; `term` as the document writes it.",
    closed: true,
    input: Schema.Struct({
      kind: NoteKind,
      term: Schema.String,
      text: Schema.String,
      url: Schema.optionalKey(Schema.String),
      thread: Schema.optionalKey(Schema.String),
      doc: Schema.optionalKey(Schema.String),
      passage: Schema.optionalKey(Schema.String),
    }),
  },
  (input) =>
    Effect.gen(function* noting() {
      const { t, s } = yield* noteSource(input.thread, input.doc)
      const { doc } = s
      const quote = yield* passageFor(s, t?.quote ?? null, input.passage?.trim() ?? "")
      const term = input.term.trim()
      const text = input.text.trim()
      if (term === "" || text === "") {
        return yield* Effect.fail(new Error("Give a term and its text"))
      }
      const same = (yield* noteRows(doc)).find((n) => n.term.toLowerCase() === term.toLowerCase())
      if (same !== undefined) {
        return yield* Effect.fail(new Error(`Already noted: ${same.id} (edit_note changes it)`))
      }
      const note = id("nt")
      const url = input.url?.trim() ?? ""
      yield* happen(
        Noted.make({
          doc,
          note,
          kind: input.kind,
          term,
          text,
          ...(url !== "" && { url }),
          quote,
          ...(t !== undefined && { thread: t.id }),
        }),
      )
      return { note, doc, term, view: viewOf(doc) }
    }),
)

const editNote = tool(
  "edit_note",
  {
    description:
      "Changes a note: its `text`, `term`, `kind` or `url` (an empty `url` takes it away).",
    closed: true,
    input: Schema.Struct({
      note: Schema.String,
      kind: Schema.optionalKey(NoteKind),
      term: Schema.optionalKey(Schema.String),
      text: Schema.optionalKey(Schema.String),
      url: Schema.optionalKey(Schema.String),
    }),
  },
  (input) =>
    Effect.gen(function* editing() {
      const n = yield* noteRow(input.note)
      if (n === null) {
        return yield* Effect.fail(new Error(`No note ${input.note}`))
      }
      const term = input.term?.trim() ?? n.term
      const text = input.text?.trim() ?? n.text
      if (term === "" || text === "") {
        return yield* Effect.fail(new Error("A note needs a term and text"))
      }
      const url = input.url === undefined ? (n.url ?? "") : input.url.trim()
      yield* happen(
        Noted.make({
          doc: n.doc,
          note: n.id,
          kind: input.kind ?? n.kind,
          term,
          text,
          ...(url !== "" && { url }),
          quote: decodeQuote(n.quote),
          ...(n.thread !== null && { thread: n.thread }),
        }),
      )
      return { note: n.id, doc: n.doc, term, text }
    }),
)

const deleteNote = tool(
  "delete_note",
  {
    description: "Deletes a note.",
    closed: true,
    input: Schema.Struct({ note: Schema.String }),
  },
  (input) =>
    Effect.gen(function* deleting() {
      const n = yield* noteRow(input.note)
      if (n === null) {
        return yield* Effect.fail(new Error(`No note ${input.note}`))
      }
      yield* happen(Unnoted.make({ doc: n.doc, note: n.id }))
      return { deleted: n.id }
    }),
)

const notes = tool(
  "notes",
  {
    description:
      "Notes pinned to passages: a document's (`doc`), with the notes from other documents whose term it mentions (`seen`); every note about a `term`, in any document (or in `doc`); or, with neither, the latest notes everywhere.",
    readOnly: true,
    input: Schema.Struct({
      doc: Schema.optionalKey(Schema.String),
      term: Schema.optionalKey(Schema.String),
    }),
  },
  (input) =>
    Effect.gen(function* listing() {
      const term = input.term?.trim().toLowerCase() ?? ""
      if (term === "" && input.doc !== undefined) {
        const s = yield* stored(input.doc)
        const all = textsOf(s)
        return {
          notes: (yield* noteRows(s.doc)).map((n) => noteOut(n, all)),
          seen: yield* seenIn(s),
        }
      }
      const rows = yield* read((db) =>
        db
          .query<NoteRow & { title: string }, [string, string]>(
            `SELECT n.*, d.title FROM notes n JOIN docs d ON d.doc = n.doc
             WHERE (?1 = '' OR instr(lower(n.term), ?1) > 0 OR instr(?1, lower(n.term)) > 0)
               AND (?2 = '' OR n.doc = ?2)
             ORDER BY n.made DESC LIMIT 200`,
          )
          .all(term, input.doc ?? ""),
      )
      return { notes: rows.map((n) => ({ ...noteOut(n, null), title: n.title })) }
    }),
)

// --- Comments ---

/** Who's calling: Switch (a turn's call names its thread), else the user in the reader. */
const byCaller = Effect.gen(function* who() {
  const caller = yield* Caller
  const by: By = caller.thread === null ? "user" : "agent"
  return by
})

/** A comment id a client made itself, so it can show the comment before the data comes. */
const NEW_COMMENT = /^cm-[0-9a-z]{6,32}$/u

const threadRow = (wanted: string) =>
  read(
    (db) =>
      db
        .query<CommentThreadRow, [string]>("SELECT * FROM comment_threads WHERE id = ?")
        .get(wanted) ?? null,
  )

const commentRow = (wanted: string) =>
  read(
    (db) =>
      db
        .query<CommentRow & { doc: string }, [string]>(
          "SELECT c.*, t.doc FROM comments c JOIN comment_threads t ON t.id = c.thread WHERE c.id = ?",
        )
        .get(wanted) ?? null,
  )

/** A comment thread as its tools give it, its passage where it is now (`lost` when it's gone). */
const threadOut = (t: CommentThreadRow, all: readonly string[], rows: readonly CommentRow[]) => {
  const quote = decodeQuote(t.quote)
  const exact = quote.exact.replaceAll(/[^\S\n]+/gu, " ").trim()
  return {
    id: t.id,
    doc: t.doc,
    quote: anchor(all, quote),
    ...(!all.some((text) => text.includes(exact)) && { lost: true }),
    by: t.by,
    resolved: t.resolved === 1,
    ...(t.resolved_by !== null && { resolvedBy: t.resolved_by }),
    comments: rows.map((c) => ({
      id: c.id,
      by: c.by,
      text: c.text,
      made: c.made,
      ...(c.edited !== c.made && { edited: c.edited }),
    })),
  }
}

/** A document's comment threads, in the order they were started. */
const commentsOf = (s: Stored, unresolved = false) =>
  Effect.gen(function* listing() {
    const all = textsOf(s)
    return yield* read((db) => {
      const started = db
        .query<CommentThreadRow, [string, number]>(
          "SELECT * FROM comment_threads WHERE doc = ? AND (? = 0 OR resolved = 0) ORDER BY made",
        )
        .all(s.doc, unresolved ? 1 : 0)
      const inThread = db.query<CommentRow, [string]>(
        "SELECT * FROM comments WHERE thread = ? ORDER BY made, rowid",
      )
      return started.map((t) => threadOut(t, all, inThread.all(t.id)))
    })
  })

/** What an event about a document's comments carries of it: its title and space. */
const aboutDoc = (s: Stored) =>
  Effect.gen(function* about() {
    const space = yield* spaceOfDoc(s.doc)
    return { doc: s.doc, title: s.title, ...(space !== null && { space }) }
  })

const comment = tool(
  "comment",
  {
    description:
      "Comments on a passage of a document, in its margin beside the words, as the user's own comments are: a new thread on `passage` (words in the document) or `quote` (a passage as the reader gives one), or a reply in `thread`. Yours are for open, non-urgent questions and open design decisions on a page or plan, which the user answers inline or resolves when they get to it; never in place of an ask: anything urgent or blocking still goes to an ask (autonomy_action_item). When you've acted on a comment of the user's (revised the page and opened it again so its words are current), reply in its thread and resolve it.",
    closed: true,
    input: Schema.Struct({
      doc: Schema.String,
      text: Schema.String,
      thread: Schema.optionalKey(Schema.String),
      passage: Schema.optionalKey(Schema.String),
      quote: Schema.optionalKey(Quote),
      /** A new comment's id a client made (`cm-` and 6 to 32 lowercase letters or digits). */
      id: Schema.optionalKey(Schema.String),
    }),
  },
  (input) =>
    Effect.gen(function* commenting() {
      const s = yield* stored(input.doc)
      const text = input.text.trim()
      if (text === "") {
        return yield* Effect.fail(new Error("Say something"))
      }
      if (input.id !== undefined && !NEW_COMMENT.test(input.id)) {
        return yield* Effect.fail(new Error(`Not a comment id: ${input.id}`))
      }
      const made = input.id ?? id("cm")
      const by = yield* byCaller
      const about = yield* aboutDoc(s)
      if (input.thread !== undefined) {
        const t = yield* threadRow(input.thread)
        if (t === null || t.doc !== s.doc) {
          return yield* Effect.fail(new Error(`No comment thread ${input.thread} in ${s.title}`))
        }
        yield* happen(Commented.make({ ...about, thread: t.id, comment: made, by, text }))
        return { thread: t.id, comment: made, view: viewOf(s.doc) }
      }
      const said = input.passage?.trim() ?? ""
      const quote = said === "" ? (input.quote ?? null) : passage(textsOf(s), said, 0)
      if (quote === null) {
        return yield* Effect.fail(
          new Error(said === "" ? "Give a passage" : `No “${said.slice(0, 60)}” in ${s.title}`),
        )
      }
      yield* happen(Commented.make({ ...about, thread: made, comment: made, by, text, quote }))
      return { thread: made, comment: made, view: viewOf(s.doc) }
    }),
)

const comments = tool(
  "comments",
  {
    description:
      "Comment threads, each with its passage (where it is now; `lost` when the words are gone), who started it, whether it's resolved, and every comment (`by` user or agent, the agent being you): a document's (`doc`; `open` for unresolved ones only), or with no `doc` every document's open ones, the latest first.",
    readOnly: true,
    input: Schema.Struct({
      doc: Schema.optionalKey(Schema.String),
      open: Schema.optionalKey(Schema.Boolean),
    }),
  },
  (input) =>
    Effect.gen(function* listing() {
      if (input.doc !== undefined) {
        const s = yield* stored(input.doc)
        return { doc: s.doc, title: s.title, threads: yield* commentsOf(s, input.open === true) }
      }
      const docs = yield* read((db) =>
        db
          .query<{ doc: string }, []>(
            "SELECT doc FROM comment_threads WHERE resolved = 0 GROUP BY doc ORDER BY max(updated) DESC",
          )
          .all(),
      )
      const out = []
      for (const { doc } of docs) {
        const s = load(doc)
        if (s !== null) {
          out.push({ doc, title: s.title, threads: yield* commentsOf(s, true) })
        }
      }
      return { docs: out }
    }),
)

/** A comment its caller may change: their own. */
const ownComment = (wanted: string) =>
  Effect.gen(function* finding() {
    const c = yield* commentRow(wanted)
    if (c === null) {
      return yield* Effect.fail(new Error(`No comment ${wanted}`))
    }
    const by = yield* byCaller
    if (c.by !== by) {
      return yield* Effect.fail(
        new Error(by === "agent" ? "That's the user's comment" : "That's Switch's comment"),
      )
    }
    return { c, by, s: yield* stored(c.doc) }
  })

const editComment = tool(
  "edit_comment",
  {
    description: "Changes the words of one of your own comments.",
    closed: true,
    input: Schema.Struct({ comment: Schema.String, text: Schema.String }),
  },
  (input) =>
    Effect.gen(function* editing() {
      const { c, by, s } = yield* ownComment(input.comment)
      const text = input.text.trim()
      if (text === "") {
        return yield* Effect.fail(new Error("Say something, or delete it"))
      }
      if (text !== c.text) {
        const about = yield* aboutDoc(s)
        yield* happen(Commented.make({ ...about, thread: c.thread, comment: c.id, by, text }))
      }
      return { comment: c.id, text }
    }),
)

const deleteComment = tool(
  "delete_comment",
  {
    description:
      "Deletes one of your own comments; the first of a thread deletes the thread, its replies with it.",
    closed: true,
    input: Schema.Struct({ comment: Schema.String }),
  },
  (input) =>
    Effect.gen(function* deleting() {
      const { c, by, s } = yield* ownComment(input.comment)
      const space = yield* spaceOfDoc(s.doc)
      yield* happen(
        Uncommented.make({
          doc: s.doc,
          thread: c.thread,
          comment: c.id,
          by,
          ...(space !== null && { space }),
        }),
      )
      return { deleted: c.id }
    }),
)

const resolve = tool(
  "resolve",
  {
    description:
      "Resolves a comment thread (its words unmarked and its comments folded away), or opens it again (`resolved` false).",
    closed: true,
    input: Schema.Struct({ thread: Schema.String, resolved: Schema.optionalKey(Schema.Boolean) }),
  },
  (input) =>
    Effect.gen(function* resolving() {
      const t = yield* threadRow(input.thread)
      if (t === null) {
        return yield* Effect.fail(new Error(`No comment thread ${input.thread}`))
      }
      const resolved = input.resolved ?? true
      if ((t.resolved === 1) !== resolved) {
        const about = yield* aboutDoc(yield* stored(t.doc))
        yield* happen(Resolved.make({ ...about, thread: t.id, resolved, by: yield* byCaller }))
      }
      return { thread: t.id, resolved }
    }),
)

// --- The heartbeat ---

export const beat = Effect.gen(function* beating() {
  const events = yield* AppEvents
  // periodic: the heartbeat, every BEAT ms, with how many documents it holds.
  for (;;) {
    const n = (yield* docRows).length
    yield* Effect.ignore(
      events.emit(
        Heartbeat.make({
          entity: "sense:reader",
          summary: plural(n, "document"),
          facts: { failing: null, documents: n },
        }),
      ),
      { log: "Warn" },
    )
    yield* Effect.sleep(`${BEAT} millis`)
  }
})

// --- The app ---

const REFRESH = logged.filter((e) => e !== LookedUp).map((e) => e.type)

/** What its tools run on: the kit's services, through the host. */
type Needs = AppEventsService | HostService | LogService | ModelsService | SwitchService

export const readerApp = defineApp<Needs>({
  name: "reader",
  version: "1",
  // A published page by its id or title.
  reaches: { calls: ["brain_pages"] },
  instructions:
    "A reader for documents of any common kind: open one (`open`), show it to the user (its `view`), and ask Switch about it in threads of their own, whose turns pin what they settle to the passage as notes (`annotate`). The user comments on passages (a page, a plan) in its margin: `reader.commented` events and `comments` show them, so you can act on them, reply and resolve; you comment there too, for open, non-urgent questions only (urgent or blocking ones are asks). To show what changed in a document (a draft, a page, a file), show a `diff`, never a diff pasted in chat.",
  tools: [
    open,
    documents,
    document,
    content,
    define,
    highlight,
    unhighlight,
    highlights,
    ask,
    threads,
    thread,
    annotate,
    notes,
    editNote,
    deleteNote,
    comment,
    comments,
    editComment,
    deleteComment,
    resolve,
    diff,
    changesTool,
  ],
  events: [...logged, Heartbeat],
  widgets: [
    {
      name: "document",
      title: "Document",
      surfaces: ["chat", "space"],
      resource: "ui://reader/document",
      tool: "document",
      refresh: REFRESH,
      jot: `
link open:reader/document args:doc
  row gap:2 minh:8
    text @title weight:medium grow truncate
    caption @detail size:sm
`,
      a2ui: () => [
        { version: "1.0", createSurface: { surfaceId: "document", catalogId: SWITCH_CATALOG } },
        {
          version: "1.0",
          updateComponents: {
            surfaceId: "document",
            components: [
              {
                id: "root",
                component: "Document",
                doc: { "@path": "/doc" },
                title: { "@path": "/title" },
                detail: { "@path": "/detail" },
                format: { "@path": "/format" },
                version: { "@path": "/version" },
                highlights: { "@path": "/highlights" },
                threads: { "@path": "/threads" },
                notes: { "@path": "/notes" },
                seen: { "@path": "/seen" },
                comments: { "@path": "/comments" },
                space: { "@path": "/space" },
                open: { "@path": "/open" },
                widget: "document",
                tools,
              },
            ],
          },
        },
      ],
    },
    {
      name: "diff",
      title: "Changes",
      surfaces: ["chat", "space"],
      resource: "ui://reader/diff",
      tool: "changes",
      jot: `
diff @rows "{@title}" before:@before after:@after added:@added removed:@removed prose:@prose
`,
      a2ui: () => [
        { version: "1.0", createSurface: { surfaceId: "diff", catalogId: SWITCH_CATALOG } },
        {
          version: "1.0",
          updateComponents: {
            surfaceId: "diff",
            components: [
              {
                id: "root",
                component: "Diff",
                diff: { "@path": "/diff" },
                title: { "@path": "/title" },
                before: { "@path": "/before" },
                after: { "@path": "/after" },
                added: { "@path": "/added" },
                removed: { "@path": "/removed" },
                prose: { "@path": "/prose" },
                rows: { "@path": "/rows" },
                widget: "diff",
              },
            ],
          },
        },
      ],
    },
    {
      name: "documents",
      title: "Reading",
      surfaces: ["space"],
      resource: "ui://reader/documents",
      tool: "documents",
      jot: `
col @docs
  link open:reader/document args:doc
    row gap:2 minh:8
      text ^title weight:medium grow truncate
      caption ^comments size:sm fmt:plural:comment when:^comments
      caption ^threads size:sm fmt:plural:thread when:^threads
      caption ^detail size:sm
`,
      refresh: [Opened.type, Asked.type, Commented.type, Uncommented.type, Resolved.type],
      a2ui: () => [
        { version: "1.0", createSurface: { surfaceId: "documents", catalogId: SWITCH_CATALOG } },
        {
          version: "1.0",
          updateComponents: {
            surfaceId: "documents",
            components: [
              { id: "root", component: "List", children: { componentId: "doc", path: "/docs" } },
              {
                id: "doc",
                component: "Document",
                doc: { "@path": "doc" },
                title: { "@path": "title" },
                detail: { "@path": "detail" },
                threadCount: { "@path": "threads" },
                commentCount: { "@path": "comments" },
                widget: "document",
                tools,
              },
            ],
          },
        },
      ],
    },
  ],
})
