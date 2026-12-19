"""python3 -m unittest -q test_sheets_access (its check): a read the browser couldn't make is said for what it was.

The regression it holds: Dec 19 10:55 a task read a spreadsheet as an account that was signed out of
the Chrome sheets are read through. Google answered by sending the request to its sign-in page, a redirect off
docs.google.com the page's request may not follow, so the browser said only "NetworkError", five reads failed in a row
as the extension's own errors, and a surprise said the extension was failing. Now the tab asks docs.google.com once more
when a request fails: if that answers, the request was sent off it (sign-in), the caller's to fix by signing the account
in or reading as one that is; if it doesn't, the network was down, said as such.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault("SB_HOME", tempfile.mkdtemp(prefix="google-sheets-access-"))

import sbmcp  # noqa: E402
import sheets  # noqa: E402

SHEET = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg"
ERROR = ("NetworkError: Failed to execute 'send' on 'XMLHttpRequest': Failed to load "
         f"'https://docs.google.com/spreadsheets/d/{SHEET}/htmlview'.")


def failed_meta(left):
    return {"status": 0, "url": f"https://docs.google.com/spreadsheets/d/{SHEET}/htmlview", "type": "", "length": 0,
            "error": ERROR, "left": left}


class Refusals(unittest.TestCase):
    def test_an_account_signed_out_of_that_chrome_is_the_callers_to_fix(self):
        e = sheets.refusal(failed_meta(True), SHEET, "someone@example.com")
        self.assertIsInstance(e, sbmcp.Refused)  # the caller's: never counted as the extension failing
        self.assertIsInstance(e, sheets.Refused)
        self.assertIn("someone@example.com is signed out of the Chrome", str(e))
        self.assertIn("Sign someone@example.com in", str(e))
        self.assertNotIn("NetworkError", str(e))

    def test_signed_out_with_no_account_named_is_the_readings_own(self):
        e = sheets.refusal(failed_meta(True), SHEET, None)
        self.assertNotIsInstance(e, sbmcp.Refused)
        self.assertIn("sign-in page", str(e))
        self.assertIn("give account", str(e))

    def test_a_network_down_is_said_as_such(self):
        e = sheets.refusal(failed_meta(False), SHEET, "someone@example.com")
        self.assertNotIsInstance(e, sbmcp.Refused)
        self.assertIn("network was down", str(e))
        self.assertIn(ERROR, str(e))

    def test_not_shared_and_no_such_sheet_are_the_callers(self):
        for status in (403, 404):
            e = sheets.refusal({"status": status, "url": "", "title": "", "snippet": "access"}, SHEET, None)
            self.assertIsInstance(e, sbmcp.Refused, status)


RUNNER = r"""
const [code, first, probe] = JSON.parse(require('fs').readFileSync(0, 'utf8'));
let n = 0;
globalThis.location = {host: 'docs.google.com', href: 'https://docs.google.com/robots.txt'};
globalThis.window = {};
globalThis.XMLHttpRequest = class {
  constructor() { this.which = n++; }
  open(m, url) { this.url = url; }
  send() {
    const how = this.which === 0 ? first : probe;
    if (how === 'fail') throw new Error("NetworkError: Failed to execute 'send' on 'XMLHttpRequest'");
    this.status = 200; this.responseText = 'ok'; this.responseURL = this.url;
  }
  getResponseHeader() { return 'text/html'; }
};
process.stdout.write(eval(code));
"""


@unittest.skipUnless(shutil.which("node") or shutil.which("bun"), "needs node or bun to run the tab's script")
class TabScript(unittest.TestCase):
    def run_get(self, first, probe):
        code = (sheets.GET_JS.replace("__KEY__", json.dumps("k")).replace("__URL__", json.dumps(
            f"https://docs.google.com/spreadsheets/d/{SHEET}/htmlview")).replace("__TABS__", "true")
            .replace("__INLINE__", "15000"))
        js = shutil.which("node") or shutil.which("bun")
        out = subprocess.run([js, "-e", RUNNER], input=json.dumps([code, first, probe]), capture_output=True,
                             text=True, check=True, timeout=30)
        return json.loads(out.stdout)

    def test_a_request_sent_off_docs_is_told_from_the_network(self):
        self.assertTrue(self.run_get("fail", "ok")["left"])
        self.assertFalse(self.run_get("fail", "fail")["left"])
        good = self.run_get("ok", "ok")
        self.assertFalse(good["left"])
        self.assertIsNone(good["error"])


if __name__ == "__main__":
    unittest.main()
