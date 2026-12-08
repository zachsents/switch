"""What wakes a box runner: a file written or moved into a watched folder (Linux inotify, through ctypes) or a
watched process ending (a pidfd). Standard library only (the box's python3). Off Linux, or without either, it
only waits out its timeout. The same file is in fea_box and cfd_box (each is packed to its box alone).
"""

import ctypes
import os
import select
import struct
import time

IN_CLOSE_WRITE = 0x8
IN_MOVED_TO = 0x80
IN_CREATE = 0x100
IN_DELETE = 0x200
IN_IGNORED = 0x8000
MASK = IN_CLOSE_WRITE | IN_MOVED_TO | IN_CREATE | IN_DELETE
HEAD = struct.calcsize("iIII")


class Changes:
    def __init__(self, ignore=()):
        """`ignore`: name prefixes the runner writes itself (its status.json), which mustn't wake it."""
        self.ignore = tuple(ignore)
        self.wds = {}
        self.paths = {}
        self.fd = -1
        try:
            libc = ctypes.CDLL(None, use_errno=True)
            self._add = libc.inotify_add_watch
            self._add.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_uint32]
            self.fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
        except (OSError, AttributeError):
            self.fd = -1

    def watch(self, folder):
        if self.fd < 0 or folder in self.wds or not os.path.isdir(folder):
            return
        wd = self._add(self.fd, os.fsencode(folder), MASK)
        if wd >= 0:
            self.wds[folder] = wd
            self.paths[wd] = folder

    def _drain(self):
        """True when what came in names something other than the runner's own files."""
        woke = False
        while True:
            try:
                buf = os.read(self.fd, 65536)
            except BlockingIOError:
                return woke
            if not buf:
                return woke
            i = 0
            while i + HEAD <= len(buf):
                wd, mask, _, size = struct.unpack_from("iIII", buf, i)
                name = buf[i + HEAD:i + HEAD + size].split(b"\0", 1)[0].decode(errors="replace")
                i += HEAD + size
                if mask & IN_IGNORED:  # its folder went: watched again once it's back
                    self.wds.pop(self.paths.pop(wd, None), None)
                    continue
                if not name.startswith(self.ignore):
                    woke = True

    def next(self, timeout, pids=()):
        """Returns once a watched folder changes or a watched pid ends (True), or at `timeout` seconds (False)."""
        fds = []
        for pid in pids:
            try:
                fds.append(os.pidfd_open(int(pid)))
            except (OSError, AttributeError, ValueError, TypeError):
                pass
        try:
            if self.fd < 0 and not fds:
                time.sleep(max(0.0, timeout))
                return False
            end = time.time() + max(0.0, timeout)
            while True:
                left = end - time.time()
                if left <= 0:
                    return False
                ready, _, _ = select.select(([self.fd] if self.fd >= 0 else []) + fds, [], [], left)
                if not ready:
                    return False
                if any(f in fds for f in ready) or self._drain():
                    return True
        finally:
            for f in fds:
                os.close(f)
