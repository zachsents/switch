// The secrets extension as a stdio MCP server: `bun src/main.ts`. With a word, a one-off for the
// vault Mac's owner at its terminal (or over ssh), which needs no Keychain:
//   approve <code>   approves the device or extension showing that code (the running extension does it)
//   status           the vault's devices and extensions, how many items it holds and its escrow
//                    (nothing secret)
//   escrow           escrows the vault key to the recovery password on stdin (src/escrow.ts)
//   recover          puts the vault key back from the escrow beside the store and the recovery
//                    password on stdin: a store restored from a backup without its key
import {
  existsSync,
  mkdirSync,
  watch,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"

import { Effect, Layer, Queue } from "effect"
import { Models, serveStdio } from "switch-ext-kit"

import { announce, announceReceived, heartbeat, secretsApp } from "./app.ts"
import { openEscrow, readEscrow, setEscrow } from "./escrow.ts"
import { keychainRead, keychainWrite } from "./keychain.ts"
import { approveCode, serial, touched } from "./ops.ts"
import { redactions } from "./redactions.ts"
import {
  devices,
  dir,
  extensions,
  grantAllowed,
  KEY_SERVICE,
  openDb,
  openVault,
  seedGrants,
} from "./store.ts"
import type { Vault } from "./store.ts"

/** Devices and extensions without their keys. */
const show = <A extends { key: string }>(xs: readonly A[]) => xs.map(({ key: _, ...rest }) => rest)

/** Where `approve` leaves a code for the running extension, and finds what it made of it. */
const ASKED = path.join(dir(), "approve")

const word = process.argv.at(2)
if (word === "approve") {
  const code = (process.argv.at(3) ?? "").replaceAll(/\D/gu, "")
  mkdirSync(ASKED, { recursive: true, mode: 0o700 })
  const asked = path.join(ASKED, code)
  writeFileSync(asked, "", { mode: 0o600 })
  for (let i = 0; i < 40 && existsSync(asked); i += 1) {
    await Bun.sleep(250)
  }
  const said = `${asked}.done`
  console.log(
    existsSync(said) ? readFileSync(said, "utf-8") : "The secrets extension isn't running",
  )
  rmSync(asked, { force: true })
  rmSync(said, { force: true })
  process.exit(0)
}
if (word === "status") {
  const escrowed = readEscrow(dir())
  const db = { db: openDb() }
  const count = db.db
    .query<{ n: number }, []>("select count(*) as n from items where purged = 0")
    .get()
  console.log(
    JSON.stringify(
      {
        items: count?.n ?? 0,
        devices: show(devices(db)),
        extensions: show(extensions(db)),
        escrow: escrowed === null ? null : { version: escrowed.version, updated: escrowed.updated },
      },
      null,
      1,
    ),
  )
  process.exit(0)
}
if (word === "escrow" || word === "recover") {
  // The password comes on stdin (a pipe, never argv or a terminal echo); one trailing newline is a
  // pipe's, not the password's.
  const typed = await Bun.stdin.text()
  const password = typed.replace(/\r?\n$/u, "")
  const db = openDb()
  const vault = db
    .query<{ value: string }, []>("select value from meta where key = 'vault'")
    .get()?.value
  db.close()
  if (vault === undefined) {
    console.error(`No vault in ${dir()}`)
    process.exit(1)
  }
  const account = `vault:${vault}`
  const kept = await keychainRead(KEY_SERVICE, account)
  if (word === "escrow") {
    const version: unknown =
      kept === null || typeof kept !== "object" ? null : Reflect.get(kept, "version")
    if (kept === null || typeof kept !== "object" || typeof version !== "number") {
      console.error(`No key for vault ${vault} here to escrow`)
      process.exit(1)
    }
    const rest = Object.fromEntries(Object.entries(kept).filter(([k]) => k !== "previous"))
    const made = await setEscrow(dir(), vault, version, rest, password)
    console.log(`Escrowed vault ${vault} key version ${made.version} to its recovery password`)
    process.exit(0)
  }
  if (readEscrow(dir())?.vault !== vault) {
    console.error(`No escrow for vault ${vault} in ${dir()}`)
    process.exit(1)
  }
  const opened = await openEscrow(dir(), password)
  if (kept !== null) {
    const same = JSON.stringify(kept) === JSON.stringify(opened)
    console.log(
      same
        ? `Vault ${vault}'s key is here already`
        : `Vault ${vault} has another key here: left as it is`,
    )
    process.exit(same ? 0 : 1)
  }
  await keychainWrite(KEY_SERVICE, account, opened, true)
  console.log(`Recovered vault ${vault}'s key from its escrow`)
  process.exit(0)
}
if (word !== undefined) {
  console.error(`Unknown command ${word}: approve <code>, status, escrow or recover`)
  process.exit(2)
}

const vault = await openVault()
seedGrants(vault)
grantAllowed(vault)
const app = secretsApp(vault)

/** Approves each code left by `approve`, and says how it went beside it. */
const approvals = (v: Vault) =>
  Effect.promise(async () => {
    for (const code of readdirSync(ASKED).filter((f) => /^\d{6}$/u.test(f))) {
      const said = await serial(async () => {
        try {
          const done = await approveCode(v, code)
          touched(v)
          return done
        } catch (error) {
          return error instanceof Error ? error.message : String(error)
        }
      })
      writeFileSync(path.join(ASKED, `${code}.done`), said, { mode: 0o600 })
      rmSync(path.join(ASKED, code), { force: true })
    }
  })

/** Approves the codes left before it ran, then each one `approve` leaves, as the folder changes. */
const approving = (v: Vault) =>
  Effect.gen(function* watching() {
    mkdirSync(ASKED, { recursive: true, mode: 0o700 })
    const left = yield* Queue.sliding<null>(1)
    const watcher = yield* Effect.acquireRelease(
      Effect.sync(() =>
        watch(ASKED, () => {
          Queue.offerUnsafe(left, null)
        }),
      ),
      (w) =>
        Effect.sync(() => {
          w.close()
        }),
    )
    watcher.on("error", () => {
      Queue.offerUnsafe(left, null)
    })
    yield* Effect.ignore(approvals(v))
    for (;;) {
      yield* Queue.take(left)
      yield* Effect.ignore(approvals(v))
    }
  })

const background = Layer.effectDiscard(
  Effect.gen(function* starting() {
    yield* Effect.forkScoped(announce)
    yield* Effect.forkScoped(announceReceived)
    yield* Effect.forkScoped(heartbeat(vault))
    yield* Effect.forkScoped(redactions(vault))
    yield* Effect.forkScoped(approving(vault))
  }),
)

await serveStdio(app, Layer.provideMerge(background, Models.layer))
