"""An app macOS has paused. A Mac that runs out of memory pauses its apps, and with nobody there to
resume one it stays so: an AppleScript to it gives up after a while, but what it asked (a text sent)
waits there and is done whenever the app runs again, so asked again, it's done twice. The browser
extension's paused.ts says more of how macOS does it."""
import ctypes
import os
import signal
import subprocess

BSD_INFO = 3
"""proc_pidinfo's PROC_PIDTBSDINFO (sys/proc_info.h): a struct proc_bsdinfo, its flags first."""
BSD_INFO_WORDS = 34
STARVED = 0x1000
"""Its PROC_FLAG_PA_SUSP: paused as memory ran out. It stays set once the app is resumed."""
TASK_INFO = 20
"""task_info's MACH_TASK_BASIC_INFO (mach/task_info.h): how often it's suspended is its last word."""
TASK_INFO_WORDS = 12


def state_of(pid):
    """Whether macOS paused a process as memory ran out, and how often it's suspended now; None when
    it's gone, or isn't this user's."""
    mac = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
    bsd = (ctypes.c_uint32 * BSD_INFO_WORDS)()
    if mac.proc_pidinfo(pid, BSD_INFO, ctypes.c_uint64(0), bsd, ctypes.sizeof(bsd)) != ctypes.sizeof(bsd):
        return None
    task, words = ctypes.c_uint32(), ctypes.c_uint32(TASK_INFO_WORDS)
    if mac.task_name_for_pid(mac.mach_task_self(), pid, ctypes.byref(task)):
        return None
    info = (ctypes.c_int32 * TASK_INFO_WORDS)()
    failed = mac.task_info(task, TASK_INFO, info, ctypes.byref(words))
    mac.mach_port_deallocate(mac.mach_task_self(), task)
    return None if failed else (bool(bsd[0] & STARVED), info[-1])


def is_paused(pid):
    """One paused by hand (SIGSTOP), or by another program, was meant to be: that isn't it."""
    starved, suspends = state_of(pid) or (False, 0)
    return starved and suspends > 0


def resume(app):
    """Resumes an app macOS has paused, where it was. Whether it can be asked anything now."""
    found = subprocess.run(["pgrep", "-x", app], capture_output=True, text=True).stdout.split()
    held = [int(pid) for pid in found if is_paused(int(pid))]
    for pid in held:
        os.kill(pid, signal.SIGCONT)
    return not any(is_paused(pid) for pid in held)
