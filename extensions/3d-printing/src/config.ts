// The printers the user set up: each is ID.env in ~/.config/bambu (or $PRINTERS_CONFIG), with
// BAMBU_HOST, BAMBU_SERIAL and BAMBU_ACCESS_CODE, and NAME for what to call it. Read fresh on every
// connect: the host is rewritten when DHCP moves a printer (app.ts, rehome). The access code stays
// in this process; it goes nowhere but the printer.
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { Schema } from "effect"
import { writeFileAtomic } from "switch-ext-kit"

const on = (name: string) =>
  ["1", "on", "true", "yes"].includes((process.env[name] ?? "").toLowerCase())
/** Two simulated printers instead of the real ones; they take every command. */
export const SIM = on("PRINTERS_SIM")
/** Commands to the real printers: off unless asked for. */
export const COMMANDS = SIM || on("PRINTERS_COMMANDS")

export const CONFIG_DIR = process.env.PRINTERS_CONFIG ?? path.join(homedir(), ".config", "bambu")

const MODELS: Record<string, string> = {
  "01S": "P1P",
  "01P": "P1S",
  "22E": "P2S",
  "31B": "H2C",
  "00M": "X1C",
  "039": "A1",
  "030": "A1 mini",
}

export interface Connection {
  readonly host: string
  readonly serial: string
  readonly accessCode: string
}

export interface Printer {
  /** Its env file's name. */
  readonly id: string
  readonly name: string
  readonly model: string
  /** Another job tracker can own completion/failure events for this printer. */
  readonly jobOutcomes: boolean
  /** What the print watcher should know about its camera's view (WATCH_NOTE): things in it that aren't prints. */
  readonly watchNote?: string
}

/** KEY=VALUE lines, skipping # comments, like the CLI's read_env. */
const parseEnv = (text: string) => {
  const out: Record<string, string> = {}
  for (const raw of text.split("\n")) {
    const line = raw.trim()
    const at = line.indexOf("=")
    if (at > 0 && !line.startsWith("#")) {
      out[line.slice(0, at).trim()] = line.slice(at + 1).trim()
    }
  }
  return out
}

/** The printers added by `add_printer`, kept whole in the extension's folder (access codes in it: 0600). */
const REGISTRY = path.resolve("printers.json")

const AddedSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  model: Schema.String,
  host: Schema.String,
  serial: Schema.String,
  accessCode: Schema.String,
})
export type Added = typeof AddedSchema.Type

const decodeAdded = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ printers: Schema.Array(AddedSchema) })),
)

/** The printers added by tool, read fresh. */
export const added = (): readonly Added[] => {
  if (!existsSync(REGISTRY)) {
    return []
  }
  const read = decodeAdded(readFileSync(REGISTRY, "utf-8"))
  return read._tag === "Some" ? read.value.printers : []
}

const keepAdded = (printers: readonly Added[]) => {
  writeFileAtomic(REGISTRY, `${JSON.stringify({ printers }, null, 2)}\n`, 0o600)
}

/** The model a serial's first three characters say, else a plain Bambu. */
export const modelOf = (serial: string) => MODELS[serial.slice(0, 3)] ?? "Bambu"

/** Whether an env file (not the registry) sets this printer up. */
export const hasEnvFile = (id: string) => existsSync(path.join(CONFIG_DIR, `${id}.env`))

/** Keeps a printer added by tool. */
export const addPrinter = (p: Added) => {
  keepAdded([...added().filter((x) => x.id !== p.id), p])
}

/** Forgets a printer added by tool; false when it wasn't one. */
export const removePrinter = (id: string) => {
  const all = added()
  if (!all.some((x) => x.id === id)) {
    return false
  }
  keepAdded(all.filter((x) => x.id !== id))
  return true
}

const updateAdded = (id: string, change: Partial<Added>) => {
  keepAdded(added().map((x) => (x.id === id ? { ...x, ...change } : x)))
}

export const readConnection = (id: string): Connection => {
  const own = added().find((x) => x.id === id)
  if (own) {
    return { host: own.host, serial: own.serial, accessCode: own.accessCode }
  }
  const env = parseEnv(readFileSync(path.join(CONFIG_DIR, `${id}.env`), "utf-8"))
  const host = env.BAMBU_HOST ?? ""
  const serial = env.BAMBU_SERIAL ?? ""
  const accessCode = env.BAMBU_ACCESS_CODE ?? ""
  if (host === "" || serial === "" || accessCode === "") {
    throw new Error(`${id}.env needs BAMBU_HOST, BAMBU_SERIAL and BAMBU_ACCESS_CODE`)
  }
  return { host, serial, accessCode }
}

/** The printers set up, by id. */
export const configured = (): Printer[] => {
  const own = added().map((x): Printer => ({
    id: x.id,
    name: x.name,
    model: x.model,
    jobOutcomes: true,
  }))
  return [...fromFiles(), ...own.filter((o) => !hasEnvFile(o.id))]
}

const fromFiles = (): Printer[] => {
  if (!existsSync(CONFIG_DIR)) {
    return []
  }
  return readdirSync(CONFIG_DIR)
    .filter((f) => f.endsWith(".env"))
    .map((f) => f.slice(0, -4))
    .toSorted()
    .flatMap((id): Printer[] => {
      try {
        const c = readConnection(id)
        const env = parseEnv(readFileSync(path.join(CONFIG_DIR, `${id}.env`), "utf-8"))
        const name = env.NAME ?? ""
        return [
          {
            id,
            name: name === "" ? id : name,
            model: MODELS[c.serial.slice(0, 3)] ?? "Bambu",
            jobOutcomes: !["off", "false", "0"].includes((env.JOB_OUTCOMES ?? "").toLowerCase()),
            ...(env.WATCH_NOTE === undefined || env.WATCH_NOTE === ""
              ? {}
              : { watchNote: env.WATCH_NOTE }),
          },
        ]
      } catch {
        return []
      }
    })
}

/** Sets one key in a printer's env file, its other lines as they were. */
const writeKey = (id: string, key: string, value: string) => {
  if (added().some((x) => x.id === id)) {
    if (key === "NAME") {
      updateAdded(id, { name: value })
    } else if (key === "BAMBU_HOST") {
      updateAdded(id, { host: value })
    }
    return
  }
  const file = path.join(CONFIG_DIR, `${id}.env`)
  const lines = readFileSync(file, "utf-8").replace(/\n$/u, "").split("\n")
  const at = lines.findIndex((l) => l.includes("=") && l.split("=")[0]?.trim() === key)
  if (at === -1) {
    lines.push(`${key}=${value}`)
  } else {
    lines[at] = `${key}=${value}`
  }
  const tmp = `${file}.tmp`
  writeFileSync(tmp, `${lines.join("\n")}\n`, { mode: 0o600 })
  renameSync(tmp, file)
}

/** Sets what a printer is called: NAME in its env file. */
export const writeName = (id: string, name: string) => {
  writeKey(id, "NAME", name)
}

/** Sets where a printer is: BAMBU_HOST in its env file. */
export const writeHost = (id: string, host: string) => {
  writeKey(id, "BAMBU_HOST", host)
}
