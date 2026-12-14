// The pre-read (CONCEPTS: Attention). Only the effort comes before the turn: one decision-model
// call (~200 ms). The rest (misheard names, a title, a brain dump's split) runs beside the turn
// and reaches it as a note. Neither holds a message up: on any failure it goes as it is, untitled.
import {
  allSpaces,
  EFFORTS,
  HOME,
  reportError,
  saidBy,
  SpaceId,
  spaceMessages,
  userName,
} from "@switch/brain"
import type { Effort } from "@switch/brain"
import type { Database } from "bun:sqlite"
import { Models } from "@switch/models"
import { Effect, Schema } from "effect"

const SYSTEM = `You pre-read the user's messages for Switch, their agent, before it sees them. Many are dictated. Reply with one JSON object and nothing else:
{"text": string, "title": string, "parts": [{"space": string, "text": string}]}
- text: "" unless a name was misheard (a person, project, space or tool); then the message word for word with only those names fixed. Words it says were dictated are the likeliest misheard.
- title: 2 to 5 words.
- parts: only for a brain dump covering several spaces: each piece, in its words, under the id of the space it's about. Otherwise [].`

const reply = Schema.Struct({
  text: Schema.String,
  // A title that isn't 2 to 5 words fails the pre-read: no title rather than a cut-down one.
  title: Schema.String.check(Schema.isPattern(/^\s*\S+(?:\s+\S+){1,4}\s*$/u)),
  parts: Schema.Array(Schema.Struct({ space: SpaceId, text: Schema.String })),
})
const decodeReply = Schema.decodeUnknownEffect(Schema.fromJsonString(reply))

export interface Read {
  readonly text: string
  readonly title: string
  readonly parts: readonly { readonly space: SpaceId; readonly text: string }[]
  readonly ms: number
  readonly cost: number
}

const flat = (text: string, n: number) => {
  const one = text.replaceAll(/\s+/gu, " ").trim()
  return one.length > n ? `${one.slice(0, n)}…` : one
}

/**
 * A space's last messages, oldest first: what a follow-up there refers to. Only those before
 * `before` (a message's seq) when given, and none of the user's last ones that are in `answering`
 * (the words a turn is answering), so the message itself isn't among them.
 */
export const lastMessages = (
  db: Database,
  space: SpaceId,
  o: { readonly limit: number; readonly before?: number; readonly answering?: string },
) => {
  const { before, answering } = o
  const all = spaceMessages(db, space, o.limit + 4, before)
  if (answering !== undefined) {
    const asked = flat(answering, Number.POSITIVE_INFINITY)
    while (all.length > 0) {
      const last = all.at(-1)
      if (last === undefined || last.source === "agent") {
        break
      }
      const words = flat(last.text, Number.POSITIVE_INFINITY)
      if (words !== "" && !asked.includes(words)) {
        break
      }
      all.pop()
    }
  }
  return all.slice(-o.limit)
}

/** lastMessages as `- who: words`, each cut to `chars`. */
export const lastLines = (
  db: Database,
  space: SpaceId,
  o: {
    readonly limit: number
    readonly chars: number
    readonly before?: number
    readonly answering?: string
  },
) => {
  const user = userName(db)
  return lastMessages(db, space, o).map(
    (m) => `- ${saidBy(m, "Switch", user)}: ${flat(m.text, o.chars)}`,
  )
}

/** What the model reads besides the message: the spaces and the last lines here. */
export const situation = (db: Database, space: SpaceId) => {
  const spaces = allSpaces(db).filter((s) => !s.archived)
  const list = spaces
    .map((s) => `- ${s.id}: ${s.name}${s.about === "" ? "" : `. ${s.about.slice(0, 160)}`}`)
    .join("\n")
  const user = userName(db)
  const recent = lastLines(db, space, { limit: 4, chars: 200 }).join("\n")
  const name = spaces.find((s) => s.id === space)?.name ?? space
  return {
    known: new Set(spaces.map((s) => s.id)),
    text: [
      user === "the user" ? "" : `The user: ${user}`,
      `Spaces (id: name. about):\n${list}`,
      recent === "" ? "" : `Lately in ${name}:\n${recent}`,
      `Posted in: ${space === HOME ? "home" : space}`,
    ]
      .filter((p) => p !== "")
      .join("\n\n"),
  }
}

const strip = (s: string) =>
  s
    .trim()
    .replace(/^```(?:json)?\s*/u, "")
    .replace(/\s*```$/u, "")

/** How long a stretch of calls a fallback rate is over. */
const FALLBACK_WINDOW_MS = 10 * 60_000
/** At least this many calls in the window before its rate means anything. */
const FALLBACK_MIN = 4

/**
 * Calls of a step with a fallback (the effort pick, the pre-read) and how many fell back, over the
 * last FALLBACK_WINDOW_MS. One that falls back is handled and the turn runs as usual: counted
 * here, and trouble only when most calls in the window fall back (its model slow or down), said
 * at most once a window.
 */
export const fallbacks = () => {
  const calls: { at: number; fell: boolean }[] = []
  let reportedAt = 0
  return {
    /** Counts a call; answers the window's tally, and whether it's now trouble to report. */
    add: (fell: boolean, now = Date.now()) => {
      calls.push({ at: now, fell })
      while (calls.length > 0 && (calls[0]?.at ?? now) <= now - FALLBACK_WINDOW_MS) {
        calls.shift()
      }
      const late = calls.filter((c) => c.fell).length
      const often = calls.length >= FALLBACK_MIN && late * 2 > calls.length
      const report = fell && often && now - reportedAt >= FALLBACK_WINDOW_MS
      if (report) {
        reportedAt = now
      }
      return { picks: calls.length, late, report }
    },
  }
}
export const effortPicks = fallbacks

const pickTally = fallbacks()
const readTally = fallbacks()

export const preRead = (
  text: string,
  /** Which of its words were dictated, if any were. */
  note: string,
  at: { readonly known: Set<string>; readonly text: string },
) =>
  Effect.gen(function* reading() {
    const models = yield* Models
    const about = [at.text, note].filter((p) => p !== "").join("\n\n")
    // This bounded extraction runs alongside the real turn. It needs neither
    // that turn's reasoning budget nor a change to the regular triage profile.
    const out = yield* models.complete("triage", SYSTEM, `${about}\n\nMessage:\n${text}`, [], "low")
    const r = yield* decodeReply(strip(out.text))
    // Parts only for spaces that exist, and only when there's more than one.
    const parts = r.parts.filter((p) => at.known.has(p.space) && p.text.trim() !== "")
    return {
      text: r.text.trim() === "" ? text : r.text,
      title: r.title.trim(),
      parts: parts.length > 1 ? parts : [],
      ms: out.ms,
      cost: out.cost,
    } satisfies Read
  }).pipe(
    Effect.timeout("6 seconds"),
    // It runs beside the turn, which already has their words as they wrote them: one that fails
    // only goes without its fixes, title and parts. Counted, and reported only when it's most
    // pre-reads of late.
    Effect.tapError((e) =>
      Effect.sync(() => {
        const t = readTally.add(true)
        if (t.report) {
          reportError({
            surface: "core",
            kind: "error",
            message: `Pre-reads failing: ${String(t.late)} of ${String(t.picks)} in 10 min went without one`,
            stack: String(e),
          })
        }
      }).pipe(
        Effect.andThen(Effect.logInfo(`Pre-read fell back to the words as written: ${String(e)}`)),
      ),
    ),
    Effect.tap(() => Effect.sync(() => readTally.add(false))),
    Effect.orElseSucceed((): Read => ({
      text,
      title: "",
      parts: [],
      ms: 0,
      cost: 0,
    })),
  )

const EFFORT = {
  effort: {
    instructions: "How much effort should the agent spend on this message?",
    choices: [
      { value: "low", description: "Chat, thanks, a quick fact or lookup, a one-line answer." },
      { value: "medium", description: "Ordinary work: a small change, a short investigation." },
      { value: "high", description: "Hard multi-step work: debugging, design, a feature." },
      { value: "xhigh", description: "The hardest: deep research, architecture, a long build." },
    ],
  },
  follows: {
    instructions:
      "Does the message lean on the conversation before it, so it can't be understood alone (a short follow-up: why, which one, where's that, it, that, again)?",
    choices: [{ value: "yes" }, { value: "no" }],
    predicate: true,
  },
}
const STABLE =
  "You set the effort for Switch, the user's agent, before it answers their message. The user's rules and " +
  "preferences, when given, say where their work falls; when nothing does, their default effort. The " +
  "conversation's last lines, when given, are what the message follows: a short message that leans on them " +
  "is as hard as working out what it refers to, never a quick one-liner."

const isEffort = (v: unknown): v is Effort => EFFORTS.some((e) => e === v)

/**
 * The effort for a message, given the user's rules and default effort and the last lines of its
 * conversation, and what deciding cost. A message that leans on those lines (a short follow-up) is
 * never below their default: what it refers to has to be worked out first.
 */
export const effortOf = (
  text: string,
  user: { readonly rules: string; readonly fallback: Effort },
  /** The conversation's last lines before it (lastLines), oldest first. */
  recent: readonly string[] = [],
  /** false for a warm-up, which isn't a pick the timeout rate counts. */
  counted = true,
) =>
  Effect.gen(function* deciding() {
    const models = yield* Models
    // Only a gateway model answers within the budget: a subscription's session takes longer to
    // start, so it would only be started and cut off.
    if ((yield* models.routed("decision")).provider !== "gateway") {
      return { effort: user.fallback, cost: 0 }
    }
    const item = [
      user.rules,
      `Their default effort: ${user.fallback}`,
      recent.length > 0 ? `The conversation's last lines, oldest first:\n${recent.join("\n")}` : "",
      `Message: ${text}`,
    ]
      .filter((s) => s !== "")
      .join("\n\n")
    const d = yield* models.decide({ stable: STABLE, item }, EFFORT)
    const choice = d.answers.effort?.choice
    const picked = isEffort(choice) ? choice : user.fallback
    const follows = recent.length > 0 && d.answers.follows?.choice === "yes"
    return { effort: follows ? atLeast(picked, user.fallback) : picked, cost: d.cost }
  }).pipe(
    Effect.timeout("1500 millis"),
    // Out of budget: the default effort, and the turn goes on. Counted, and reported only when it's
    // most picks of late; a warm-up (`counted` false) isn't a pick.
    Effect.tapError((e) =>
      Effect.sync(() => {
        if (!counted) {
          return
        }
        const t = pickTally.add(true)
        if (t.report) {
          reportError({
            surface: "core",
            kind: "error",
            message: `Effort picks timing out: ${String(t.late)} of ${String(t.picks)} in 10 min fell back to the default effort`,
            stack: String(e),
          })
        }
      }).pipe(
        Effect.andThen(Effect.logInfo(`Effort pick fell back to ${user.fallback}: ${String(e)}`)),
      ),
    ),
    Effect.tap(() =>
      Effect.sync(() => {
        if (counted) {
          pickTally.add(false)
        }
      }),
    ),
    Effect.orElseSucceed(() => ({ effort: user.fallback, cost: 0 })),
  )

/** The higher of two efforts. */
export const atLeast = (e: Effort, floor: Effort): Effort =>
  EFFORTS.indexOf(e) >= EFFORTS.indexOf(floor) ? e : floor
