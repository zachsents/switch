"""python3 -m unittest -q test_drive_host (its check): an upload naming a Mac Switch doesn't have, or a path that isn't
on it, is a refusal to the caller that lists the valid hosts; a transfer that really failed stays an error.

The regression: a caller passed mac "Mac" (Dec 16) and got "No app macos-Mac; there's ..." filed as the extension
failing, though the retry with a real host worked.
"""
import os
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault("SB_HOME", tempfile.mkdtemp(prefix="google-drive-"))

import drive  # noqa: E402
import sbmcp  # noqa: E402
import switch_core  # noqa: E402


class Ctx:
    def progress(self, *_):
        pass


def receive(error):
    with mock.patch.object(switch_core, "call", return_value=error), tempfile.TemporaryDirectory() as work:
        return drive.receive({"path": "~/x.step", "mac": "Mac"}, work, Ctx())


def bad(text):
    return {"isError": True, "content": [{"type": "text", "text": text}]}


class UnknownHost(unittest.TestCase):
    def test_unknown_host_is_a_refusal_naming_the_valid_ones(self):
        with self.assertRaises(sbmcp.Refused) as r:
            receive(bad("No app macos-Mac; there's macos-mini-1, macos-air-2"))
        self.assertIn("mini-1, air-2", str(r.exception))
        self.assertIn("'Mac'", str(r.exception))

    def test_unknown_host_without_a_list_is_still_a_refusal(self):
        with self.assertRaises(sbmcp.Refused):
            receive(bad("No app macos-Mac"))

    def test_missing_file_on_the_mac_is_a_refusal(self):
        out = {"structuredContent": {"code": 2, "stderr": "no file /Users/z/x.step"}}
        with self.assertRaises(sbmcp.Refused) as r:
            receive(out)
        self.assertIn("no such file", str(r.exception))

    def test_a_real_transfer_failure_stays_an_error(self):
        out = {"structuredContent": {"code": 22, "stderr": "curl: (22) 500"}}
        with self.assertRaises(ValueError) as r:
            receive(out)
        self.assertNotIsInstance(r.exception, sbmcp.Refused)


if __name__ == "__main__":
    unittest.main()
