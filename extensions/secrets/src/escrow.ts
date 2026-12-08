// The vault key escrowed to a recovery password the user keeps in their own password manager
// (synced to their phone), so losing any one machine, or the key file with it, never loses the
// vault: escrow.json beside the store holds the vault key sealed (switch-ext-kit's HPKE) to an
// X25519 key derived from that password with scrypt. Only the public half is kept, so the
// extension seals each new key version to it by itself; opening it takes the password, which is
// never stored here. The store's folder from a backup plus the password opens the vault anywhere
// (`bun src/main.ts recover`). Dec 7: the vault's key was only in one Mac's Keychain, and went
// with it.
import { createPrivateKey, createPublicKey, randomBytes, scryptSync } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

import { Schema } from "effect"

import { b64, openFrom, sealTo, unb64 } from "./crypto.ts"
import { writePrivate } from "./keychain.ts"

const FILE = "escrow.json"
/** scrypt's cost: about half a second and 128 MiB, once per recovery or set. */
const COST = { N: 2 ** 17, r: 8, p: 1 }
/** The shortest password taken: a password manager's suggested one is 20 characters. */
export const SHORTEST = 20
const PKCS8_X25519 = Buffer.from("302e020100300506032b656e04220420", "hex")

const Kdf = Schema.Struct({
  name: Schema.Literal("scrypt"),
  N: Schema.Finite,
  r: Schema.Finite,
  p: Schema.Finite,
  salt: Schema.String,
})
const Escrow = Schema.Struct({
  format: Schema.Literal(1),
  vault: Schema.String,
  /** The key version sealed in it now. */
  version: Schema.Finite,
  kdf: Kdf,
  /** The recovery key's public half. */
  key: Schema.String,
  enc: Schema.String,
  ct: Schema.String,
  updated: Schema.Finite,
})
export type Escrow = typeof Escrow.Type
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Escrow))

export const escrowFile = (at: string): string => path.join(at, FILE)

export const readEscrow = (at: string): Escrow | null => {
  const file = escrowFile(at)
  return existsSync(file) ? decode(readFileSync(file, "utf-8")) : null
}

const seal = { item: (vault: string) => `escrow:${vault}`, use: "vault-key" }

/** The recovery key pair a password makes under these parameters, as switch-ext-kit's keys are. */
const pairOf = (password: string, kdf: typeof Kdf.Type) => {
  const seed = scryptSync(password.normalize("NFC"), unb64(kdf.salt), 32, {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    maxmem: 256 * kdf.N * kdf.r,
  })
  const secret = createPrivateKey({
    key: Buffer.concat([PKCS8_X25519, seed]),
    format: "der",
    type: "pkcs8",
  })
  const x = createPublicKey(secret).export({ format: "jwk" }).x ?? ""
  return {
    key: b64(Buffer.from(x, "base64url")),
    secretKey: `${seed.toString("base64url")}.${x}`,
  }
}

/** Seals `kept` (the vault key and this extension's key pair, as key.json keeps them) to `key`. */
const sealed = async (vault: string, key: string, kept: unknown) =>
  await sealTo(key, seal.item(vault), seal.use, JSON.stringify(kept))

/** Escrows `kept` to a new recovery password, replacing any escrow there was. */
export const setEscrow = async (
  at: string,
  vault: string,
  version: number,
  kept: unknown,
  password: string,
) => {
  if (password.trim().length < SHORTEST) {
    throw new Error(`A recovery password is at least ${SHORTEST} characters`)
  }
  const kdf = { name: "scrypt" as const, ...COST, salt: b64(randomBytes(16)) }
  const pair = pairOf(password, kdf)
  const box = await sealed(vault, pair.key, kept)
  const escrow: Escrow = {
    format: 1,
    vault,
    version,
    kdf,
    key: pair.key,
    ...box,
    updated: Date.now(),
  }
  writePrivate(escrowFile(at), JSON.stringify(escrow))
  // What's written opens with the password, or it isn't kept.
  if (JSON.stringify(await openEscrow(at, password)) !== JSON.stringify(kept)) {
    throw new Error("The escrow didn't open as written")
  }
  return escrow
}

/** Seals the key version now to the escrow's recovery key, when there's an escrow behind it. */
export const refreshEscrow = async (at: string, vault: string, version: number, kept: unknown) => {
  const escrow = readEscrow(at)
  if (escrow === null || escrow.vault !== vault) {
    return false
  }
  const box = await sealed(vault, escrow.key, kept)
  writePrivate(
    escrowFile(at),
    JSON.stringify({ ...escrow, version, ...box, updated: Date.now() } satisfies Escrow),
  )
  return true
}

/** What the escrow holds, opened with the recovery password; throws on a wrong one. */
export const openEscrow = async (at: string, password: string): Promise<unknown> => {
  const escrow = readEscrow(at)
  if (escrow === null) {
    throw new Error(`No escrow in ${at}`)
  }
  const pair = pairOf(password, escrow.kdf)
  if (pair.key !== escrow.key) {
    throw new Error("That isn't the vault's recovery password")
  }
  const parsed: unknown = JSON.parse(
    await openFrom(pair.secretKey, seal.item(escrow.vault), seal.use, escrow),
  )
  return parsed
}
