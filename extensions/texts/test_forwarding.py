"""python3 -m unittest -q test_forwarding (its check): SMS/RCS silent while iMessage flows is a failure of
its own; a thread that is quiet anyway, or everything quiet together, is not.
"""
import os
import sqlite3
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault("SB_HOME", tempfile.mkdtemp(prefix="texts-fwd-"))
os.environ["TEXTS_DB"] = os.path.join(tempfile.mkdtemp(prefix="texts-db-"), "chat.db")

import main  # noqa: E402

NOW = 1_800_000_000.0
H = 3600


def db(rows):
    """rows: (service, hours ago)"""
    con = sqlite3.connect(":memory:")
    con.execute("CREATE TABLE message (ROWID INTEGER PRIMARY KEY, service TEXT, date INTEGER, item_type INTEGER)")
    for service, ago in rows:
        con.execute("INSERT INTO message (service, date, item_type) VALUES (?, ?, 0)",
                    (service, int((NOW - ago * H - main.APPLE_EPOCH) * 1e9)))
    return con


def steady(service, from_h, to_h, every=2):
    return [(service, h) for h in range(from_h + 1, to_h, every)]


class Forwarding(unittest.TestCase):
    def test_rcs_silent_while_imessage_flows(self):
        con = db([("RCS", 40 + h) for h in range(0, 300, 3)] + steady("iMessage", 0, 100))
        why = main.forwarding_silent(con, NOW)
        self.assertIn("stopped forwarding", why)
        self.assertIn("RCS", why)

    def test_everything_quiet_is_not_it(self):
        con = db([("RCS", 40 + h) for h in range(0, 300, 3)] + [("iMessage", 40 + h) for h in range(0, 300, 3)])
        self.assertIsNone(main.forwarding_silent(con, NOW))

    def test_sparse_sms_is_not_it(self):
        con = db([("SMS", 30 * 24), ("SMS", 31 * 24)] + steady("iMessage", 0, 100))
        self.assertIsNone(main.forwarding_silent(con, NOW))

    def test_recent_rcs_is_fine(self):
        con = db([("RCS", 2 + h) for h in range(0, 300, 3)] + steady("iMessage", 0, 100))
        self.assertIsNone(main.forwarding_silent(con, NOW))


if __name__ == "__main__":
    unittest.main()
