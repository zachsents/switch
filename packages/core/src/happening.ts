// GET /happening/<thread>: what a task is doing now, for the side of its page. The light model
// (Haiku, on the user's Claude subscription) reads its latest entries and says it in a few words,
// and picks from the files they touched the pictures and the model worth a look, its figures and
// its commits, pull requests and deploys. Made from the thread's records alone: the last answer is
// kept per thread, under the last entry it read, and made again only once newer entries are in, at
// most once a GAP, while a client asks (its page is open).
import path from "node:path"
import type { Hosts } from "@switch/agent"
import { getThread } from "@switch/agent"
import { turnBlobs } from "@switch/autonomy"
import type { Blobs } from "@switch/brain"
import { Brain, defineRead, kindOf, safeName, ThreadId, typeOf } from "@switch/brain"
import { Models, tiers } from "@switch/models"
import { Effect, Layer } from "effect"
import { HttpRouter } from "effect/http"

import { web } from "./web.ts"

/** The entries read: the latest steps, said and asked. */
const RECENT = 80
/** Steps shown to the model. */
const STEPS = 36
/** Files offered to it, newest first. */
const FILES = 24
/** Least time between two answers for one thread, ms. */
const GAP = 20_000
/** Threads kept. */
const KEPT = 200

interface Row {
  readonly seq: number
  readonly body: string
}

/** A thread's title, folder and state, its first ask, and its latest entries, oldest first. */
const threadRead = defineRead("core/happening/thread", (db, thread: string) => {
  const t = getThread(db, ThreadId.make(thread))
  if (t === null) {
    return null
  }
  const rows = db
    .query<Row, [string, number]>(
      "SELECT seq, body FROM thread_items WHERE thread = ? ORDER BY seq DESC LIMIT ?",
    )
    .all(thread, RECENT)
  const first = db
    .query<Row, [string]>(
      "SELECT seq, body FROM thread_items WHERE thread = ? AND json_extract(body, '$.kind') = 'user' ORDER BY seq LIMIT 1",
    )
    .get(thread)
  return {
    title: t.title,
    cwd: t.cwd,
    status: t.status,
    rows: rows.toReversed(),
    first: first?.body ?? "",
  }
})

type Read = NonNullable<ReturnType<typeof threadRead.run>>

export interface Figure {
  readonly label: string
  readonly value: string
}

export interface Mark {
  /** `pr`, `commit` or `deploy`. */
  readonly kind: string
  readonly label: string
  readonly state: string
  readonly url?: string
}

export interface Shown {
  readonly blob: string
  readonly name: string
  readonly type: string
  readonly size: number
  /** What it shows, in a few words. */
  readonly caption?: string
}

/** What the panel shows: as of `seq`, the last entry read. */
export interface Happening {
  readonly seq: number
  readonly now: string
  readonly lines: readonly string[]
  readonly files: readonly Shown[]
  readonly figures: readonly Figure[]
  readonly marks: readonly Mark[]
  /** How long it took to make, and the model's own time and cost, for measuring. */
  readonly ms: number
  readonly modelMs: number
  readonly cost: number
  readonly at: number
}

const parse: (text: string) => unknown = JSON.parse

const rec = (v: unknown): Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? { ...v } : {}

const str = (v: unknown) => (typeof v === "string" ? v : "")

const bodyOf = (text: string) => {
  try {
    return rec(parse(text))
  } catch {
    return {}
  }
}

const cut = (s: string, n: number) => {
  const one = s.replaceAll(/\s+/gu, " ").trim()
  return one.length > n ? `${one.slice(0, n - 1)}…` : one
}

// ---- The files its steps touched

const FILE =
  /(?<![\w/.~@+$}-])(?<at>(?:~|\.{1,2})?\/?(?:[\w@+.-]+\/)*[\w@+-][\w@+.-]*\.(?:png|jpe?g|webp|gif|stl|3mf|obj|glb|gltf))(?![\w.])/giu
const SEEN = /\[Image: source: (?<at>[^\]\n]+)\]/gu
const CD = /(?:^|[;&|(]\s*)cd\s+(?<dir>"[^"]+"|'[^']+'|[^\s;&|)]+)/u

/** How a step had a file it names, by its tool. */
const HOW: Readonly<Record<string, string>> = { Read: "read", Write: "wrote", Edit: "wrote" }

interface Candidate {
  readonly at: string
  /** How the step had it: read, saw, wrote, named. */
  readonly how: string
  readonly step: number
}

/** A value's strings, a few levels in. */
const strings = (v: unknown, out: string[], depth = 0) => {
  if (typeof v === "string") {
    out.push(v)
  } else if (depth < 4 && Array.isArray(v)) {
    for (const x of v) {
      strings(x, out, depth + 1)
    }
  } else if (depth < 4 && typeof v === "object" && v !== null) {
    for (const x of Object.values(v)) {
      strings(x, out, depth + 1)
    }
  }
}

const unquote = (s: string) => s.replace(/^["']/u, "").replace(/["']$/u, "")

/** A path as the machine the task ran on has it: absolute, or from `base`. */
const HOME = /^\/(?:Users|home)\/[^/]+(?=\/|$)/u

/**
 * A path as the machine the task ran on has it, from `base`; under the home its folder is in, as
 * `~`, so one file named both ways is one (its host reads `~` as its own home).
 */
const absolute = (at: string, base: string) => {
  const whole = at.startsWith("/") || at.startsWith("~/") ? at : path.posix.join(base, at)
  const home = HOME.exec(base)?.[0]
  return home !== undefined && whole.startsWith(`${home}/`) ? `~${whole.slice(home.length)}` : whole
}

/** Its files' paths; a sliced plate (`.gcode.3mf`) is a printer's, not a model to turn. */
const pathsIn = (text: string) =>
  [...text.slice(0, 6000).matchAll(FILE)]
    .map((m) => m.groups?.at ?? "")
    .filter((p) => !p.toLowerCase().endsWith(".gcode.3mf"))

// ---- What the model reads

interface Step {
  readonly n: number
  readonly line: string
}

const brief = (name: string, input: Readonly<Record<string, unknown>>) => {
  if (name === "Bash") {
    const what = str(input.description)
    return `$ ${cut(str(input.command), 200)}${what === "" ? "" : ` (${cut(what, 80)})`}`
  }
  if (["Read", "Write", "Edit", "NotebookEdit"].includes(name)) {
    return `${name} ${str(input.file_path)}`
  }
  if (name === "mcp__apps__call_tool") {
    return `${str(input.name)} ${cut(JSON.stringify(input.arguments ?? {}), 200)}`
  }
  return `${name.replace(/^mcp__\w+__/u, "")} ${cut(JSON.stringify(input), 200)}`
}

/** The steps, words and files of `got`'s entries. */
const readOf = (got: Read) => {
  const lines: Step[] = []
  const files = new Map<string, Candidate>()
  const names = new Map<string, string>()
  let n = 0
  for (const row of got.rows) {
    const b = bodyOf(row.body)
    const kind = str(b.kind)
    if (kind === "tool") {
      n += 1
      const name = str(b.name)
      const input = rec(b.input)
      names.set(str(b.id), name)
      lines.push({ n, line: `#${n} ${brief(name, input)}` })
      const base = (() => {
        const dir = CD.exec(str(input.command))?.groups?.dir
        return dir === undefined ? got.cwd : absolute(unquote(dir), got.cwd)
      })()
      const found: string[] = []
      strings(input, found)
      for (const s of found) {
        for (const p of pathsIn(s)) {
          const how = HOW[name] ?? "named"
          const at = absolute(p, base)
          files.delete(at)
          files.set(at, { at, how, step: n })
        }
      }
    } else if (kind === "result") {
      const out = str(b.output)
      const failed = b.error === true
      lines.push({ n, line: `  ${failed ? "failed" : "→"} ${cut(out, 220)}` })
      for (const m of out.matchAll(SEEN)) {
        const at = absolute((m.groups?.at ?? "").trim(), got.cwd)
        files.delete(at)
        files.set(at, { at, how: "saw", step: n })
      }
      if (names.get(str(b.id)) === "Bash") {
        for (const p of pathsIn(out)) {
          const at = absolute(p, got.cwd)
          if (!files.has(at)) {
            files.set(at, { at, how: "listed", step: n })
          }
        }
      }
    } else if (kind === "text" && str(b.text).trim() !== "") {
      lines.push({ n, line: `Said: ${cut(str(b.text), 400)}` })
    } else if ((kind === "user" || kind === "steer") && str(b.text).trim() !== "") {
      lines.push({ n, line: `User: ${cut(str(b.text), 300)}` })
    }
  }
  const from = Math.max(0, n - STEPS)
  return {
    steps: n,
    lines: lines.filter(
      (l) => l.n > from || l.line.startsWith("Said") || l.line.startsWith("User"),
    ),
    files: [...files.values()].toReversed().slice(0, FILES),
  }
}

const SYSTEM = `You keep a side panel beside an agent's work log: a glance at what it's doing now.

Reply with only a JSON object:
{"now": "...", "lines": ["..."], "pictures": [{"n": 1, "caption": "..."}], "model": 3, "figures": [{"label": "...", "value": "..."}], "marks": [{"kind": "pr", "label": "...", "state": "...", "url": "..."}]}

- now: what it's doing at this moment, at most 7 words, starting with a verb ("Checking slice 20 against the render", "Waiting on your OK to print"). Concrete: name the thing.
- lines: 0 to 2, at most 9 words each, each a fact now and figures don't already give: the result it reached, what's wrong, a tolerance or a caveat, what comes after. Never what now says in other words (now "Waiting on your OK to print" makes "Approval card in your queue" a repeat), never a number that's in figures. Only what the log's latest steps still hold true: not a doubt it has since settled. Empty beats a line that repeats.
- pictures: up to 3 of the files below worth a look now (renders it checked, outputs it made, screenshots it read), the latest that show the work first, each its number and a caption of 2 to 6 words saying what to look at in it ("v1 vs v2 recess, 2.85 mm shift", "slice 20 gap at the hinge"), or "" when its name says it; never a file name, never "render" or "screenshot" alone, never what now says. None when none matter. Pictures only (png, jpg, webp, gif).
- model: the number of one 3D file worth turning (stl, 3mf, obj, glb, gltf), or null.
- figures: up to 3 numbers the work turned on (a measurement, a count, a score, tests passed), each with a label of 1 or 2 words, each a different fact. Only real ones from the log; none otherwise.
- marks: commits, pull requests and deploys in the log, latest first, up to 3: kind "commit", "pr" or "deploy"; label short ("#559", "c2cd526"); state one word ("open", "merged", "live", "failed", "pushed"); url only if the log has it.

Plain words. No "the agent", no "this task", no restating the title, no filler, no full stops at the end.`

const promptOf = (got: Read, read: ReturnType<typeof readOf>) => {
  const asked = str(bodyOf(got.first).text)
  const files =
    read.files.length === 0
      ? "None"
      : read.files.map((f, i) => `${i + 1}. ${f.how} ${f.at} (step ${f.step})`).join("\n")
  return [
    `Title: ${got.title}`,
    `State: ${got.status}`,
    asked === "" ? "" : `Asked: ${cut(asked, 800)}`,
    `Log (${read.steps} steps, latest last):\n${read.lines.map((l) => l.line).join("\n")}`,
    `Files:\n${files}`,
  ]
    .filter((p) => p !== "")
    .join("\n\n")
}

// ---- Its answer, held to the panel's few words

const SLOP = /^(?:the agent|this task|in this task|the task|it is|i am|i'm)\b/iu

const words = (v: unknown, n: number) => {
  const s = str(v)
    .trim()
    .replace(/[.。]$/u, "")
  return s === "" || SLOP.test(s) ? "" : cut(s, n)
}

const numbers = (v: unknown) =>
  (Array.isArray(v) ? v : [v]).flatMap((x) =>
    typeof x === "number" && Number.isInteger(x) ? [x] : [],
  )

const KINDS = new Set(["pr", "commit", "deploy"])

const list = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : [])

const answerOf = (text: string, prompt: string) => {
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  let got: Readonly<Record<string, unknown>> = {}
  try {
    got = start === -1 ? {} : rec(parse(text.slice(start, end + 1)))
  } catch {
    got = {}
  }
  return {
    now: words(got.now, 60),
    lines: list(got.lines)
      .map((l) => words(l, 80))
      .filter((l) => l !== "")
      .slice(0, 2),
    pictures: list(got.pictures)
      .flatMap((p) => {
        const r = rec(p)
        const n = typeof p === "number" ? p : r.n
        return typeof n === "number" && Number.isInteger(n)
          ? [{ n, caption: words(r.caption, 40) }]
          : []
      })
      .slice(0, 3),
    model: numbers(got.model).slice(0, 1),
    figures: list(got.figures)
      .map(rec)
      .map((f) => ({ label: words(f.label, 18), value: cut(str(f.value), 14) }))
      .filter((f) => f.label !== "" && f.value !== "")
      .slice(0, 3),
    marks: list(got.marks)
      .map(rec)
      .filter((m) => KINDS.has(str(m.kind)) && str(m.label).trim() !== "")
      .map((m): Mark => {
        const url = str(m.url)
        return {
          kind: str(m.kind),
          label: cut(str(m.label), 24),
          state: cut(str(m.state), 12),
          // Only a link the log has: never one made up.
          ...(url.startsWith("https://") && prompt.includes(url) && { url }),
        }
      })
      .slice(0, 3),
  }
}

/** Words as compared: lower case, only letters, digits and points. */
const key = (t: string) =>
  t
    .toLowerCase()
    .replaceAll(/[^a-z0-9.]+/gu, " ")
    .trim()

/** Its lines, less one that says again what its headline or a figure says. */
const unrepeated = <
  A extends { now: string; lines: readonly string[]; figures: readonly Figure[] },
>(
  a: A,
): A => {
  const now = key(a.now)
  return {
    ...a,
    lines: a.lines.filter((l) => {
      const k = key(l)
      return (
        k !== now &&
        !now.includes(k) &&
        !a.figures.some((f) => key(f.value).length >= 3 && k.includes(key(f.value)))
      )
    }),
  }
}

// ---- Made, and kept

const make = (thread: string, got: Read, head: number) =>
  Effect.gen(function* making() {
    const started = performance.now()
    const read = readOf(got)
    if (read.steps === 0) {
      return {
        seq: head,
        now: "",
        lines: [],
        files: [],
        figures: [],
        marks: [],
        ms: 0,
        modelMs: 0,
        cost: 0,
        at: Date.now(),
      } satisfies Happening
    }
    const models = yield* Models
    const prompt = promptOf(got, read)
    const done = yield* models.completeOn(
      { provider: "claude-code", id: tiers.claude.light.id },
      SYSTEM,
      prompt,
    )
    const a = unrepeated(answerOf(done.text, prompt))
    const blobs = yield* turnBlobs(thread)
    const picked = [
      ...a.pictures
        .map((p) => ({ f: read.files[p.n - 1], caption: p.caption }))
        .filter((p) => p.f !== undefined && kindOf(typeOf(p.f.at), p.f.at) === "image"),
      ...a.model
        .map((i) => ({ f: read.files[i - 1], caption: "" }))
        .filter((p) => p.f !== undefined && kindOf(typeOf(p.f.at), p.f.at) === "model"),
    ]
    // Each from the machine the task ran on; one that's gone is left out.
    const files = yield* Effect.forEach(
      picked.flatMap(({ f, caption }) => (f === undefined ? [] : [{ f, caption }])),
      ({ f, caption }) =>
        blobs.putFile(f.at).pipe(
          Effect.timeout("20 seconds"),
          Effect.map((s): Shown[] => {
            const name = safeName(f.at)
            return [
              {
                blob: s.hash,
                name,
                type: typeOf(name),
                size: s.size,
                ...(caption !== "" && { caption }),
              },
            ]
          }),
          Effect.orElseSucceed((): Shown[] => []),
        ),
      { concurrency: 4 },
    )
    const happening: Happening = {
      seq: head,
      now: a.now,
      lines: a.lines,
      files: files.flat(),
      figures: a.figures,
      marks: a.marks,
      ms: Math.round(performance.now() - started),
      modelMs: Math.round(done.ms),
      cost: done.cost,
      at: Date.now(),
    }
    yield* Effect.logInfo(
      `happening ${thread}: ${happening.ms} ms (model ${happening.modelMs} ms), $${done.cost.toFixed(4)}, ${prompt.length} chars in, ${done.text.length} out`,
    )
    return happening
  })

interface Kept {
  said?: Happening
  making?: Promise<Happening> | undefined
}

export const happeningRoute = Layer.unwrap(
  Effect.gen(function* routing() {
    const brain = yield* Brain
    const context = yield* Effect.context<Blobs | Brain | Hosts | Models>()
    const kept = new Map<string, Kept>()
    const keep = (thread: string) => {
      const had = kept.get(thread)
      if (had !== undefined) {
        kept.delete(thread)
        kept.set(thread, had)
        return had
      }
      const k: Kept = {}
      kept.set(thread, k)
      for (const old of kept.keys()) {
        if (kept.size <= KEPT) {
          break
        }
        kept.delete(old)
      }
      return k
    }
    const answer = async (thread: string): Promise<Response> => {
      const got = await Effect.runPromise(brain.read(threadRead, thread))
      if (got === null) {
        return Response.json({ error: "No such task" }, { status: 404 })
      }
      const head = got.rows.at(-1)?.seq ?? 0
      const k = keep(thread)
      const fresh = (s: Happening) => s.seq >= head || Date.now() - s.at < GAP
      if (k.making === undefined && (k.said === undefined || !fresh(k.said))) {
        const making = Effect.runPromise(
          make(thread, got, head).pipe(
            Effect.tap((s) =>
              Effect.sync(() => {
                k.said = s
              }),
            ),
            Effect.tapError((e) => Effect.logWarning(`happening ${thread}: ${String(e)}`)),
            Effect.provide(context),
          ),
        )
        k.making = making
        void making
          .finally(() => {
            if (k.making === making) {
              k.making = undefined
            }
          })
          .catch(() => k.said)
      }
      const said = k.making === undefined ? k.said : await k.making.catch(() => k.said)
      return said === undefined
        ? Response.json({ error: "Nothing yet" }, { status: 503 })
        : Response.json({ ...said, head })
    }
    return HttpRouter.add(
      "GET",
      "/happening/:thread",
      web(async (request) => {
        const raw = new URL(request.url).pathname.split("/")[2] ?? ""
        return await answer(decodeURIComponent(raw))
      }),
    )
  }),
)
