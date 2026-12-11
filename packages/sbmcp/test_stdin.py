"""A server's stdin is its keeper's alone: a child process it runs can't end it or take its requests.

On Dec 10 an extension stopped during calls (exit 0, nothing logged): the Convex CLI it ran (Node) inherited
its stdin, the keeper's pipe, and turned on O_NONBLOCK, which a pipe's readers share. The server's next read
with nothing waiting failed with EAGAIN, which Python's line iteration takes for the end of input, so it returned as
if its keeper were done. The child here does what Node does, on purpose, while the keeper keeps pinging."""

import os
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest
from pathlib import Path

import sbmcp

HERE = Path(__file__).resolve().parent

SERVER = textwrap.dedent('''
    import subprocess, sys
    import sbmcp

    app = sbmcp.Server("stdin-test")

    NONBLOCK = """
    import fcntl, os, stat, sys, time
    pipe = stat.S_ISFIFO(os.fstat(0).st_mode)
    fcntl.fcntl(0, fcntl.F_SETFL, fcntl.fcntl(0, fcntl.F_GETFL) | os.O_NONBLOCK)
    time.sleep(1.5)
    print("pipe" if pipe else "not a pipe")
    """

    @app.tool()
    def nonblock():
        "Runs a child that turns on O_NONBLOCK on the stdin it inherited, as Node does."
        return subprocess.run([sys.executable, "-c", NONBLOCK], capture_output=True, text=True, timeout=30).stdout.strip()

    @app.tool()
    def reads():
        "Runs a child that reads all of the stdin it inherited."
        return subprocess.run([sys.executable, "-c", "import sys; print(len(sys.stdin.read()))"],
                              capture_output=True, text=True, timeout=10).stdout.strip()

    app.run()
''')


class StdinTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.server = Path(self.dir.name) / "server.py"
        self.server.write_text(SERVER)
        env = {"PYTHONPATH": os.pathsep.join(p for p in (str(HERE), os.environ.get("PYTHONPATH")) if p)}
        self.mcp = sbmcp.Client([sys.executable, str(self.server)], env=env, timeout=30)

    def tearDown(self):
        self.mcp.close()
        self.dir.cleanup()

    def test_a_child_setting_nonblock_doesnt_end_the_server(self):
        stop, failed = threading.Event(), []

        def keeper_pings():
            # the keeper's requests keep coming while the child runs: each wakes the server's read again
            while not stop.is_set():
                try:
                    self.mcp.ping()
                except Exception as e:
                    failed.append(e)
                    return
                time.sleep(0.02)

        pinger = threading.Thread(target=keeper_pings, daemon=True)
        pinger.start()
        try:
            said = self.mcp.call("nonblock")
        finally:
            stop.set()
            pinger.join(10)
        self.assertEqual(failed, [])
        self.assertEqual(said, "not a pipe", "the child got the keeper's pipe as its stdin")
        self.mcp.ping()
        self.assertIsNone(self.mcp._process.poll(), "the server stopped")

    def test_a_child_reading_stdin_takes_nothing(self):
        self.assertEqual(self.mcp.call("reads"), "0")  # the end of an empty stdin at once, no request of the keeper's
        self.mcp.ping()


if __name__ == "__main__":
    unittest.main()
