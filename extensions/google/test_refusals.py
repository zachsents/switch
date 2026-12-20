"""python3 -m unittest -q test_refusals (its check): Google's no to what a caller asked for (an id that isn't there for
the account, or not shared with it) answers the caller a refusal naming the id, the account and what to check, through
every tool; Google's or the network's own failures stay the extension's.

The regression it holds: Dec 20 another extension read again a thread's last messages by their ids, one of which
Gmail no longer had. read answered "HTTP 404 ... Requested entity was not found." as the extension's own error, three
such calls in a row said google was failing, and a surprise was raised for what was the caller's to fix.
"""
import io
import json
import os
import sys
import tempfile
import unittest
import urllib.error
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault("SB_HOME", tempfile.mkdtemp(prefix="google-refusals-"))

import main  # noqa: E402,F401  (every part's tools, as the server offers them)
import drive  # noqa: E402
import mail  # noqa: E402
import refusals  # noqa: E402
import sbmcp  # noqa: E402
import sheets  # noqa: E402
from server import app  # noqa: E402

ACCOUNT = "someone@example.com"
MESSAGE = "1a295499407f6c00"


def body(code, message, status, reasons=()):
    return json.dumps({"error": {"code": code, "message": message, "status": status,
                                 "errors": [{"message": message, "domain": "global", "reason": r} for r in reasons]}})


NOT_FOUND = body(404, "Requested entity was not found.", "NOT_FOUND", ["notFound"])
NOT_SHARED = body(403, "The user does not have sufficient permissions for file x.", "PERMISSION_DENIED",
                  ["insufficientFilePermissions"])
SHEETS_NOT_SHARED = body(403, "The caller does not have permission", "PERMISSION_DENIED")
RATE = body(403, "Quota exceeded for quota metric 'Queries' and limit 'Queries per minute per user'.", "PERMISSION_DENIED",
            ["rateLimitExceeded"])
SCOPES = body(403, "Request had insufficient authentication scopes.", "PERMISSION_DENIED", ["insufficientPermissions"])
DISABLED = body(403, "Gmail API has not been used in project 1 before or it is disabled.", "PERMISSION_DENIED",
                ["accessNotConfigured"])
BACKEND = body(500, "Internal error encountered.", "INTERNAL", ["backendError"])
EXPIRED = body(401, "Request had invalid authentication credentials.", "UNAUTHENTICATED", ["authError"])


def call(name, arguments):
    """The tool's answer as its caller gets it, through the server's own dispatch."""
    got = {}
    with mock.patch.object(app, "_reply", lambda mid, result: got.update(result)):
        app._call(1, {"name": name, "arguments": arguments})
    return got


def words(result):
    return "\n".join(b.get("text", "") for b in result.get("content", []))


class Which(unittest.TestCase):
    def test_the_callers(self):
        for status, text, cls in ((404, NOT_FOUND, refusals.NotFound), (410, "{}", refusals.NotFound),
                                  (403, NOT_SHARED, refusals.NotShared), (403, SHEETS_NOT_SHARED, refusals.NotShared)):
            self.assertIs(refusals.kind(status, text), cls, text)

    def test_the_extensions_own(self):
        for status, text in ((403, RATE), (403, SCOPES), (403, DISABLED), (500, BACKEND), (503, ""), (401, EXPIRED),
                             (0, "URLError: timed out"), (429, "")):
            self.assertIsNone(refusals.kind(status, text), text)


class GmailRead(unittest.TestCase):
    """read (with id) as an account, Google answering through urllib as it does."""

    def setUp(self):
        acct = mail.Account(ACCOUNT)
        acct.access_token, acct.expires_at = "token", 2 ** 40
        patch = mock.patch.dict(mail.accounts, {ACCOUNT: acct}, clear=True)
        patch.start()
        self.addCleanup(patch.stop)

    def answering(self, status, text):
        def urlopen(req, timeout=None):
            e = urllib.error.HTTPError(req.full_url, status, "no", {}, io.BytesIO(text.encode()))
            self.addCleanup(e.close)
            raise e
        return mock.patch("urllib.request.urlopen", urlopen)

    def test_a_message_that_isnt_there_is_the_callers(self):
        with self.answering(404, NOT_FOUND):
            got = call("read", {"account": ACCOUNT, "id": MESSAGE})
        self.assertTrue(got.get("isError"))
        self.assertTrue((got.get("_meta") or {}).get(sbmcp.REFUSED), got)  # never counted as the extension failing
        self.assertIn(MESSAGE, words(got))
        self.assertIn(ACCOUNT, words(got))
        self.assertIn("another connected account", words(got))

    def test_a_message_not_shared_is_the_callers(self):
        with self.answering(403, NOT_SHARED):
            got = call("read", {"gmail": {"account": ACCOUNT, "message_id": MESSAGE}})
        self.assertTrue((got.get("_meta") or {}).get(sbmcp.REFUSED), got)
        self.assertIn(MESSAGE, words(got))
        self.assertIn("isn't shared with " + ACCOUNT, words(got))

    def test_another_gmail_tool_takes_the_same_path(self):
        with self.answering(404, NOT_FOUND):
            got = call("attachments", {"account": ACCOUNT, "id": MESSAGE})
        self.assertTrue(got.get("isError"))
        self.assertTrue((got.get("_meta") or {}).get(sbmcp.REFUSED), got)
        self.assertIn(MESSAGE, words(got))

    def test_no_account_naming_it_is_the_callers(self):
        other = mail.Account("other@example.com")
        other.access_token, other.expires_at = "token", 2 ** 40
        with mock.patch.dict(mail.accounts, {"other@example.com": other}), self.answering(404, NOT_FOUND):
            got = call("read", {"id": MESSAGE})
        self.assertTrue((got.get("_meta") or {}).get(sbmcp.REFUSED), got)
        self.assertIn(MESSAGE, words(got))

    def test_googles_own_failures_still_file(self):
        for status, text in ((500, BACKEND), (403, DISABLED)):
            with self.answering(status, text), mock.patch.object(mail, "record_failure"):
                got = call("read", {"account": ACCOUNT, "id": MESSAGE})
            self.assertTrue(got.get("isError"), status)
            self.assertFalse((got.get("_meta") or {}).get(sbmcp.REFUSED), (status, got))

    def test_the_network_down_still_files(self):
        def urlopen(req, timeout=None):
            raise urllib.error.URLError("no route to host")
        with mock.patch("urllib.request.urlopen", urlopen), mock.patch.object(mail, "record_failure"):
            got = call("read", {"account": ACCOUNT, "id": MESSAGE})
        self.assertTrue(got.get("isError"))
        self.assertFalse((got.get("_meta") or {}).get(sbmcp.REFUSED), got)


class OtherParts(unittest.TestCase):
    def test_drive_and_sheets_errors_carry_status_and_body_the_path_reads(self):
        for e in (drive.HttpError(404, NOT_FOUND), sheets.ApiError(403, SHEETS_NOT_SHARED)):
            e.account = ACCOUNT
            r = refusals.of(e, {"file": "f1", "sheet": "s1"})
            self.assertIsInstance(r, sbmcp.Refused, e)
            self.assertIn(ACCOUNT, str(r))

    def test_a_tool_raising_a_drive_404_answers_a_refusal(self):
        def boom(file=None, account=None):
            e = drive.HttpError(404, NOT_FOUND)
            e.account = account
            raise e
        app.tool(boom, name="test_refusals_boom", schema={"type": "object", "properties": {}})
        got = call("test_refusals_boom", {"file": "1FiLe", "account": ACCOUNT})
        self.assertTrue((got.get("_meta") or {}).get(sbmcp.REFUSED), got)
        self.assertIn("file 1FiLe", words(got))
        self.assertIn(ACCOUNT, words(got))


if __name__ == "__main__":
    unittest.main()
