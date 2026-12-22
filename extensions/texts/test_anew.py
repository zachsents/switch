"""python3 -m unittest -q test_anew (its check): a chat.db is read from its latest rows again only when
it's a new file (born after the one the cursor was read from). The same file showing fewer rows than
already read (cut off from its log, read part-way, unreadable) is a failure, and nothing is recorded
again: no old texts replayed as new.
"""
import os
import sqlite3
import sys
import tempfile
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault("SB_HOME", tempfile.mkdtemp(prefix="texts-anew-"))
DIR = tempfile.mkdtemp(prefix="texts-db-")
os.environ["TEXTS_DB"] = os.path.join(DIR, "chat.db")

import main  # noqa: E402


def make_db(rows):
    if os.path.exists(main.DB):
        os.remove(main.DB)
    con = sqlite3.connect(main.DB)
    con.execute("CREATE TABLE message (ROWID INTEGER PRIMARY KEY)")
    con.executemany("INSERT INTO message (ROWID) VALUES (?)", [(r,) for r in range(1, rows + 1)])
    con.commit()
    con.close()


class Anew(unittest.TestCase):
    def setUp(self):
        main.seen.clear()
        main.seen.update({"rowid": None, "unread": {}, "read_at": 0, "skipped": {}, "chats_again": True})
        main.retried["done"] = True
        self.read_from = []

        class Con:
            def __init__(con):
                con.real = sqlite3.connect(main.DB)

            def execute(con, sql, args=()):
                if sql.startswith("SELECT max(ROWID)"):
                    return con.real.execute(sql)
                self.read_from.append(args[0] if args else None)
                return con.real.execute("SELECT 1 WHERE 0")

            def close(con):
                con.real.close()

        patches = [mock.patch.object(main, "connect", Con), mock.patch.object(main, "save_seen", lambda: None),
                   mock.patch.object(main.app, "log", lambda *_: None)]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def test_same_file_fewer_rows_is_a_failure_not_a_replay(self):
        make_db(500)
        main.seen.update({"rowid": 412828, "db_born": main.db_born()})
        with self.assertRaises(main.ChatDbBehind):
            main.messages_once()
        self.assertEqual(main.seen["rowid"], 412828)
        self.assertEqual(self.read_from, [])

    def test_unknown_birth_is_not_made_anew(self):
        make_db(8)
        main.seen.update({"rowid": 412828})
        with self.assertRaises(main.ChatDbBehind):
            main.messages_once()
        self.assertEqual(main.seen["rowid"], 412828)

    def test_a_new_file_reads_its_latest_rows(self):
        make_db(8)
        main.seen.update({"rowid": 412828, "db_born": main.db_born() - 3600, "unread": {"g": 412000}})
        main.messages_once()
        self.assertEqual(main.seen["rowid"], 0)
        self.assertEqual(main.seen["unread"], {})
        self.assertEqual(main.seen["db_born"], main.db_born())

    def test_first_run_records_the_birth(self):
        make_db(100)
        main.messages_once()
        self.assertEqual(main.seen["rowid"], 100 - main.BACKFILL)
        self.assertEqual(main.seen["db_born"], main.db_born())

    def test_caught_up_cursor_is_untouched(self):
        make_db(712)
        main.seen.update({"rowid": 712, "db_born": main.db_born()})
        main.messages_once()
        self.assertEqual(main.seen["rowid"], 712)


if __name__ == "__main__":
    unittest.main()
