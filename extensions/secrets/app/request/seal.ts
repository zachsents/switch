// The browser's half of a request: HPKE base mode as switch-ext-kit's sealed.ts makes it
// (DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-256-GCM, info
// "switch-sealed-v1\0<binding>\0<field>"), on WebCrypto alone, so a value leaves the page only
// sealed to the request's own key, for its own field. The tests run this same code.
const te = new TextEncoder()
type Bytes = Uint8Array<ArrayBuffer>

const cat = (...parts: readonly Bytes[]): Bytes => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let i = 0
  for (const p of parts) {
    out.set(p, i)
    i += p.length
  }
  return out
}
const u16 = (n: number): Bytes => new Uint8Array([Math.floor(n / 256) % 256, n % 256])
const b64 = (bytes: Bytes) => btoa(String.fromCodePoint(...bytes))
const unb64 = (s: string): Bytes => Uint8Array.from(atob(s), (c) => c.codePointAt(0) ?? 0)

const hmac = async (key: Bytes, data: Bytes): Promise<Bytes> => {
  const k = await crypto.subtle.importKey(
    "raw",
    key.length === 0 ? new Uint8Array(32) : key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data))
}

const V = te.encode("HPKE-v1")
const extract = async (suite: Bytes, salt: Bytes, label: string, ikm: Bytes) =>
  await hmac(salt, cat(V, suite, te.encode(label), ikm))
const expand = async (suite: Bytes, prk: Bytes, label: string, info: Bytes, length: number) => {
  const out = await hmac(
    prk,
    cat(u16(length), V, suite, te.encode(label), info, new Uint8Array([1])),
  )
  return out.slice(0, length)
}

const KEM = cat(te.encode("KEM"), u16(32))
const SUITE = cat(te.encode("HPKE"), u16(32), u16(1), u16(2))
const NONE = new Uint8Array(0)
const ZERO = new Uint8Array([0])

const isPair = (k: CryptoKey | CryptoKeyPair): k is CryptoKeyPair => "privateKey" in k

/** Seals `text` for `field` of the request bound as `binding`, to its public `key` (base64). */
export const seal = async (key: string, binding: string, field: string, text: string) => {
  const recipient = unb64(key)
  const info = cat(te.encode("switch-sealed-v1"), ZERO, te.encode(binding), ZERO, te.encode(field))
  const eph: CryptoKey | CryptoKeyPair = await crypto.subtle.generateKey({ name: "X25519" }, true, [
    "deriveBits",
  ])
  if (!isPair(eph)) {
    throw new Error("No X25519 key pair")
  }
  const enc = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey))
  const pub = await crypto.subtle.importKey("raw", recipient, { name: "X25519" }, true, [])
  const dh = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "X25519", public: pub }, eph.privateKey, 256),
  )
  const shared = await expand(
    KEM,
    await extract(KEM, NONE, "eae_prk", dh),
    "shared_secret",
    cat(enc, recipient),
    32,
  )
  const context = cat(
    ZERO,
    await extract(SUITE, NONE, "psk_id_hash", NONE),
    await extract(SUITE, NONE, "info_hash", info),
  )
  const secret = await extract(SUITE, shared, "secret", NONE)
  const aes = await crypto.subtle.importKey(
    "raw",
    await expand(SUITE, secret, "key", context, 32),
    "AES-GCM",
    false,
    ["encrypt"],
  )
  const nonce = await expand(SUITE, secret, "base_nonce", context, 12)
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, te.encode(text)),
  )
  return { enc: b64(enc), ct: b64(ct) }
}
