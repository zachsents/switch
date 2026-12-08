# Blocks until a process ends (or the extension that started this does), then exits 0: the
# kernel's own word of it, kqueue's EVFILT_PROC on a Mac and a pidfd on Linux, never a look on a
# clock. Exits 0 at once when the process is gone already, 2 when it can't watch it.
import os
import select
import sys

pid = int(sys.argv[1])
parent = os.getppid()

try:
    if sys.platform == "darwin":
        kq = select.kqueue()
        try:
            kq.control(
                [
                    select.kevent(
                        pid,
                        select.KQ_FILTER_PROC,
                        select.KQ_EV_ADD | select.KQ_EV_ONESHOT,
                        select.KQ_NOTE_EXIT,
                    )
                ],
                0,
            )
        except ProcessLookupError:
            sys.exit(0)
        kq.control(
            [
                select.kevent(
                    parent,
                    select.KQ_FILTER_PROC,
                    select.KQ_EV_ADD | select.KQ_EV_ONESHOT,
                    select.KQ_NOTE_EXIT,
                )
            ],
            0,
        )
        kq.control(None, 1)
    else:
        try:
            fd = os.pidfd_open(pid)
        except ProcessLookupError:
            sys.exit(0)
        select.select([fd, os.pidfd_open(parent)], [], [])
except ProcessLookupError:
    sys.exit(0)
except OSError as error:
    print(f"can't watch {pid}: {error}", file=sys.stderr)
    sys.exit(2)
