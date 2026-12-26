import { afterAll, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Log } from "switch-ext-kit"
import type { LogService } from "switch-ext-kit"
import { Effect } from "effect"

import { isJson, parse, rec, recs, text } from "./json.ts"
import type { Json } from "./json.ts"
import type { Stated } from "./store.ts"

// The folder is read as the modules load, which another test may have made them do already.
process.env.SWITCH_CONTACTS_DIR ??= mkdtempSync(path.join(tmpdir(), "contacts-"))
const { everyone, PersonCreated } = await import("./model.ts")
const { linkCard, setFields } = await import("./edit.ts")
const { inGoogle, linksOf, push } = await import("./push.ts")
const { commit, DIR, logLayer, makeAll } = await import("./store.ts")

/** The account whose name sorts first connected last; the cards are in the other. */
const LATE = "a@example.com"
const OWN = "z@example.com"
const STATE = path.join(DIR, "contacts-state.json")

/** The People API: each account's cards, and the writes it was sent. */
const google: { cards: Record<string, Json[]>; writes: string[] } = { cards: {}, writes: [] }

const answer = (account: string, method: string, url: URL, body: Json): Json => {
  const cards = google.cards[account] ?? []
  const at = url.pathname.replace("/v1/", "")
  if (at === "people/me/connections") {
    return { connections: cards }
  }
  if (at === "contactGroups") {
    return { contactGroups: [], resourceName: "contactGroups/new" }
  }
  const fields = url.searchParams.get("updatePersonFields") ?? ""
  google.writes.push(`${account} ${method} ${at} ${fields}`.trim())
  if (at === "people:createContact") {
    const made = { ...body, resourceName: `people/made${google.writes.length}`, etag: "1" }
    google.cards[account] = [...cards, made]
    return made
  }
  const id = at.replace(":updateContact", "")
  const card = { ...cards.find((c) => c.resourceName === id), ...body }
  google.cards[account] = cards.map((c) => (c.resourceName === id ? card : c))
  return card
}

const { fetch } = globalThis
const fetching = (value: unknown) => Reflect.set(globalThis, "fetch", value)
fetching(async (input: string, init: { method?: string; headers?: Json; body?: string } = {}) => {
  const url = new URL(input)
  if (url.pathname === "/connections/token") {
    return Response.json({ token: url.searchParams.get("id")?.replace("google:", "") })
  }
  const account = text(init.headers?.Authorization).replace("Bearer ", "")
  const body = parse(await new Response(init.body ?? "{}").text())
  return Response.json(answer(account, init.method ?? "GET", url, isJson(body) ? body : {}))
})
afterAll(() => {
  fetching(fetch)
})

let logs = 0
let layer = logLayer(path.join(DIR, "accounts-0.db"))
beforeEach(() => {
  logs += 1
  const saved = path.join(DIR, "contacts-backup", "now")
  mkdirSync(saved, { recursive: true })
  for (const a of [LATE, OWN]) {
    writeFileSync(path.join(saved, `google-${a}.json`), "[]")
  }
  // As the version that took the first account in order for the one it had always used left it.
  writeFileSync(
    STATE,
    JSON.stringify({ imported: { google: 1 }, googles: { [LATE]: 1, [OWN]: 1 }, legacy: LATE }),
  )
  layer = logLayer(path.join(DIR, `accounts-${logs}.db`))
  google.cards = { [LATE]: [], [OWN]: [] }
  google.writes = []
})

const run = async <A, E>(effect: Effect.Effect<A, E, LogService>) =>
  await Effect.runPromise(effect.pipe(Effect.provide(layer)))

const person = async (id: string, ...stated: Stated[]) =>
  await run(
    commit("seed", [
      PersonCreated.make({
        id,
        fields: makeAll(stated, "google", false),
        batch: "seed",
        reason: "seed",
      }),
    ]),
  )

const ANN: Stated[] = [
  { kind: "name", value: "Ann Lee" },
  { kind: "company", value: "Acme" },
  { kind: "phone", value: "(323) 555-0101" },
  { kind: "email", value: "ann@example.com" },
]
const link = (label?: string): Stated => ({
  kind: "ref",
  service: "google",
  value: "people/c1",
  ...(label === undefined ? {} : { label }),
})
const card = (given = "Ann", company = "") => ({
  resourceName: "people/c1",
  etag: "1",
  names: [{ givenName: given, familyName: "Lee" }],
  phoneNumbers: [{ value: "+13235550101" }],
  ...(company === "" ? {} : { organizations: [{ name: company }] }),
})

/** Each account's push, new cards only in the one state says. */
const pushed = async () => {
  const state = rec(parse(readFileSync(STATE, "utf-8")))
  const primary = text(state.primary ?? state.legacy)
  const late = await run(push(inGoogle(LATE), "test", undefined, false, primary === LATE))
  const own = await run(push(inGoogle(OWN), "test", undefined, false, primary === OWN))
  return { late, own }
}
const linksTo = async (id: string) => {
  const all = await run(
    Effect.gen(function* reading() {
      const log = yield* Log
      return yield* log.read(everyone)
    }),
  )
  return all.filter((p) => p.id === id).flatMap((p) => linksOf(p).google)
}
const own = () => rec(google.cards[OWN]?.[0])

test("a link that names no account is the account's whose book has the card", async () => {
  await person("ann", ...ANN, link())
  google.cards[OWN] = [card()]
  const { late, own: at } = await pushed()
  expect(recs(own().emailAddresses).map((e) => e.value)).toEqual(["ann@example.com"])
  expect(at).toMatchObject({ found: 1, created: 0, errors: [] })
  expect(late.created).toBe(0)
  expect(await linksTo("ann")).toEqual([{ account: OWN, record: "people/c1" }])
  expect(google.cards[LATE]).toEqual([])
  google.writes = []
  await pushed()
  expect(google.writes).toEqual([])
})

test("what a card just found says otherwise is held, until it's set again", async () => {
  await person("ann", { kind: "company", value: "Old Co" }, ...ANN, link())
  await run(setFields("ann", { company: "Acme" }, {}))
  google.cards[OWN] = [card("Ann", "Old Co")]
  const first = await pushed()
  expect(first.own).toMatchObject({ found: 1, conflicts: 1 })
  const second = await pushed()
  expect(second.own).toMatchObject({ people: 0, conflicts: 0 })
  expect(recs(own().organizations)[0]?.name).toBe("Old Co")
  expect(recs(own().emailAddresses)).toHaveLength(1)
  await Bun.sleep(2)
  await run(setFields("ann", { company: "Acme" }, {}))
  const third = await pushed()
  expect(third.own).toMatchObject({ people: 1 })
  expect(recs(own().organizations)[0]?.name).toBe("Acme")
})

test("someone with a card in one account gets no second one in another", async () => {
  await person("ann", ...ANN, link(OWN))
  google.cards[OWN] = [card()]
  const hers = await pushed()
  expect(hers.late).toMatchObject({ created: 0 })
  await person(
    "bo",
    { kind: "name", value: "Bo Diaz" },
    { kind: "ref", service: "apple", value: "B" },
    { kind: "phone", value: "(323) 555-0102" },
  )
  const his = await pushed()
  expect(his.late).toMatchObject({ created: 1 })
})

test("someone kept out of Google has no card linked, written or made in any account", async () => {
  await person("ann", ...ANN, link())
  await run(linkCard("ann", "google", "none", false))
  google.cards[OWN] = [card()]
  const { late, own: at } = await pushed()
  expect(late).toMatchObject({ people: 0, created: 0 })
  expect(at).toMatchObject({ found: 0, people: 0, created: 0 })
  google.cards[OWN] = []
  await pushed()
  expect(google.writes).toEqual([])
})

test("the account new cards go to stays when one that sorts before it connects", async () => {
  const { primaryOf } = await import("./google.ts")
  const { settlePrimary, setPrimary } = await import("./state.ts")
  writeFileSync(STATE, "{}")
  settlePrimary([OWN])
  settlePrimary([LATE, OWN])
  expect(primaryOf([LATE, OWN])).toBe(OWN)
  expect(primaryOf([LATE])).toBeUndefined()
  setPrimary(LATE)
  settlePrimary([LATE, OWN])
  expect(primaryOf([LATE, OWN])).toBe(LATE)
})
