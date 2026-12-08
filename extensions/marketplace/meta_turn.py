"""One turn at a time at Meta (Facebook and Instagram) for every background look on this Mac, across extensions.

Meta flags automation, and the Marketplace and Instagram senses both drive it in the same browser, so their looks share
one cross-process lock (an flock on ~/.switch/meta-turn.lock) and keep a random gap after the last time anything here
touched either site (~/.switch/meta-touched, written around every call to it, background or asked for). The same file is copied in
each extension that drives Meta; keep the copies identical.
"""
import fcntl
import os
import random
import threading
import time
from contextlib import contextmanager

DIR = os.path.expanduser("~/.switch")
LOCK = os.path.join(DIR, "meta-turn.lock")
TOUCHED = os.path.join(DIR, "meta-touched")
_threads = threading.Lock()


def last():
    """When anything here last touched Meta (epoch seconds), 0 if never."""
    try:
        with open(TOUCHED, encoding="utf-8") as f:
            return float(f.read().strip() or 0)
    except (OSError, ValueError):
        return 0.0


def touched():
    """Records a touch now, so every background look keeps its distance from it."""
    os.makedirs(DIR, exist_ok=True)
    tmp = f"{TOUCHED}.{os.getpid()}.{threading.get_ident()}"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(str(max(time.time(), last())))
    os.replace(tmp, TOUCHED)


@contextmanager
def turn(gap):
    """A background look's turn: alone among every extension's looks, `gap` seconds (at random within it) after the last touch."""
    os.makedirs(DIR, exist_ok=True)
    with _threads, open(LOCK, "a+", encoding="utf-8") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            wait = random.uniform(*gap)
            # A touch asked for while this waits (a send) moves the end on; bounded by those touches.
            left = last() + wait - time.time()
            while left > 0:
                time.sleep(left)
                left = last() + wait - time.time()
            yield
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)
