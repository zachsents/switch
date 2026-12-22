"""python3 -m unittest -q test_reactions (its check): a tapback is recorded once, on the message it's on,
put on or taken off, and never as a message; a message waits for its chat before it's recorded.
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
os.environ.setdefault("SB_HOME", tempfile.mkdtemp(prefix="texts-reactions-"))
DIR = tempfile.mkdtemp(prefix="texts-re-db-")

import main  # noqa: E402

NOW = time.time()
THEM = "+15550100000"
CHAT = f"any;-;{THEM}"
COLUMNS = ("guid", "text", "attributedBody", "service", "is_from_me", "is_sent", "is_delivered", "is_read", "error", "date",
           "date_delivered", "date_read", "cache_has_attachments", "item_type", "associated_message_type", "handle_id",
           "associated_message_guid", "associated_message_emoji", "ck_sync_state", "ck_record_id")


class Reactions(unittest.TestCase):
    def setUp(self):
        self.db = os.path.join(DIR, f"{self.id()}.db")
        self.con = sqlite3.connect(self.db)
        self.con.execute(f"CREATE TABLE message (ROWID INTEGER PRIMARY KEY, {', '.join(COLUMNS)})")
        self.con.execute("CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT)")
        self.con.execute("CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT)")
        self.con.execute("CREATE TABLE chat_message_join (chat_id INT, message_id INT)")
        self.con.execute("CREATE TABLE attachment (guid, transfer_name, total_bytes, mime_type, transfer_state, is_outgoing, filename)")
        self.con.execute("CREATE TABLE message_attachment_join (message_id INT, attachment_id INT)")
        self.con.execute("INSERT INTO handle VALUES (1, ?)", (THEM,))
        self.con.execute("INSERT INTO chat VALUES (1, ?)", (CHAT,))
        self.emitted = []
        for p in (mock.patch.object(main, "DB", self.db), mock.patch.object(main, "save_seen", lambda: None),
                  mock.patch.object(main, "history_allowed", lambda now: True), mock.patch.object(main.app, "log", lambda *_: None),
                  mock.patch.object(main, "contact_name", lambda h: "Ada"),
                  mock.patch.object(main.app, "emit", lambda name, body, **kw: self.emitted.append((name, body, kw)))):
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(self.con.close)
        main.settling.update(through=0, since=0, due=None)
        main.seen.clear()
        main.seen.update({"rowid": 1, "live_rowid": 1, "unread": {}, "read_at": 0, "skipped": {}, "chats_again": True,
                          "db_born": main.db_born()})
        main.retried["done"] = True
        self.put(1, "OLD", at=-60 * 86400)

    def put(self, rowid, guid, me=False, kind=0, on=None, emoji=None, at=-1, text="hi", chat=True):
        row = dict.fromkeys(COLUMNS, 0) | {
            "guid": guid, "text": text, "attributedBody": None, "service": "iMessage", "is_from_me": int(me),
            "date": int((NOW + at - main.APPLE_EPOCH) * 1e9), "associated_message_type": kind, "handle_id": 1,
            "associated_message_guid": on, "associated_message_emoji": emoji, "ck_record_id": None}
        self.con.execute(f"INSERT INTO message VALUES ({', '.join('?' * (len(COLUMNS) + 1))})", (rowid, *row.values()))
        if chat:
            self.join(rowid)
        self.con.commit()

    def join(self, rowid):
        self.con.execute("INSERT INTO chat_message_join VALUES (1, ?)", (rowid,))
        self.con.commit()

    def look(self, later=0):
        """What one look records: (event, its body, its envelope)."""
        self.emitted.clear()
        main.messages_once(now=NOW + later)
        return list(self.emitted)

    def test_a_tapback_is_recorded_on_its_message_once_and_is_no_message(self):
        self.put(2, "M", me=True, text="does friday work?")
        self.put(3, "T", kind=2006, on="p:0/M", emoji="❤️")
        message, tapback = self.look()
        self.assertEqual([message[0], tapback[0]], ["message", "reaction"])
        reaction = tapback[1]["reaction"]
        self.assertEqual((reaction["message"], reaction["conversation"]),
                         (message[2]["message"]["id"], message[2]["message"]["conversation"]))
        self.assertEqual((reaction["emoji"], reaction["removed"]), ("❤️", False))
        self.assertEqual(tapback[1]["facts"]["message_text"], "does friday work?")
        self.assertEqual(tapback[2]["sender"], {"handle": THEM, "via": "phone", "name": "Ada"})
        self.assertNotIn("message", tapback[2])
        self.assertEqual(main.seen["unread"], {})
        self.assertEqual(self.look(), [])

    def test_the_classic_ones_and_their_removal(self):
        self.put(2, "M", me=True)
        self.put(3, "L", kind=2001, on="p:0/M")
        self.look()
        self.con.execute("DELETE FROM message WHERE guid = 'L'")
        self.put(4, "R", kind=3001, on="p:0/M")
        (off,) = self.look()
        self.assertEqual((off[1]["reaction"]["emoji"], off[1]["reaction"]["removed"]), ("👍", True))

    def test_a_row_deleted_is_a_removal_unless_replaced_or_gone_with_its_message(self):
        for i, guid in enumerate(("A", "B", "C")):
            self.put(2 + i, guid, me=True)
            self.put(5 + i, f"T{guid}", kind=2000, on=f"p:0/{guid}")
        self.look()
        self.con.execute("DELETE FROM message WHERE guid IN ('TA', 'TB', 'TC', 'C')")
        self.put(8, "TB2", kind=2003, on="p:0/B")
        got = [(b["reaction"]["message"], b["reaction"]["emoji"], b["reaction"]["removed"]) for _, b, _ in self.look()]
        self.assertEqual(got, [("imessage:B", "😂", False), ("imessage:A", "❤️", True)])
        self.assertEqual(self.look(), [])

    def test_old_ones_and_other_associated_rows_are_not_recorded(self):
        self.put(2, "M", me=True)
        self.put(3, "OLDTAP", kind=2000, on="p:0/M", at=-5 * 86400)
        self.put(4, "VOTE", kind=4000, on="M")
        self.put(5, "STICKER", kind=1000, on="p:0/M")
        self.assertEqual([n for n, *_ in self.look()], ["message"])

    def test_a_message_waits_for_its_chat(self):
        self.put(2, "M", me=True, chat=False)
        self.assertEqual(self.look(), [])
        self.assertIsNotNone(main.settling["due"])
        self.join(2)
        (message,) = self.look(0.1)
        self.assertEqual(message[2]["message"]["conversation"], f"texts:{CHAT}")
        self.assertIsNone(main.settling["due"])

    def test_one_that_never_gets_a_chat_is_recorded_without(self):
        self.put(2, "M", chat=False)
        self.put(3, "N", chat=False)
        self.assertEqual(self.look(), [])
        self.assertEqual(len(self.look(main.CHAT_SETTLE_S)), 2)

    def test_messages_said_again_with_their_chat_once(self):
        main.seen["chats_again"] = False
        self.put(2, "M", me=True, at=-3600)
        main.seen.update(rowid=2, live_rowid=2)
        (again,) = self.look()
        self.assertEqual(again[2]["id"], "imessage:M:chat:read")
        self.assertEqual(self.look(), [])


if __name__ == "__main__":
    unittest.main()
