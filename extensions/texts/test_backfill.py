"""python3 -m unittest -q test_backfill (its check): old texts downloading onto this Mac from iCloud
Messages are not recorded as new events, held history or not; a live, delayed, offline-arrived or
ambiguous message always is.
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
os.environ.setdefault("SB_HOME", tempfile.mkdtemp(prefix="texts-backfill-"))
DIR = tempfile.mkdtemp(prefix="texts-bf-db-")
os.environ["TEXTS_DB"] = os.path.join(DIR, "chat.db")

import main  # noqa: E402

DAY = 86400 * 10**9
NOW = time.time()
NOW_NS = int((NOW - main.APPLE_EPOCH) * 1e9)
OLD = NOW_NS - 400 * DAY


def build(rows, extra_columns=True):
    """rows: (rowid, date, ck_sync_state, has_record_id)."""
    if os.path.exists(main.DB):
        os.remove(main.DB)
    con = sqlite3.connect(main.DB)
    cols = ("ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB, service TEXT, is_from_me INT, is_sent INT, "
            "is_delivered INT, is_read INT, error INT, date INT, date_delivered INT, date_read INT, cache_has_attachments INT, "
            "item_type INT, associated_message_type INT, handle_id INT")
    if extra_columns:
        cols += ", ck_sync_state INT, ck_record_id TEXT"
    con.execute(f"CREATE TABLE message ({cols})")
    con.execute("CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT)")
    con.execute("CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT)")
    con.execute("CREATE TABLE chat_message_join (chat_id INT, message_id INT)")
    for rowid, date, state, rec in rows:
        values = [rowid, f"G{rowid}", "x", None, "iMessage", 0, 0, 0, 1, 0, date, 0, 0, 0, 0, 0, None]
        if extra_columns:
            values += [state, f"R{rowid}" if rec else None]
        con.execute(f"INSERT INTO message VALUES ({','.join('?' * len(values))})", values)
    con.commit()
    con.close()


class Backfill(unittest.TestCase):
    def setUp(self):
        main.seen.clear()
        main.seen.update({"rowid": 0, "unread": {}, "read_at": 0, "skipped": {}, "db_born": main.db_born(), "chats_again": True})
        main.retried["done"] = True
        self.recorded, self.audits = [], []
        self.held = False
        patches = [mock.patch.object(main, "emit_message", lambda con, row: self.recorded.append(row["rowid"]) or True),
                   mock.patch.object(main, "save_seen", lambda: None),
                   mock.patch.object(main, "history_allowed", lambda now: not self.held),
                   mock.patch.object(main.app, "log", lambda *_: None),
                   mock.patch.object(main.app, "emit", self.emit)]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def emit(self, kind, body, **kw):
        # As the real app does: an event not declared with event() is refused, and stops the sense.
        self.assertIn(kind, main.app._events, f"{kind!r} is emitted but never declared")
        self.audits.append((kind, body, kw))

    def run_once(self):
        main.messages_once(now=NOW)

    def skipped(self):
        return sorted(r for _, b, _ in self.audits for r in range(b["facts"]["from_rowid"], b["facts"]["to_rowid"] + 1)
                      if b["facts"]["decision"] == "skipped")

    def test_downloaded_run_is_skipped_live_and_delayed_are_recorded(self):
        build([(1, NOW_NS - 3600 * 10**9, 1, True),          # recent live, synced
               (2, NOW_NS - 60 * 10**9, 0, False),            # live now, not yet synced: the horizon
               (3, OLD, 1, True), (4, OLD + DAY, 1, True), (5, OLD - DAY, 1, True),   # downloaded run
               (6, OLD + 2 * DAY, 1, False),                  # no cloud record: ambiguous
               (7, OLD + 3 * DAY, 0, True),                   # not marked synced
               (8, NOW_NS - 3 * 10**9, 0, False)])            # fresh live
        self.run_once()
        self.assertEqual(self.skipped(), [3, 4, 5])
        self.assertEqual([1, 2, 6, 7, 8], sorted(self.recorded))
        facts = self.audits[0][1]["facts"]
        self.assertEqual((facts["count"], facts["from_rowid"], facts["to_rowid"]), (3, 3, 5))
        self.assertNotIn("text", str(facts))

    def test_lone_old_synced_row_among_live_is_kept(self):
        build([(1, NOW_NS - 100 * 10**9, 0, False), (2, OLD, 1, True), (3, NOW_NS - 90 * 10**9, 1, True)])
        self.run_once()
        self.assertEqual(self.skipped(), [])
        self.assertEqual([1, 2, 3], sorted(self.recorded))

    def test_arrived_after_the_newest_live_message_is_kept(self):
        build([(1, NOW_NS - 3600 * 10**9, 0, False), (2, NOW_NS - 1800 * 10**9, 1, True), (3, NOW_NS - 1700 * 10**9, 1, True)])
        self.run_once()
        self.assertEqual(self.skipped(), [])
        self.assertEqual([1, 2, 3], sorted(self.recorded))

    def test_held_history_still_passes_downloaded_rows_and_keeps_the_rest_pending(self):
        build([(1, NOW_NS - 100 * 10**9, 0, False), (2, OLD, 1, True), (3, OLD + DAY, 1, True),
               (4, OLD + 2 * DAY, 1, False), (5, OLD + 3 * DAY, 1, True), (6, OLD + 4 * DAY, 1, True)])
        self.held = True
        self.run_once()
        self.assertEqual(self.skipped(), [2, 3])
        self.assertEqual(main.seen["rowid"], 3)
        self.assertEqual(sorted(self.recorded), [1])   # row 1 fresh lane only; 4 waits for history
        self.held = False
        self.run_once()
        self.assertEqual(sorted(self.recorded), [1, 4])
        self.assertEqual(self.skipped(), [2, 3, 5, 6])
        self.assertEqual(main.seen["rowid"], 6)

    def test_database_without_cloud_columns_skips_nothing(self):
        build([(1, NOW_NS - 100 * 10**9, 0, False), (2, OLD, 1, True), (3, OLD + DAY, 1, True)], extra_columns=False)
        self.run_once()
        self.assertEqual(self.skipped(), [])
        self.assertEqual([1, 2, 3], sorted(self.recorded))

    def test_no_known_live_message_skips_nothing(self):
        build([(1, OLD, 1, True), (2, OLD + DAY, 1, True)])
        self.run_once()
        self.assertEqual(self.skipped(), [])
        self.assertEqual([1, 2], sorted(self.recorded))


if __name__ == "__main__":
    unittest.main()
