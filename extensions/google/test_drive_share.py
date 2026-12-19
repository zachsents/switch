"""python3 -m unittest -q test_drive_share (its check): sharing a file with a person, and converting on upload.

Dec 19: a sheet had to reach one person as a viewer, and the only sharing there was a public link; and an xlsx went up
as an xlsx, not a Google Sheet. share now takes people (by email, as reader, commenter or writer) and reads back who
Drive shows it shared with; upload takes convert.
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


class Acct:
    address = "me@example.com"
    entity = "drive-account:me-example-com"

    def __init__(self):
        self.perms = [{"id": "o", "type": "user", "emailAddress": "me@example.com", "role": "owner"}]
        self.calls = []

    def call(self, method, path, body=None, **params):
        self.calls.append((method, path, body, params))
        if method == "GET" and path.endswith("/permissions"):
            return {"permissions": list(self.perms)}
        if method == "POST" and path.endswith("/permissions"):
            self.perms.append({"id": str(len(self.perms)), "type": body["type"], "emailAddress": body.get("emailAddress"),
                               "role": body["role"]})
            return {"id": "x"}
        if method == "DELETE":
            pid = path.rsplit("/", 1)[1]
            self.perms = [p for p in self.perms if p["id"] != pid]
            return {}
        return {}


FILE = {"id": "abcdefghijkl", "name": "sheet", "permissionIds": [], "webViewLink": "https://docs.example/abcdefghijkl"}


class Share(unittest.TestCase):
    def setUp(self):
        self.acct = Acct()
        patches = [mock.patch.object(drive, "find_account", return_value=self.acct),
                   mock.patch.object(drive, "get_file", return_value=FILE),
                   mock.patch.object(drive, "observe"),
                   mock.patch.object(drive, "link_on"), mock.patch.object(drive, "link_off"),
                   mock.patch.object(drive, "opens_signed_out", return_value=True),
                   mock.patch.object(drive, "closes_signed_out", return_value=True)]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def test_shares_with_a_person_quietly_and_reads_it_back(self):
        out = drive.share(file="abcdefghijkl", people=["them@example.org"])
        post = [c for c in self.acct.calls if c[0] == "POST"][0]
        self.assertEqual(post[2], {"type": "user", "role": "reader", "emailAddress": "them@example.org"})
        self.assertEqual(post[3]["sendNotificationEmail"], "false")
        self.assertIn({"email": "them@example.org", "role": "reader"}, out["people"])
        self.assertNotIn("warning", out)
        drive.link_on.assert_not_called()  # people alone leave the link as it was
        drive.link_off.assert_not_called()

    def test_remove_takes_them_off(self):
        drive.share(file="abcdefghijkl", people="them@example.org", role="commenter")
        out = drive.share(file="abcdefghijkl", people="them@example.org", remove=True)
        self.assertNotIn("them@example.org", [p["email"] for p in out["people"]])
        self.assertNotIn("warning", out)

    def test_refuses_what_isnt_an_address_or_role(self):
        with self.assertRaises(ValueError):
            drive.share(file="abcdefghijkl", people=["not an email"])
        with self.assertRaises(ValueError):
            drive.share(file="abcdefghijkl", people=["a@b.co"], role="owner")
        self.assertFalse([c for c in self.acct.calls if c[0] == "POST"])

    def test_link_alone_still_defaults_on(self):
        drive.share(file="abcdefghijkl")
        drive.link_on.assert_called_once()


class Convert(unittest.TestCase):
    def test_types(self):
        self.assertEqual(drive.google_type("orders.xlsx"), "application/vnd.google-apps.spreadsheet")
        self.assertEqual(drive.google_type("notes.MD"), "application/vnd.google-apps.document")
        self.assertEqual(drive.google_type("deck.pptx"), "application/vnd.google-apps.presentation")
        with self.assertRaises(sbmcp.Refused):
            drive.google_type("part.stl")

    def test_convert_is_its_own_upload(self):
        a = {"path": "/x/o.xlsx", "name": None, "link": False}
        self.assertNotEqual(drive.same_key(a, "me@example.com"), drive.same_key({**a, "convert": True}, "me@example.com"))


if __name__ == "__main__":
    unittest.main()
