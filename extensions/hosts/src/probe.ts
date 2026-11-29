// What a machine is and how it's doing, read on the machine itself (Linux or macOS), in one look:
// what the ad hoc probes over ssh used to gather (os-release, uptime, free, df, cpuinfo, a sudo check,
// ~/.switch). Each part that can't be read is null, never a failed look.
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs"
import { arch, cpus, homedir, hostname, loadavg, release, totalmem, uptime } from "node:os"
import path from "node:path"

const GB = 1024 ** 3

/** A command's output, or null when it fails or takes past `ms`. */
export const run = (argv: readonly string[], ms = 5000): string | null => {
  try {
    const p = Bun.spawnSync([...argv], { stdout: "pipe", stderr: "ignore", timeout: ms })
    return p.exitCode === 0 ? p.stdout.toString() : null
  } catch {
    return null
  }
}

/** Whether a command succeeds, within `ms`. */
const succeeds = (argv: readonly string[], ms = 5000) => {
  try {
    return (
      Bun.spawnSync([...argv], { stdout: "ignore", stderr: "ignore", timeout: ms }).exitCode === 0
    )
  } catch {
    return false
  }
}

const text = (file: string) => {
  try {
    return readFileSync(file, "utf-8")
  } catch {
    return null
  }
}

const round = (n: number, places = 1) => Math.round(n * 10 ** places) / 10 ** places
const gb = (bytes: number) => round(bytes / GB)

const LINUX = process.platform === "linux"

const osName = () => {
  if (LINUX) {
    const pretty = /^PRETTY_NAME="?(?<name>[^"\n]*)"?$/mu.exec(text("/etc/os-release") ?? "")
    return pretty?.groups?.name ?? "Linux"
  }
  const version = run(["sw_vers", "-productVersion"])?.trim()
  return version === undefined ? "macOS" : `macOS ${version}`
}

interface Memory {
  readonly totalGb: number
  readonly usedGb: number
  readonly availableGb: number
  readonly usedPct: number
}
interface Swap {
  readonly totalGb: number
  readonly usedGb: number
}

const meminfo = () => {
  const info = text("/proc/meminfo") ?? ""
  const kb = (key: string) =>
    Number(new RegExp(`^${key}:\\s+(?<kb>\\d+)`, "mu").exec(info)?.groups?.kb ?? "0") * 1024
  return {
    total: kb("MemTotal"),
    available: kb("MemAvailable"),
    swapTotal: kb("SwapTotal"),
    swapFree: kb("SwapFree"),
  }
}

/** What macOS could hand out now: free, inactive, speculative and purgeable pages. */
const macAvailable = () => {
  const out = run(["vm_stat"])
  if (out === null) {
    return null
  }
  const page = Number(/page size of (?<n>\d+)/u.exec(out)?.groups?.n ?? "16384")
  const pages = (key: string) =>
    Number(new RegExp(`^${key}:\\s+(?<n>\\d+)`, "mu").exec(out)?.groups?.n ?? "0")
  return (
    (pages("Pages free") +
      pages("Pages inactive") +
      pages("Pages speculative") +
      pages("Pages purgeable")) *
    page
  )
}

const memory = (): Memory | null => {
  const total = LINUX ? meminfo().total : totalmem()
  const available = LINUX ? meminfo().available : macAvailable()
  if (available === null || total === 0) {
    return null
  }
  return {
    totalGb: gb(total),
    usedGb: gb(total - available),
    availableGb: gb(available),
    usedPct: Math.round(((total - available) / total) * 100),
  }
}

const MB_OR_GB = /(?<n>[\d.]+)(?<unit>[MG])/u
const sized = (s: string | undefined) => {
  const m = MB_OR_GB.exec(s ?? "")
  const n = Number(m?.groups?.n ?? "0")
  return m?.groups?.unit === "G" ? n * GB : n * 1024 ** 2
}

const swap = (): Swap | null => {
  if (LINUX) {
    const m = meminfo()
    return { totalGb: gb(m.swapTotal), usedGb: gb(m.swapTotal - m.swapFree) }
  }
  // "total = 2048.00M  used = 1093.25M  free = 954.75M  (encrypted)"
  const out = run(["sysctl", "-n", "vm.swapusage"])
  if (out === null) {
    return null
  }
  return {
    totalGb: gb(sized(/total = (?<v>\S+)/u.exec(out)?.groups?.v)),
    usedGb: gb(sized(/used = (?<v>\S+)/u.exec(out)?.groups?.v)),
  }
}

interface Disk {
  readonly mount: string
  readonly sizeGb: number
  readonly freeGb: number
  readonly usedPct: number
}

/** The disks home and the system are on, each once. */
const disks = (): Disk[] => {
  const out = run(["df", "-kP", "/", homedir()])
  if (out === null) {
    return []
  }
  const seen = new Set<string>()
  const found: Disk[] = []
  for (const line of out.trim().split("\n").slice(1)) {
    const [device, size, , free, , ...mount] = line.trim().split(/\s+/u)
    // A Mac's system and data volumes share one container: the same size and free space.
    const container = `${size}/${free}`
    if (device === undefined || seen.has(device) || seen.has(container)) {
      continue
    }
    seen.add(device).add(container)
    const total = Number(size) * 1024
    const avail = Number(free) * 1024
    found.push({
      mount: mount.join(" "),
      sizeGb: gb(total),
      freeGb: gb(avail),
      usedPct: total > 0 ? Math.round(((total - avail) / total) * 100) : 0,
    })
  }
  return found
}

const SWITCH = path.join(homedir(), ".switch")

/** Its Switch: the release it runs and the extensions in its folder. */
const switchOf = () => {
  if (!existsSync(SWITCH)) {
    return null
  }
  let current: string | null = null
  try {
    current = path.basename(readlinkSync(path.join(SWITCH, "current")))
  } catch {
    current = null
  }
  let extensions: string[] = []
  try {
    extensions = readdirSync(path.join(SWITCH, "extensions"), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .toSorted()
  } catch {
    extensions = []
  }
  return { release: current, extensions }
}

export const machineName = process.env.SWITCH_MACHINE ?? hostname().split(".")[0] ?? "machine"

const cores = cpus()

/** What the machine is: what changes only with an update. Read once. */
export const about = {
  machine: machineName,
  hostname: hostname(),
  os: osName(),
  kernel: release(),
  arch: arch(),
  cpu: cores[0]?.model.trim() ?? null,
  cores: cores.length,
  user: process.env.USER ?? null,
}

/** How it's doing now. */
export const vitals = () => {
  const [one = 0, five = 0, fifteen = 0] = loadavg()
  return {
    uptimeH: round(uptime() / 3600),
    load: [round(one, 2), round(five, 2), round(fifteen, 2)],
    loadPerCore: round(five / Math.max(1, cores.length), 2),
    memory: memory(),
    swap: swap(),
    disks: disks(),
    // `sudo -n` never asks: it succeeds only where no password is needed now.
    sudo: succeeds(["sudo", "-n", "true"], 3000) ? "passwordless" : "needs password",
    switch: switchOf(),
  }
}
