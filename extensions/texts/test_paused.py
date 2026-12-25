"""python3 -m unittest -q test_paused (its check): Messages paused by macOS is resumed before it's asked
to send, and asked nothing while it stays paused. Dec 25: it had been, unnoticed, and an AppleScript to
it timed out. A process stopped with SIGSTOP stands in for it: macOS counts it suspended just the same,
only not for want of memory."""
import os
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault("SB_HOME", tempfile.mkdtemp(prefix="texts-paused-"))

import main  # noqa: E402
import paused  # noqa: E402


def stopped(pid):
    return paused.state_of(pid)[1] > 0


class Paused(unittest.TestCase):
    def setUp(self):
        self.app = subprocess.Popen(["sleep", "60"])
        self.asked = []
        found = mock.Mock(stdout=f"{self.app.pid}\n")

        def run(command, **kwargs):
            if command[0] == "pgrep":
                return found
            self.asked.append((command[0], stopped(self.app.pid)))
            return mock.Mock(returncode=0, stdout="sent", stderr="")

        for patch in (mock.patch.object(subprocess, "run", run), mock.patch.object(paused, "is_paused", stopped)):
            patch.start()
            self.addCleanup(patch.stop)

    def tearDown(self):
        self.app.kill()
        self.app.wait()

    def test_macos_says_it_is_stopped_and_not_for_want_of_memory(self):
        self.assertEqual(paused.state_of(self.app.pid), (False, 0))
        self.app.send_signal(signal.SIGSTOP)
        self.assertEqual(paused.state_of(self.app.pid), (False, 1))
        mock.patch.stopall()
        self.assertFalse(paused.is_paused(self.app.pid))

    def test_it_is_resumed_then_asked(self):
        self.app.send_signal(signal.SIGSTOP)
        self.assertEqual(main.osascript("", []), (0, "sent", ""))
        self.assertEqual(self.asked, [("osascript", False)])

    def test_it_is_asked_nothing_while_it_stays_paused(self):
        self.app.send_signal(signal.SIGSTOP)
        with mock.patch.object(os, "kill"):
            code, _, why = main.osascript("", [])
        self.assertEqual((code, why), (1, "macOS has Messages paused: this Mac is out of memory"))
        self.assertEqual(self.asked, [])


if __name__ == "__main__":
    unittest.main()
