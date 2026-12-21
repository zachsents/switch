"""python3 -m unittest -q test_drive_docs (its check): a Google Doc changed in place, never by a copy.

Dec 20 a one-line edit to a Doc was made by uploading a new copy and trashing the original, which took its link away from
the person who had it open. doc_edit changes the same file: exact replacements through the Docs API (checked to be
found once, and refused if the Doc moved), or the whole Doc from markdown on the same file id; doc_read reads it back
numbered as the Doc shows; restore takes a file out of the trash.
"""
import os
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault("SB_HOME", tempfile.mkdtemp(prefix="google-docs-"))

import docs  # noqa: E402

DOC_ID = "docidabcdefghijk"


def para(text, style="NORMAL_TEXT", bullet=None):
    p = {"elements": [{"textRun": {"content": text + "\n"}}], "paragraphStyle": {"namedStyleType": style}}
    if bullet:
        p["bullet"] = bullet
    return {"paragraph": p}


DOC = {"revisionId": "rev1", "lists": {
    "n": {"listProperties": {"nestingLevels": [{"glyphType": "DECIMAL", "startNumber": 1}, {"glyphSymbol": "●"}]}}},
    "body": {"content": [
        para("Questions", "HEADING_1"),
        para("Part one", "HEADING_2"),
        para("First?", bullet={"listId": "n"}),
        para("Why: because.", bullet={"listId": "n", "nestingLevel": 1}),
        para("Part two", "HEADING_2"),
        para("Second? ★ star", bullet={"listId": "n"}),
        para("A ★ marks a must-ask."),
    ]}}


class Acct:
    address = "me@example.com"
    entity = "drive-account:me-example-com"

    def __init__(self, trashed=False, version="7"):
        self.calls = []
        self.trashed, self.version = trashed, version

    def token(self):
        return "t"

    def call(self, method, path, body=None, **params):
        self.calls.append((method, path, body, params))
        if method == "PATCH":
            self.trashed = body.get("trashed", self.trashed)
        return {"id": DOC_ID, "name": "Notes", "mimeType": docs.DOC_MIME, "trashed": self.trashed, "version": self.version,
                "modifiedTime": "2026-12-21T07:00:00Z", "webViewLink": "https://docs.example/d", "permissionIds": []}


class DocEdit(unittest.TestCase):
    def setUp(self):
        self.acct = Acct()
        self.sent = []

        def http(method, url, token, body=None, params=None, **k):
            self.sent.append((method, url, body))
            if method == "GET":
                return DOC
            return {"replies": [{"replaceAllText": {"occurrencesChanged": 2 if r["replaceAllText"]["containsText"]["text"] == "★ " else 1}}
                                for r in body["requests"]]}
        for p in [mock.patch.object(docs, "find_account", return_value=self.acct), mock.patch.object(docs, "http", side_effect=http),
                  mock.patch.object(docs.app, "emit")]:
            p.start()
            self.addCleanup(p.stop)

    def test_reads_it_numbered_as_the_doc_shows(self):
        out = docs.doc_read(file=DOC_ID)
        self.assertEqual(out["text"], "# Questions\n## Part one\n1. First?\n    - Why: because.\n## Part two\n2. Second? ★ star\n"
                                      "A ★ marks a must-ask.")
        self.assertEqual(out["version"], "7")

    def test_replacements_go_through_replace_all_text_at_the_revision_checked(self):
        out = docs.doc_edit(file=DOC_ID, replacements=[{"old": "First?", "new": "Number one?"}])
        post = [s for s in self.sent if s[0] == "POST"][0]
        self.assertTrue(post[1].endswith(f"{DOC_ID}:batchUpdate"))
        self.assertEqual(post[2]["writeControl"], {"requiredRevisionId": "rev1"})
        self.assertEqual(post[2]["requests"][0]["replaceAllText"]["replaceText"], "Number one?")
        self.assertEqual(out["changed"][0]["times"], 1)
        self.assertFalse([c for c in self.acct.calls if c[0] == "PATCH"])  # the file itself is never trashed or replaced

    def test_refuses_what_isnt_found_once_and_changes_nothing(self):
        with self.assertRaises(ValueError):
            docs.doc_edit(file=DOC_ID, replacements=[{"old": "missing words", "new": "x"}])
        with self.assertRaises(ValueError):
            docs.doc_edit(file=DOC_ID, replacements=[{"old": "★ ", "new": ""}])
        self.assertFalse([s for s in self.sent if s[0] == "POST"])
        out = docs.doc_edit(file=DOC_ID, replacements=[{"old": "★ ", "new": "", "all": True}])
        self.assertEqual(out["changed"][0]["times"], 2)

    def test_markdown_rewrites_the_same_file(self):
        with mock.patch.object(docs, "put_markdown") as put:
            docs.doc_edit(file=DOC_ID, markdown="# Q\n\n12. Twelve?\n   - Why: nested.\n")
        acct, fid, md = put.call_args[0]
        self.assertEqual(fid, DOC_ID)
        self.assertIn("\n    - Why: nested.", md)  # 3 spaces under "12." wouldn't nest: given 4

    def test_refused_when_the_doc_changed_since_it_was_read(self):
        with mock.patch.object(docs, "put_markdown") as put, self.assertRaises(ValueError):
            docs.doc_edit(file=DOC_ID, markdown="# Q", if_version="6")
        put.assert_not_called()

    def test_one_way_at_a_time_and_never_blank(self):
        for args in ({}, {"replacements": [{"old": "a", "new": "b"}], "markdown": "x"}, {"markdown": "  "}):
            with self.assertRaises(ValueError):
                docs.doc_edit(file=DOC_ID, **args)


class Restore(unittest.TestCase):
    def test_takes_it_out_of_the_trash(self):
        acct = Acct(trashed=True)
        with mock.patch.object(docs, "find_account", return_value=acct), mock.patch.object(docs.drive, "observe"):
            out = docs.restore(file=DOC_ID)
        self.assertIn(("PATCH", f"files/{DOC_ID}", {"trashed": False}), [c[:3] for c in acct.calls])
        self.assertEqual(out["file_id"], DOC_ID)


if __name__ == "__main__":
    unittest.main()
