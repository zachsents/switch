// Offline, under ship.lock, brain.lock and backup.lock, with the only writer stopped.
// Never accepts a secret on argv. Neither DB errors nor file names reach the terminal.
import { Database } from "bun:sqlite"
import { randomBytes } from "node:crypto"
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  renameSync,
  unlinkSync,
} from "node:fs"
import path from "node:path"
import {
  columns,
  connectionStore,
  importConnections,
  keyPath,
  readPrivate,
  sealed,
} from "../packages/core/src/connection-store.ts"
import { createFileAtomic } from "../packages/brain/src/files.ts"

const requireOk = (ok: boolean) => {
  if (!ok) {
    throw new Error("Connection store precondition failed")
  }
}

const sync = (dir: string) => {
  const fd = openSync(dir, "r")
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

const hex = (id: string) => Buffer.from(id).toString("hex")
const entries = (dir: string) => {
  const out = new Map<string, string>()
  const stat = lstatSync(dir)
  requireOk(stat.isDirectory() && stat.uid === process.getuid?.() && stat.mode % 64 === 0)
  for (const name of readdirSync(dir)) {
    const id = Buffer.from(name, "hex").toString()
    requireOk(id.length > 0 && hex(id) === name)
    const raw = readPrivate(path.join(dir, name))
    const value = raw.toString()
    requireOk(value.length > 0 && raw.equals(Buffer.from(value)))
    out.set(id, value)
  }
  return out
}

const create = (file: string, value: Buffer) => {
  requireOk(createFileAtomic(file, value, { mode: 0o600 }))
  sync(path.dirname(file))
  requireOk(readPrivate(file).equals(value))
}

const recovery = (passfile: string) => {
  const text = readPrivate(passfile).toString().trim()
  requireOk(/^[a-f0-9]{64}$/u.test(text))
  return columns(Buffer.from(text, "hex"), "recovery/v1")
}

const retire = (legacy: string, store: ReturnType<typeof connectionStore>) => {
  const retired = `${legacy}.retiring`
  // Restartable after a crash at any file boundary. Only retire byte-verified originals
  // after the FULL SQLite commit and independent unwrap. Never follow an old copy on reads.
  if (existsSync(legacy)) {
    requireOk(!existsSync(retired))
    const old = entries(legacy)
    requireOk(old.size === store.accounts().length)
    for (const [id, value] of old) {
      requireOk(store.read(id) === value)
    }
    renameSync(legacy, retired)
    sync(path.dirname(legacy))
  }
  if (existsSync(retired)) {
    for (const [id, value] of entries(retired)) {
      requireOk(store.read(id) === value)
      unlinkSync(path.join(retired, hex(id)))
    }
    sync(retired)
  }
}

const verifiedSource = (legacy: string, snapshot: string, service: string) => {
  const source = entries(legacy)
  const copy = entries(path.join(snapshot, "files", "keychain", hex(service)))
  requireOk(
    existsSync(path.join(snapshot, "manifest")) && source.size > 0 && source.size === copy.size,
  )
  for (const [id, value] of source) {
    requireOk(copy.get(id) === value)
  }
  return source
}

export const operate = (
  mode: string,
  dir: string,
  service: string,
  passfile: string,
  snapshot: string,
) => {
  const file = path.join(dir, "brain.db")
  const key = keyPath(dir)
  const wrapped = `${key}.wrapped`
  const legacy = path.join(dir, "keychain", hex(service))
  const retired = `${legacy}.retiring`
  const wrap = recovery(passfile)
  const db = new Database(file, { readwrite: true, create: false, strict: true })
  try {
    db.run("PRAGMA synchronous=FULL")
    if (mode === "abort") {
      // Before commit the original directory is still authoritative. Remove only a
      // verified, unused key. After commit roll back code, never credentials.
      requireOk(
        !sealed(db) &&
          !existsSync(retired) &&
          entries(legacy).size > 0 &&
          existsSync(`${key}.pending`),
      )
      if (existsSync(wrapped)) {
        requireOk(wrap.open(service, readPrivate(wrapped)).equals(readPrivate(key)))
        unlinkSync(wrapped)
      }
      if (existsSync(key)) {
        unlinkSync(key)
      }
      unlinkSync(`${key}.pending`)
      sync(path.dirname(key))
      return 0
    }
    if (mode === "upgrade" && !sealed(db)) {
      // Match every original against a completed backup. Unknown files stop the migration.
      const source = verifiedSource(legacy, snapshot, service)
      requireOk(!existsSync(retired))
      if (!existsSync(`${key}.pending`)) {
        requireOk(!existsSync(key) && !existsSync(wrapped))
        create(`${key}.pending`, Buffer.from("1"))
      }
      if (!existsSync(key)) {
        requireOk(!existsSync(wrapped))
        create(key, randomBytes(32))
      }
      const root = readPrivate(key)
      if (!existsSync(wrapped)) {
        create(wrapped, wrap.seal(service, root))
      }
      requireOk(wrap.open(service, readPrivate(wrapped)).equals(root))
      requireOk(importConnections(db, service, root, source) === source.size)
    }
    requireOk(sealed(db))
    const restored = wrap.open(service, readPrivate(wrapped))
    const store = connectionStore(db, service, restored)
    if (mode === "restore" && !existsSync(key)) {
      create(key, restored)
    }
    requireOk(readPrivate(key).equals(restored))
    if (mode === "upgrade" && existsSync(`${key}.pending`)) {
      retire(legacy, store)
      unlinkSync(`${key}.pending`)
      sync(path.dirname(key))
    }
    requireOk(!existsSync(legacy) && !existsSync(`${key}.pending`))
    return store.accounts().length
  } finally {
    db.close()
  }
}

// A deploy SIGTERM can end the runtime with status 130 after the finalizers
// finish. systemd then reports failed, not inactive. Never accept a generic
// failure, a pending restart, or a unit with a process still running.
const coreStopped = () => {
  const fields =
    "LoadState,ActiveState,SubState,MainPID,ControlPID,Job,Result,ExecMainCode,ExecMainStatus"
  const state = Bun.spawnSync(
    ["systemctl", "--user", "show", "switch-core.service", "--all", "-p", fields],
    { stderr: "ignore" },
  )
  const lines = new Set(state.stdout.toString().split("\n"))
  const matches = (...values: string[]) => values.every((value) => lines.has(value))
  return (
    state.exitCode === 0 &&
    matches("LoadState=loaded", "MainPID=0", "ControlPID=0", "Job=") &&
    (matches("ActiveState=inactive", "SubState=dead") ||
      matches(
        "ActiveState=failed",
        "SubState=failed",
        "Result=exit-code",
        "ExecMainCode=1",
        "ExecMainStatus=130",
      ))
  )
}

if (import.meta.main) {
  try {
    const [mode = "", dir = "", passfile = "", snapshot = ""] = Bun.argv.slice(2)
    requireOk(
      ["upgrade", "restore", "verify", "abort"].includes(mode) &&
        path.isAbsolute(dir) &&
        path.isAbsolute(passfile),
    )
    if (mode === "upgrade" || mode === "abort") {
      requireOk(mode === "abort" || path.isAbsolute(snapshot))
      requireOk(coreStopped())
    }
    const n = operate(
      mode,
      dir,
      process.env.SWITCH_KEYCHAIN ?? "switch-connections",
      passfile,
      snapshot,
    )
    console.log("Authenticated connection records:", n)
  } catch {
    console.error("Connection store check failed. Keep the core stopped until storage is verified.")
    process.exitCode = 1
  }
}
