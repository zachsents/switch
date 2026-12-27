// A made-up log as big as a busy one's (counts and sizes from one on Dec 26), for slow-link-bench.ts:
// 73 spaces, nine chats of fifty-odd lines, 56 items, 5,451 pieces of work with six still going, and
// what eleven minutes of that work adds. Every word of it is from the list below.
//   bun scripts/slow-link-brain.ts <a new brain.db>   then `switch prepare` on it
import { Database } from "bun:sqlite"

const WORDS =
  `able about above across after again air all along also always animal answer apple area arm
around ask autumn away back bag ball bank basket beach bean bear bed before begin bell below bench best
better between big bird blue board boat body book both bottle bottom bowl box branch bread break bridge
bright bring brown brush build burn bus butter button buy cake call camp can candle card care carry cart
case castle catch cat chair chalk change cheese cherry child circle city class clean clear climb clock
close cloth cloud coast coat coffee cold collect color come cook cool copper corn corner cotton count
country cover cow cream cross cup curtain cut dance dark day deep desk dinner dish distance dog door down
draw dream dress drink drive drop dry duck dust each early earth east easy edge egg eight empty end engine
enough evening every eye face fair fall family far farm fast feather feel fence few field fill find fire
first fish five flag flat floor flour flower fly fold follow food foot forest fork forward four fox free
fresh friend front fruit full garden gate gentle gift give glass go goat gold good grain grass gray great
green ground group grow guide half hall hand happy hat have head hear heavy help hill hold home honey hope
horse hot hour house ice idea inch ink inside iron island jacket jar join journey juice jump just keep
kettle key kind king kitchen kite knee knife knot know ladder lake lamp land large last late laugh lay
leaf learn leave left leg lemon lesson letter level library lift light like line lion list listen little
live long look lost loud low lunch machine mail make many map market meadow meal measure meat meet melon
metal middle milk mill minute mirror moon morning mountain mouse move much music nail name narrow near
neck needle neighbor nest new next night nine noise north nose note number nut oak ocean office oil old
onion only open orange orchard order other oven over page paint pair paper park part party pass past path
pear pencil pepper piano picture piece pillow pink place plain plan plant plate play please plenty pocket
point pond post pot potato pound pour press pretty pull pump push put quick quiet rabbit rain reach read
ready red rest rice ride right ring rise river road rock roll roof room root rope rose rough round row
rubber run salad salt same sand save school sea season seat second seed sell send set seven shade shape
share sharp sheep sheet shelf ship shirt shoe shop shore short shoulder show side sign silver simple sing
sister sit six size skirt sky sleep slow small smile smooth snow soap sock soft some song soon sound soup
south space spell spoon spring square stairs stand star start station stay steam step stick still stone
stop store storm story stove street string strong sugar summer sun supper sweet swim table tail take talk
tall tea teach tell ten tent test thank thick thin thing think three through ticket time tin tiny today
together tomato tomorrow top touch tower town toy track train travel tray tree trip true try turn twelve
twenty two umbrella uncle under up use valley very village visit voice wait walk wall want warm wash watch
water wave way weather week well west wet wheat wheel where white wide wild wind window winter wish with
wood wool word work world write yard year yellow yes young`.split(/\s+/u)

export interface Logged {
  readonly type: string
  readonly source: string
  readonly payload: unknown
}

let luck = 7
/** 0 to 1, the same run of them each time. */
const random = () => {
  luck = (luck * 48_271) % 2_147_483_647
  return luck / 2_147_483_647
}
const upTo = (n: number) => Math.floor(random() * n)
const pick = <T>(from: readonly T[], or: T) => from[upTo(from.length)] ?? or
/** A length about `middle`, now and then many times it, `most` at the longest. */
const length = (middle: number, most: number) => {
  const bell = random() + random() + random() + random() - 2
  return Math.round(Math.min(most, middle * Math.exp(bell * 2.2)))
}
const hex = (n: number) => Array.from({ length: n }, () => upTo(16).toString(16)).join("")

/** A word, one in four of them a name no list has: it packs about as well as a real log's do. */
const word = () =>
  random() < 0.75
    ? pick(WORDS, "and")
    : Array.from(
        { length: 2 + upTo(3) },
        () => "bdfgklmnprstvz".charAt(upTo(14)) + "aeiou".charAt(upTo(5)),
      ).join("")

const sentence = () => {
  const words = Array.from({ length: 5 + upTo(12) }, word)
  const said = `${words.join(" ")}${random() < 0.3 ? ` ${hex(3 + upTo(12))}` : ""}`
  return `${said.charAt(0).toUpperCase()}${said.slice(1)}.`
}
const cut = (n: number, more: () => string, between: string) => {
  const out: string[] = []
  for (let have = 0; have < n; have += (out.at(-1)?.length ?? 0) + 1) {
    out.push(more())
  }
  return out.join(between).slice(0, n)
}
const words = (n: number) => cut(n, sentence, " ")
/** What a tool gives back: paths, numbers and hashes among the words. */
const output = (n: number) =>
  cut(
    n,
    () =>
      `${pick(WORDS, "a")}/${pick(WORDS, "b")}/${pick(WORDS, "c")}.${pick(["ts", "swift", "md"], "ts")}:${upTo(900)}:${hex(8)} ${sentence()}`,
    "\n",
  )
const title = () =>
  Array.from({ length: 3 + upTo(3) }, () => pick(WORDS, "and"))
    .join(" ")
    .replace(/^./u, (c) => c.toUpperCase())

const SPACES = 73
const LINES = 54
const DONE = 5445
const RUNNING = 6

/** The ones with a chat, beside Home. */
const names = ["Garden", "Kitchen", "Library", "Workshop", "Travel", "Music", "Market", "Harbor"]
export const spaces = Array.from({ length: SPACES - 1 }, (_, i) => ({
  id: `space-${i + 1}`,
  name: names[i] ?? title(),
}))
export const tasks = Array.from({ length: RUNNING }, (_, i) => ({
  id: `task-running-${i + 1}`,
  // The one SlowLinkTests.swift opens, from Home.
  title: i === 0 ? "Count the lemons" : title(),
  space: i === 0 ? "home" : (spaces[i % names.length]?.id ?? "home"),
}))

const by = (source: string, type: string, payload: unknown): Logged => ({ source, type, payload })
const opened = (thread: string, parent: string | null, called: string) =>
  by("agent", "thread.opened", {
    thread,
    parent,
    title: called,
    cwd: "/",
    model: "",
    permissions: { tools: [], mode: "plan", delegate: false },
  })
const started = (thread: string, turn: string) =>
  by("agent", "turn.started", {
    thread,
    turn,
    host: "bench",
    session: "bench",
    text: words(length(130, 3000)),
    delta: words(length(130, 3000)),
  })
const ended = (thread: string, turn: string) =>
  by("agent", "turn.ended", {
    thread,
    turn,
    status: "done",
    result: words(length(40, 400)),
    resetAt: null,
    costUsd: 0,
    context: 0,
    ms: 60_000,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  })
let calls = 0
/** A tool called, and what came back. */
const step = (thread: string, turn: string) => {
  calls += 1
  const id = `call-${calls}`
  const input = { command: output(length(520, 9000)), description: title() }
  return [
    by("agent", "turn.tool", { thread, turn, id, name: "Bash", input }),
    by("agent", "turn.result", {
      thread,
      turn,
      id,
      output: output(length(2500, 18_000)),
      error: false,
    }),
  ]
}
const line = (space: string) =>
  random() < 0.35
    ? by("iphone", "message.posted", { space, text: words(length(90, 900)) })
    : by("agent", "message.posted", { space, text: words(length(400, 6000)) })
const item = (id: string) => {
  // The one SlowLinkTests.swift opens.
  const [asked, ...options] =
    id === "item-1" ? ["Pick a color", "Blue", "Green"] : [title(), title(), title()]
  const { id: space } = pick(spaces.slice(0, names.length), { id: "home", name: "" })
  const body = words(length(1100, 3000))
  return by("agent", "item.opened", {
    id,
    space,
    title: asked,
    body,
    decision: "",
    kind: "question",
    options,
  })
}

/** Everything until now, oldest first. */
export const past = (): Logged[] => {
  const rooms = ["home", ...spaces.slice(0, names.length).map((s) => s.id)]
  const items = Array.from({ length: 56 }, (_, i) => `item-${i + 1}`)
  return [
    ...spaces.map(({ id, name }, i) =>
      by("agent", "space.created", {
        id,
        name,
        parent: i < names.length ? "home" : `space-${1 + (i % names.length)}`,
        ephemeral: false,
        about: i < names.length ? words(120) : "",
      }),
    ),
    ...spaces.slice(names.length).map(({ id }) => by("agent", "space.archived", { id })),
    ...rooms.map((id) => opened(`space:${id}`, null, "Chat")),
    ...Array.from({ length: DONE }, (_, i) => {
      const thread = `task-${hex(12)}`
      return [
        opened(thread, `space:${rooms[i % rooms.length] ?? "home"}`, title()),
        started(thread, `turn-${i}`),
        ended(thread, `turn-${i}`),
      ]
    }).flat(),
    ...Array.from({ length: LINES }, () => rooms.map(line)).flat(),
    ...items.map(item),
    ...items.slice(26).map((id) => by("agent", "item.closed", { id, status: "done", why: "" })),
    ...tasks.flatMap((t) => [
      opened(t.id, `space:${t.space}`, t.title),
      started(t.id, `${t.id}-turn`),
      ...Array.from({ length: 40 }, () => step(t.id, `${t.id}-turn`)).flat(),
    ]),
  ]
}

/** Eleven minutes of the six at work, and three lines said: 1,470 events, four megabytes of them steps. */
export const missed = (): Logged[] => [
  ...Array.from({ length: 700 }, (_, i) => {
    const { id } = tasks[i % RUNNING] ?? { id: "" }
    return step(id, `${id}-turn`)
  }).flat(),
  ...Array.from({ length: 67 }, (_, i) => {
    const { id } = tasks[i % RUNNING] ?? { id: "" }
    return by("agent", "turn.text", {
      thread: id,
      turn: `${id}-turn`,
      text: words(length(400, 4000)),
    })
  }),
  line("home"),
  line("home"),
  line(spaces[0]?.id ?? "home"),
]

if (import.meta.main) {
  const [file] = process.argv.slice(2)
  if (file === undefined) {
    throw new Error("usage: bun scripts/slow-link-brain.ts <a new brain.db>")
  }
  const db = new Database(file, { create: true })
  db.run(`CREATE TABLE events (
    seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, time INTEGER NOT NULL,
    type TEXT NOT NULL, v INTEGER NOT NULL, source TEXT NOT NULL, payload TEXT NOT NULL)`)
  const add = db.prepare("INSERT INTO events VALUES (?, ?, ?, ?, 1, ?, ?)")
  const log = past()
  const began = Date.now() - log.length * 1000
  db.transaction(() => {
    for (const [i, e] of log.entries()) {
      add.run(
        i + 1,
        `bench-${i + 1}`,
        began + i * 1000,
        e.type,
        e.source,
        JSON.stringify(e.payload),
      )
    }
  })()
  db.close()
  console.log(`${log.length} events in ${file}`)
}
