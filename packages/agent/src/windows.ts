// What the core needs of Windows that Bun and Node don't give: the process table (pid, parent,
// start, command line), a file held for as long as the process lives, job objects (what a script's
// run starts stays in its job, so it's known and stopped whole, as a process group and its mark are
// on macOS and Linux), DPAPI (the Keychain's counterpart for secrets at rest) and the POSIX shell
// Git for Windows carries. Through kernel32, ntdll and crypt32 (bun:ffi), loaded on first use: only
// ever called on Windows.
import { existsSync } from "node:fs"
import path from "node:path"
import { dlopen, FFIType, ptr } from "bun:ffi"

const { ptr: P, u32, i32, u64, bool } = FFIType

// Handles and addresses the system gives are passed back as u64 (`bigint` here); buffers this
// makes, as pointers to them.
const kernel32 = () =>
  dlopen("kernel32.dll", {
    CreateFileW: { args: [P, u32, u32, P, u32, u32, P], returns: u64 },
    CloseHandle: { args: [u64], returns: bool },
    CreateToolhelp32Snapshot: { args: [u32, u32], returns: u64 },
    Process32FirstW: { args: [u64, P], returns: bool },
    Process32NextW: { args: [u64, P], returns: bool },
    OpenProcess: { args: [u32, bool, u32], returns: u64 },
    GetProcessTimes: { args: [u64, P, P, P, P], returns: bool },
    TerminateProcess: { args: [u64, u32], returns: bool },
    CreateJobObjectW: { args: [P, P], returns: u64 },
    OpenJobObjectW: { args: [u32, bool, P], returns: u64 },
    AssignProcessToJobObject: { args: [u64, u64], returns: bool },
    TerminateJobObject: { args: [u64, u32], returns: bool },
    QueryInformationJobObject: { args: [u64, i32, P, u32, P], returns: bool },
    LocalFree: { args: [u64], returns: u64 },
    RtlMoveMemory: { args: [P, u64, u64], returns: FFIType.void },
    WriteFile: { args: [u64, P, u32, P, P], returns: bool },
    DuplicateHandle: { args: [u64, u64, u64, P, u32, bool, u32], returns: bool },
  })
const ntdll = () =>
  dlopen("ntdll.dll", {
    NtQueryInformationProcess: { args: [u64, i32, P, u32, P], returns: i32 },
  })
const crypt32 = () =>
  dlopen("crypt32.dll", {
    CryptProtectData: { args: [P, P, P, P, P, u32, P], returns: bool },
    CryptUnprotectData: { args: [P, P, P, P, P, u32, P], returns: bool },
  })

type Lib<F extends () => { symbols: unknown }> = ReturnType<F>["symbols"]
let k: Lib<typeof kernel32> | null = null
let nt: Lib<typeof ntdll> | null = null
let c32: Lib<typeof crypt32> | null = null
const K = () => (k ??= kernel32().symbols)
const NT = () => (nt ??= ntdll().symbols)
const C = () => (c32 ??= crypt32().symbols)

/** A string as Windows takes it: UTF-16, ended by a nul. */
const wide = (s: string) => Buffer.from(`${s}\0`, "utf16le")
/** The largest u64: INVALID_HANDLE_VALUE, and GetCurrentProcess()'s pseudo handle. */
const ALL_ONES = 0xff_ff_ff_ff_ff_ff_ff_ffn
/** A handle a call gave, or null for none (NULL, INVALID_HANDLE_VALUE). */
const handle = (h: number | bigint): bigint | null => {
  const v = BigInt(h)
  return v === 0n || v === ALL_ONES ? null : v
}

/** `length` bytes at `address`, copied. */
const copyFrom = (address: bigint, length: number) => {
  const out = Buffer.alloc(length)
  if (length > 0) {
    K().RtlMoveMemory(ptr(out), address, BigInt(length))
  }
  return out
}

/** GENERIC_READ and GENERIC_WRITE. */
const READ_WRITE = 0xc0_00_00_00
const OPEN_ALWAYS = 4
const FILE_ATTRIBUTE_NORMAL = 0x80
const TH32CS_SNAPPROCESS = 0x2
const PROCESS_TERMINATE = 0x1
/** PROCESS_SET_QUOTA, PROCESS_TERMINATE and PROCESS_DUP_HANDLE: to put a process in a job. */
const PROCESS_JOIN = 0x1_41
const DUPLICATE_SAME_ACCESS = 0x2
const PROCESS_QUERY_LIMITED_INFORMATION = 0x10_00
const JOB_OBJECT_QUERY = 0x4
const JOB_OBJECT_TERMINATE = 0x8
/** JOBOBJECTINFOCLASS's JobObjectBasicProcessIdList. */
const JOB_PIDS = 3
/** PROCESSINFOCLASS's ProcessCommandLineInformation (Windows 8.1 on). */
const COMMAND_LINE = 60
const CRYPTPROTECT_UI_FORBIDDEN = 0x1

/** Handles held for the process's life: the kernel closes them as it ends. */
const held: bigint[] = []

/**
 * Opens `file` (made when missing) shared with no one, and holds it till this process ends: false
 * while another process holds it. Not inherited by what this process starts.
 */
export const holdFile = (file: string) => {
  const h = handle(
    K().CreateFileW(ptr(wide(file)), READ_WRITE, 0, null, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, null),
  )
  if (h === null) {
    return false
  }
  held.push(h)
  return true
}

/**
 * Opens `file` (made when missing) shared with no one: its release, or null while another process
 * holds it. A crash lets it go with the process.
 */
export const lockFile = (file: string) => {
  const h = handle(
    K().CreateFileW(ptr(wide(file)), READ_WRITE, 0, null, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, null),
  )
  return h === null
    ? null
    : () => {
        K().CloseHandle(h)
      }
}

/** A process as the table has it: its parent, when it started (a FILETIME), and its program. */
export interface Row {
  readonly ppid: number
  readonly started: string
  readonly name: string
}

/** When `pid` started, as a FILETIME's number; "" when it's gone or not this user's to read. */
export const startedAt = (pid: number) => {
  const h = handle(K().OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid))
  if (h === null) {
    return ""
  }
  try {
    const times = new BigUint64Array(4)
    return K().GetProcessTimes(h, ptr(times), ptr(times, 8), ptr(times, 16), ptr(times, 24))
      ? String(times[0])
      : ""
  } finally {
    K().CloseHandle(h)
  }
}

/** PROCESSENTRY32W, x64: its size, and where its pid, parent and program's name are. */
const ENTRY = 568
const ENTRY_PID = 8
const ENTRY_PARENT = 32
const ENTRY_NAME = 44

/** Every process: by pid, its parent, start and program. */
export const processTable = () => {
  const out = new Map<number, Row>()
  const snap = handle(K().CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0))
  if (snap === null) {
    return out
  }
  try {
    const entry = Buffer.alloc(ENTRY)
    entry.writeUInt32LE(ENTRY, 0)
    let more = K().Process32FirstW(snap, ptr(entry))
    while (more) {
      const pid = entry.readUInt32LE(ENTRY_PID)
      const name = entry.subarray(ENTRY_NAME, ENTRY_NAME + 520).toString("utf16le")
      out.set(pid, {
        ppid: entry.readUInt32LE(ENTRY_PARENT),
        started: pid === 0 ? "" : startedAt(pid),
        name: name.slice(0, Math.max(0, name.indexOf("\0"))),
      })
      more = K().Process32NextW(snap, ptr(entry))
    }
  } finally {
    K().CloseHandle(snap)
  }
  return out
}

/** `pid`'s command line, or "" when it's gone or not this user's to read. */
export const commandLine = (pid: number) => {
  const h = handle(K().OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid))
  if (h === null) {
    return ""
  }
  try {
    const buf = Buffer.alloc(65_536)
    const size = new Uint32Array(1)
    if (NT().NtQueryInformationProcess(h, COMMAND_LINE, ptr(buf), buf.length, ptr(size)) !== 0) {
      return ""
    }
    // A UNICODE_STRING: its length in bytes, then (at 8) where its characters are.
    const chars = buf.readBigUInt64LE(8)
    return chars === 0n ? "" : copyFrom(chars, buf.readUInt16LE(0)).toString("utf16le")
  } finally {
    K().CloseHandle(h)
  }
}

/** Ends `pid` at once; false when it couldn't (gone, or not this user's). */
export const terminate = (pid: number) => {
  const h = handle(K().OpenProcess(PROCESS_TERMINATE, false, pid))
  if (h === null) {
    return false
  }
  try {
    return K().TerminateProcess(h, 1)
  } finally {
    K().CloseHandle(h)
  }
}

/**
 * `pid` put in the job named `name` (made when missing): all it starts from then on is in it too.
 * A name lasts only while a handle to it is open, so `pid` is given one, inheritable: what it
 * starts holds it too, and the job is found by name while anything of the run lives.
 */
export const intoJob = (name: string, pid: number) => {
  const job = handle(K().CreateJobObjectW(null, ptr(wide(name))))
  if (job === null) {
    return false
  }
  try {
    const h = handle(K().OpenProcess(PROCESS_JOIN, false, pid))
    if (h === null) {
      return false
    }
    try {
      const into = new BigUint64Array(1)
      return (
        K().AssignProcessToJobObject(job, h) &&
        K().DuplicateHandle(ALL_ONES, job, h, ptr(into), 0, true, DUPLICATE_SAME_ACCESS)
      )
    } finally {
      K().CloseHandle(h)
    }
  } finally {
    K().CloseHandle(job)
  }
}

const openJob = (name: string, access: number) =>
  handle(K().OpenJobObjectW(access, false, ptr(wide(name))))

/** The pids in the job named `name`: none when there's no such job (nothing of it runs). */
export const jobPids = (name: string): number[] => {
  const job = openJob(name, JOB_OBJECT_QUERY)
  if (job === null) {
    return []
  }
  try {
    // JOBOBJECT_BASIC_PROCESS_ID_LIST: how many it holds, how many listed, then each (a ULONG_PTR).
    const room = 4096
    const list = new BigUint64Array(1 + room)
    if (!K().QueryInformationJobObject(job, JOB_PIDS, ptr(list), list.byteLength, null)) {
      return []
    }
    const listed = new Uint32Array(list.buffer, 4, 1)[0] ?? 0
    return [...list.subarray(1, 1 + Math.min(listed, room))].map(Number)
  } finally {
    K().CloseHandle(job)
  }
}

/** Ends everything in the job named `name`. */
export const endJob = (name: string) => {
  const job = openJob(name, JOB_OBJECT_TERMINATE)
  if (job === null) {
    return
  }
  try {
    K().TerminateJobObject(job, 1)
  } finally {
    K().CloseHandle(job)
  }
}

/**
 * `text` down the pipe a child's extra stdio slot gave (Bun answers the slot with the pipe's handle
 * on Windows, not a descriptor), then the pipe closed: the child reads it on that fd and its end.
 */
export const writeAndClose = (pipe: number, text: string) => {
  const bytes = Buffer.from(text, "utf-8")
  const wrote = new Uint32Array(1)
  const ok = K().WriteFile(BigInt(pipe), ptr(bytes), bytes.length, ptr(wrote), null)
  K().CloseHandle(BigInt(pipe))
  if (!ok || wrote[0] !== bytes.length) {
    throw new Error("Can't hand the child its secret")
  }
}

/** A DATA_BLOB (its size, then where its bytes are) over `bytes`. */
const blobOf = (bytes: Uint8Array) => {
  const blob = Buffer.alloc(16)
  blob.writeUInt32LE(bytes.length, 0)
  blob.writeBigUInt64LE(bytes.length === 0 ? 0n : BigInt(ptr(bytes)), 8)
  return blob
}

const crypt = (bytes: Uint8Array, seal: boolean) => {
  const input = blobOf(bytes)
  const output = Buffer.alloc(16)
  const f = seal ? C().CryptProtectData : C().CryptUnprotectData
  if (!f(ptr(input), null, null, null, null, CRYPTPROTECT_UI_FORBIDDEN, ptr(output))) {
    return null
  }
  const at = output.readBigUInt64LE(8)
  // A copy: the system's buffer is freed below.
  const out = copyFrom(at, output.readUInt32LE(0))
  K().LocalFree(at)
  return out
}

/** `text` sealed to this Windows user (DPAPI): only they, on this machine, open it again. */
export const seal = (text: string) => {
  const out = crypt(Buffer.from(text, "utf-8"), true)
  if (out === null) {
    throw new Error("Can't seal the secret")
  }
  return out
}

/** What `seal` sealed, or null when it won't open (another user's, another machine's, damaged). */
export const unseal = (sealed: Uint8Array) => crypt(sealed, false)?.toString("utf-8") ?? null

/** Git for Windows' folder: by `git` on PATH, else where its installers put it. */
const gitRoot = () => {
  const git = Bun.which("git")
  const fromPath = git === null ? [] : [path.resolve(path.dirname(git), "..")]
  const local = process.env.LOCALAPPDATA ?? ""
  const programs = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(
    (p): p is string => p !== undefined,
  )
  return [
    ...fromPath,
    ...(local === "" ? [] : [path.join(local, "Programs", "Git")]),
    ...programs.map((p) => path.join(p, "Git")),
  ].find((root) => existsSync(path.join(root, "usr", "bin", "sh.exe")))
}

/** Git for Windows' sh, the POSIX shell scripts and backups run under; null when it's not in. */
export const posixShell = () => {
  const root = gitRoot()
  return root === undefined ? null : path.join(root, "usr", "bin", "sh.exe")
}

/** Git for Windows' POSIX tools (sh, cp, tar, flock), for a child's PATH; null when it's not in. */
export const posixBin = () => {
  const root = gitRoot()
  return root === undefined ? null : path.join(root, "usr", "bin")
}
