// An app macOS has paused. A Mac that runs out of swap pauses its apps, the one with the most memory
// swapped out first, and asks the person at it which to go on with ("Your system has run out of
// application memory"). With nobody there to answer, one stays paused, even once there's memory
// again: it's still there, its connections open, and it answers nothing. `ps` shows it asleep like
// any other; only its own record says so. SIGCONT does what that dialog's Resume does: it goes on
// where it was, and nothing in it is lost.
import { dlopen, FFIType, ptr } from "bun:ffi"

/** proc_pidinfo's PROC_PIDTBSDINFO (sys/proc_info.h): a `struct proc_bsdinfo`, its flags first. */
const BSD_INFO = 3
const BSD_INFO_BYTES = 136
/** Its PROC_FLAG_PA_SUSP: paused as memory ran out. It stays set once the app is resumed. */
const STARVED = 0x10_00
/** task_info's MACH_TASK_BASIC_INFO (mach/task_info.h), 12 words: how often it's suspended, last. */
const TASK_INFO = 20
const TASK_INFO_WORDS = 12

const open = () =>
  dlopen("/usr/lib/libSystem.B.dylib", {
    proc_pidinfo: {
      args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
      returns: FFIType.i32,
    },
    mach_task_self: { args: [], returns: FFIType.u32 },
    task_name_for_pid: {
      args: [FFIType.u32, FFIType.i32, FFIType.ptr],
      returns: FFIType.i32,
    },
    task_info: {
      args: [FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    mach_port_deallocate: { args: [FFIType.u32, FFIType.u32], returns: FFIType.i32 },
  })
let lib: ReturnType<typeof open> | null = null

const bsd = new Uint32Array(BSD_INFO_BYTES / 4)
const task = new Uint32Array(1)
const info = new Int32Array(TASK_INFO_WORDS)
const words = new Uint32Array(1)

/** What macOS has on one of the user's processes; null when it's gone, or isn't theirs. */
export const stateOf = (pid: number): { starved: boolean; suspends: number } | null => {
  if (process.platform !== "darwin") {
    return null
  }
  lib ??= open()
  const mac = lib.symbols
  if (mac.proc_pidinfo(pid, BSD_INFO, 0, ptr(bsd), BSD_INFO_BYTES) !== BSD_INFO_BYTES) {
    return null
  }
  const self = mac.mach_task_self()
  if (mac.task_name_for_pid(self, pid, ptr(task)) !== 0) {
    return null
  }
  const [name = 0] = task
  words[0] = TASK_INFO_WORDS
  const failed = mac.task_info(name, TASK_INFO, ptr(info), ptr(words))
  mac.mach_port_deallocate(self, name)
  return failed === 0
    ? { starved: ((bsd[0] ?? 0) & STARVED) !== 0, suspends: info.at(-1) ?? 0 }
    : null
}

/**
 * Whether macOS has a process paused for want of memory. One paused by hand (SIGSTOP), or by another
 * program, was meant to be.
 */
export const isPaused = (pid: number): boolean => {
  const state = stateOf(pid)
  return state !== null && state.starved && state.suspends > 0
}

/** Resumes a paused process where it was. Whether it runs now. */
export const resume = (pid: number): boolean => {
  try {
    process.kill(pid, "SIGCONT")
  } catch {
    return false
  }
  return !isPaused(pid)
}
