import { afterAll, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Log } from "switch-ext-kit"
import type { LogService } from "switch-ext-kit"
import { Effect, Schema } from "effect"

import type { Stated } from "./store.ts"

// The folder is read as the modules load, which another test may have made them do already.
process.env.SWITCH_CONTACTS_DIR ??= mkdtempSync(path.join(tmpdir(), "contacts-"))
const dir = process.env.SWITCH_CONTACTS_DIR
const { everyone, PersonCreated, PersonUpdated } = await import("./model.ts")
const { linkCard, setFields } = await import("./edit.ts")
const { APPLE, linksOf, push } = await import("./push.ts")
const { markImported } = await import("./state.ts")
const { commit, DIR, logLayer, makeAll } = await import("./store.ts")
if (DIR !== dir) {
  throw new Error("Run with bun run test, which gives it a folder of its own")
}
// Backed up just now, so no push here makes one.
const saved = path.join(DIR, "contacts-backup", "now")
mkdirSync(saved, { recursive: true })
writeFileSync(path.join(saved, "apple.vcf"), "")

interface Card {
  readonly id: string
  readonly first: string
  readonly last?: string
  readonly org?: string
  readonly phones: readonly string[]
}

/** Contacts.app: the cards it holds, and the edits it was sent. */
const contacts: { cards: Card[]; edits: ReturnType<typeof decodeEdits>[number][] } = {
  cards: [],
  edits: [],
}

/** An edit as sent, as far as these tests look at it. */
const decodeEdits = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        id: Schema.optionalKey(Schema.String),
        set: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
        add: Schema.optionalKey(
          Schema.Record(
            Schema.String,
            Schema.Array(Schema.Struct({ value: Schema.String, label: Schema.String })),
          ),
        ),
      }),
    ),
  ),
)

const osascript = (body: string, input: string) => {
  if (body.includes("const edits")) {
    const edits = decodeEdits(input)
    contacts.edits.push(...edits)
    return edits.map((e) => ({ id: e.id ?? "made", ok: true }))
  }
  if (body.includes("people.vcard()")) {
    return contacts.cards.map(() => "BEGIN:VCARD")
  }
  if (!body.includes("ids: p.id()")) {
    return null
  }
  const { cards } = contacts
  return {
    ids: cards.map((c) => c.id),
    first: cards.map((c) => c.first),
    last: cards.map((c) => c.last ?? null),
    org: cards.map((c) => c.org ?? null),
    company: cards.map(() => false),
    phones: cards.map((c) => c.phones),
    phoneLabels: cards.map((c) => c.phones.map(() => "mobile")),
  }
}

/** Every program the extension runs, Contacts always up. */
const programs = (command: string[], options?: { env?: Record<string, string | undefined> }) => {
  if (command[0] === "/usr/bin/osascript") {
    return JSON.stringify(osascript(command[4] ?? "", options?.env?.SWITCH_INPUT ?? ""))
  }
  return command[0] === "/usr/bin/pgrep" && command[1] === "-x" ? "1" : ""
}

const { spawn } = Bun
const spawning = (value: unknown) => Reflect.set(Bun, "spawn", value)
spawning((command: string[], options?: { env?: Record<string, string | undefined> }) =>
  spawn(["/bin/echo", programs(command, options)], { stdout: "pipe", stderr: "pipe" }),
)

afterAll(() => {
  spawning(spawn)
  rmSync(dir, { recursive: true, force: true })
})

let logs = 0
let layer = logLayer(path.join(dir, "0.db"))
beforeEach(() => {
  logs += 1
  layer = logLayer(path.join(dir, `${logs}.db`))
  contacts.cards = []
  contacts.edits = []
  markImported("apple")
})

const run = async <A, E>(effect: Effect.Effect<A, E, LogService>) =>
  await Effect.runPromise(effect.pipe(Effect.provide(layer)))

const person = async (id: string, source: string, ...stated: Stated[]) =>
  await run(
    commit("seed", [
      PersonCreated.make({
        id,
        fields: stated.flatMap((s) => makeAll([s], source, source === "apple" && s.kind !== "ref")),
        batch: "seed",
        reason: "seed",
      }),
    ]),
  )

const ann = (card: string): Stated[] => [
  { kind: "name", value: "Ann Lee" },
  { kind: "phone", value: "(323) 555-0101" },
  { kind: "email", value: "ann@example.com" },
  { kind: "ref", service: "apple", value: card },
]
const pushed = async () => await run(push(APPLE, "test"))
const linkOf = async (id: string) => {
  const all = await run(
    Effect.gen(function* reading() {
      const log = yield* Log
      return yield* log.read(everyone)
    }),
  )
  const p = all.find((x) => x.id === id)
  return p === undefined ? [] : linksOf(p).apple
}

test("a card whose id changed is found again, and what it lacks is sent to it", async () => {
  await person("ann", "apple", ...ann("OLD:ABPerson"))
  contacts.cards = [
    { id: "NEW:ABPerson", first: "Ann", last: "Lee", phones: ["+13235550101"] },
    { id: "OTHER:ABPerson", first: "Bo", last: "Diaz", phones: ["+13235550102"] },
  ]
  expect(await pushed()).toMatchObject({ relinked: 1, lost: 0, created: 0, deleted: 0 })
  expect(await linkOf("ann")).toEqual(["NEW:ABPerson"])
  expect(contacts.edits).toMatchObject([
    { id: "NEW:ABPerson", add: { emails: [{ value: "ann@example.com" }] } },
  ])
})

test("another's card with the same phone isn't theirs, nor is one with the name alone", async () => {
  await person("ann", "apple", ...ann("OLD:ABPerson"))
  contacts.cards = [
    { id: "SHOP:ABPerson", first: "Ann", last: "Lee · Acme", phones: ["+13235550101"] },
    { id: "SPOUSE:ABPerson", first: "Bo", last: "Lee", phones: ["+13235550101"] },
    { id: "NAMESAKE:ABPerson", first: "Ann", last: "Lee", phones: ["+13235550199"] },
  ]
  expect(await pushed()).toMatchObject({ relinked: 0, lost: 1 })
  expect(await linkOf("ann")).toEqual(["OLD:ABPerson"])
  expect(contacts.edits).toEqual([])
})

test("two cards that fit, or two people one card fits, are left", async () => {
  await person("ann", "apple", ...ann("OLD:ABPerson"))
  const card = { first: "Ann", last: "Lee", phones: ["+13235550101"] }
  contacts.cards = [
    { id: "A:ABPerson", ...card },
    { id: "B:ABPerson", ...card },
  ]
  expect(await pushed()).toMatchObject({ relinked: 0, lost: 1 })
  await person("twin", "apple", ...ann("OLD2:ABPerson"))
  contacts.cards = [{ id: "A:ABPerson", ...card }]
  expect(await pushed()).toMatchObject({ relinked: 0, lost: 2 })
  expect(contacts.edits).toEqual([])
})

test("a book missing most linked cards is trouble, and nothing is written to it", async () => {
  await Promise.all(
    Array.from({ length: 12 }, async (_, i) => {
      await person(
        `p${i}`,
        "apple",
        { kind: "name", value: `Person${i} Lee` },
        { kind: "phone", value: `(323) 555-01${10 + i}` },
        { kind: "ref", service: "apple", value: `OLD${i}:ABPerson` },
      )
    }),
  )
  await person("new", "imessage", ...ann("").slice(0, 2))
  contacts.cards = [{ id: "ME:ABPerson", first: "Me", phones: [] }]
  const exit = await run(Effect.exit(push(APPLE, "test")))
  expect(String(exit)).toContain("12 of 12 linked cards")
  expect(contacts.edits).toEqual([])
})

test("someone kept out of the book is neither linked, sent to nor given a card", async () => {
  await person("ann", "apple", ...ann("OLD:ABPerson"))
  await person("bo", "imessage", ...ann("").slice(1, 2), { kind: "name", value: "Bo Diaz" })
  await run(linkCard("ann", "apple", "none", false))
  contacts.cards = [{ id: "NEW:ABPerson", first: "Ann", last: "Lee", phones: ["+13235550101"] }]
  expect(await pushed()).toMatchObject({ relinked: 0, lost: 0, created: 0 })
  contacts.cards = []
  expect(await pushed()).toMatchObject({ relinked: 0, lost: 0, created: 0 })
  expect(contacts.edits).toEqual([])
  contacts.cards = [{ id: "NEW:ABPerson", first: "Ann", last: "Lee", phones: ["+13235550101"] }]
  await run(linkCard("ann", "apple", "none", true))
  expect(await pushed()).toMatchObject({ relinked: 1 })
})

test("someone the user has since made a card for gets no second one", async () => {
  await person("ann", "google", ...ann("").slice(0, 2), {
    kind: "ref",
    service: "google",
    value: "people/c1",
  })
  await person(
    "bo",
    "google",
    { kind: "name", value: "Bo Diaz" },
    {
      kind: "phone",
      value: "(323) 555-0102",
    },
    { kind: "ref", service: "google", value: "people/c2" },
  )
  contacts.cards = [
    { id: "HERS:ABPerson", first: "Ann", last: "Lee", phones: ["+13235550101"] },
    { id: "SHOP:ABPerson", first: "Bo", last: "Diaz · Acme", phones: ["+13235550102"] },
  ]
  expect(await pushed()).toMatchObject({ created: 0, relinked: 1 })
  expect(await linkOf("ann")).toEqual(["HERS:ABPerson"])
  expect(await linkOf("bo")).toEqual([])
})

test("a value only read off another book goes over nothing; one the user sets does", async () => {
  await person("ann", "apple", ...ann("OLD:ABPerson"), { kind: "company", value: "Acme" })
  await run(setFields("ann", { company: null }, {}))
  await run(
    commit("import", [
      PersonUpdated.make({
        id: "ann",
        added: makeAll(
          [
            { kind: "given", value: "Annie" },
            { kind: "company", value: "Acme" },
          ],
          "google",
          true,
        ),
        removed: [],
        batch: "import",
        reason: "import google",
      }),
    ]),
  )
  contacts.cards = [{ id: "NEW:ABPerson", first: "Ann", last: "Lee", phones: ["+13235550101"] }]
  expect(await pushed()).toMatchObject({ relinked: 1, conflicts: 1 })
  expect(await pushed()).toMatchObject({ relinked: 0, conflicts: 0 })
  expect(contacts.edits.flatMap((e) => Object.keys(e.set ?? {}))).toEqual([])
  await run(setFields("ann", { given: "Anna" }, {}))
  await pushed()
  expect(contacts.edits.at(-1)).toMatchObject({ id: "NEW:ABPerson", set: { first: "Anna" } })
})
