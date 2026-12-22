// Jot's compiler (github.com/zachsents/jot, `compiler/`, Rust), as its own TypeScript side calls it:
// one wasm module with no imports, UTF-8 JSON in and out through its C ABI. `jot.wasm` is the
// repository's at the commit in pin.json (`bun scripts/jot-pin.ts <commit>` moves it), inside the
// core's binary, so nothing is fetched to run it.
import { readFileSync } from "node:fs"
import { Schema } from "effect"

import wasm from "./jot.wasm" with { type: "file" }

type Fn = "jot_compile" | "jot_to_surface"

interface Loaded {
  readonly memory: WebAssembly.Memory
  readonly fn: (name: string, ...args: readonly number[]) => number
}

const isEntry = (f: unknown): f is (...args: readonly number[]) => number => typeof f === "function"

let loaded: Loaded | null = null

const load = (): Loaded => {
  if (loaded !== null) {
    return loaded
  }
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(wasm)))
  const { memory } = exports
  if (!(memory instanceof WebAssembly.Memory)) {
    throw new TypeError("jot.wasm has no memory")
  }
  loaded = {
    memory,
    fn: (name, ...args) => {
      const f = exports[name]
      if (!isEntry(f)) {
        throw new TypeError(`jot.wasm has no ${name}`)
      }
      return f(...args)
    },
  }
  return loaded
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const parse: (json: string) => unknown = JSON.parse
const failed = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String }))

const put = (l: Loaded, text: string): readonly [number, number] => {
  const bytes = encoder.encode(text)
  const at = l.fn("jot_alloc", bytes.length)
  new Uint8Array(l.memory.buffer, at, bytes.length).set(bytes)
  return [at, bytes.length]
}

/** One of the compiler's entry points, called with its two JSON (or text) arguments. */
export const callJot = (name: Fn, a: string, b: string): unknown => {
  const l = load()
  const first = put(l, a)
  const second = put(l, b)
  let out: number
  try {
    out = l.fn(name, ...first, ...second)
  } catch (error) {
    // A trap leaves the instance in an unknown state: the next call starts a fresh one.
    loaded = null
    throw error
  }
  l.fn("jot_free", ...first)
  l.fn("jot_free", ...second)
  const length = new DataView(l.memory.buffer, out, 4).getUint32(0, true)
  const said = parse(decoder.decode(new Uint8Array(l.memory.buffer, out + 4, length)))
  l.fn("jot_free", out, 4 + length)
  const wrong = failed(said)
  if (wrong._tag === "Some") {
    throw new Error(`Jot's compiler: ${wrong.value.error}`)
  }
  return said
}
