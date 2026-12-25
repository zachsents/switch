"""python3 -m unittest -q test_authentication (its check): a browser sign-in's emailed code is found in the mail a site
really sends, and nothing else is taken for one.

The regression it holds: DigitalOcean's "Verify it's you" mail (from no-reply@referrals.digitalocean.com, HTML only,
filed in Trash by a filter) carries its code in a table cell of its own under "Enter this code to verify it's you:",
with a "CO 80021" address and a year in the footer. The reader flattened the cells onto one line and only looked for a
code within 20 characters of "code" on the same line, so every sign-in on cloud.digitalocean.com waited 90 s and
said none came (Dec 19).
"""
import base64
import os
import sys
import tempfile
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault("SB_HOME", tempfile.mkdtemp(prefix="google-auth-"))

import authentication  # noqa: E402
import mail  # noqa: E402

CODE = "604213"  # made up for the test
ME = "person@example.com"

DO_HTML = f"""<!DOCTYPE html><html><head><title>Verification code</title><style>
td {{ font-family: Arial; }} .code {{ font-size: 32px; letter-spacing: 8px; }}</style></head>
<body><span style="display:none;max-height:0">Your verification code&#8199;&#847;&zwnj;&nbsp;&#8199;&#847;</span>
<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table width="600"><tr><td><img src="https://www.digitalocean.com/logo.png" width="160" height="28" alt="DigitalOcean"></td></tr>
<tr><td><h1 style="font-size:24px">Verify it&#39;s you</h1></td></tr>
<tr><td style="font-size:16px;line-height:24px">Hi Alex,</td></tr>
<tr><td style="font-size:16px;line-height:24px">We noticed a sign-in attempt from a new device or location.
Enter this code to verify it&#39;s you:</td></tr>
<tr><td class="code" style="font-size:32px;font-weight:700;letter-spacing:8px;padding:24px 0">{CODE}</td></tr>
<tr><td style="font-size:14px">This code expires in 15 minutes. If this wasn&#39;t you, reset your password.</td></tr>
<tr><td style="font-size:12px;color:#888">&copy; 2026 DigitalOcean, LLC. All rights reserved.<br>
105 Edgeview Dr., Suite 425, Broomfield, CO 80021</td></tr>
</table></td></tr></table></body></html>"""


def b64(text):
    return base64.urlsafe_b64encode(text.encode()).decode().rstrip("=")


def message(mid, html=DO_HTML, plain=None, sender="DigitalOcean <no-reply@referrals.digitalocean.com>", to=ME,
            auth="mx.google.com;\r\n       dkim=pass header.i=@referrals.digitalocean.com header.s=s1 header.b=abc;"
                 "\r\n       spf=pass smtp.mailfrom=bounces.referrals.digitalocean.com;\r\n       dmarc=pass (p=REJECT) "
                 "header.from=referrals.digitalocean.com", at=None):
    parts = ([{"mimeType": "text/plain", "body": {"data": b64(plain)}}] if plain else []) + \
        ([{"mimeType": "text/html", "body": {"data": b64(html)}}] if html else [])
    return {"id": mid, "internalDate": str(at or int(time.time() * 1000) - 20_000), "labelIds": ["UNREAD", "TRASH"],
            "payload": {"mimeType": "multipart/alternative", "parts": parts, "headers": [
                {"name": "Delivered-To", "value": to},
                {"name": "ARC-Authentication-Results", "value": "i=1; mx.google.com; dkim=pass"},
                {"name": "Authentication-Results", "value": auth},
                {"name": "From", "value": sender},
                {"name": "To", "value": to},
                {"name": "Subject", "value": "Verification code"}]}}


class Account:
    def __init__(self, messages):
        self.address = ME
        self.messages = {m["id"]: m for m in messages}
        self.queries = []

    def get(self, path, **params):
        if path == "messages":
            self.queries.append(params)
            return {"messages": [{"id": mid} for mid in self.messages]}
        return self.messages[path.removeprefix("messages/")]


def ask(*messages, site="cloud.digitalocean.com"):
    acct = Account(messages)
    with mock.patch.dict(mail.accounts, {ME: acct}, clear=True):
        return authentication.authentication_code(site=site, since=time.time() * 1000 - 120_000), acct


class DigitalOcean(unittest.TestCase):
    def setUp(self):
        authentication._used.clear()

    def test_finds_the_code_in_dos_html_mail_in_trash(self):
        answer, acct = ask(message("do1"))
        self.assertEqual(answer, {"found": True, "code": CODE})
        self.assertTrue(acct.queries[0]["q"].startswith('{from:digitalocean.com "digitalocean.com"} after:'))
        self.assertEqual(acct.queries[0]["includeSpamTrash"], "true")

    def test_the_old_reader_missed_it(self):
        # What it read before: mail.text_of's flattened text, a code only within 20 characters of "code" on its line.
        import re
        flat = "Verification code\n" + mail.text_of(message("x")["payload"])
        old = set()
        for pattern in (authentication.LABEL + r"\s+(?:code|password|pin)[^\d\n]{0,40}\s*(\d{4,8})\b",
                        r"\b(\d{4,8})\b[^\n]{0,40}" + authentication.LABEL + r"\s+(?:code|password|pin)",
                        r"\b(?:code|passcode|pin)\b[^\d\n]{0,20}(\d{4,8})\b"):
            old.update(re.findall(pattern, flat, re.IGNORECASE))
        self.assertNotEqual(old, {CODE})

    def test_a_site_given_as_its_address(self):
        answer, acct = ask(message("do2"), site="https://cloud.digitalocean.com/login")
        self.assertEqual(answer, {"found": True, "code": CODE})
        self.assertTrue(acct.queries[0]["q"].startswith("{from:digitalocean.com "))

    def test_plain_text_variant(self):
        plain = f"Verify it's you\n\nHi Alex,\nEnter this code to verify it's you:\n\n{CODE}\n\nThis code expires in 15 " \
                "minutes.\n\n(c) 2026 DigitalOcean, LLC, 105 Edgeview Dr., Broomfield, CO 80021"
        answer, _ = ask(message("do3", plain=plain))
        self.assertEqual(answer, {"found": True, "code": CODE})

    def test_each_message_once(self):
        ask(message("do4"))
        answer, _ = ask(message("do4"))
        self.assertEqual(answer, {"found": False, "checked": {"listed": 1, "used": 1}})

    def test_refuses_what_isnt_the_sites_authenticated_mail_to_this_account(self):
        cases = {
            "sender": message("a", sender="DigitalOcean <no-reply@digitalocean.com.evil.example>"),
            "recipient": message("b", to="someone@example.org"),
            "unauthenticated": message("c", auth="mx.google.com; dkim=fail; spf=softfail; dmarc=fail"),
            "time": message("d", at=int(time.time() * 1000) - 900_000),
        }
        for reason, m in cases.items():
            authentication._used.clear()
            answer, _ = ask(m)
            self.assertEqual(answer, {"found": False, "checked": {"listed": 1, reason: 1}}, reason)

    def test_a_sender_header_claiming_a_pass_is_not_gmails(self):
        m = message("e", auth="mx.google.com; dkim=fail; dmarc=fail")
        m["payload"]["headers"].append({"name": "Authentication-Results", "value": "evil.example; dkim=pass"})
        answer, _ = ask(m)
        self.assertEqual(answer["checked"], {"listed": 1, "unauthenticated": 1})

    def test_no_code_is_said_without_any_number(self):
        answer, _ = ask(message("f", html=DO_HTML.replace(CODE, "")))
        self.assertEqual(answer, {"found": False, "checked": {"listed": 1, "no_code": 1}})


SNAPPT_HTML = f"""<html><body><table><tr><td>Hi Alex,</td></tr>
<tr><td>Use this verification code to sign in to your applicant portal:</td></tr>
<tr><td style="font-size:28px">{CODE}</td></tr><tr><td>It expires in 10 minutes.</td></tr>
<tr><td>&copy; 2026 Snappt Inc.</td></tr></table></body></html>"""
SNAPPT_AUTH = "mx.google.com; dkim=pass header.i=@snappt.com; spf=pass; dmarc=pass header.from=snappt.com"


class OtherSenders(unittest.TestCase):
    """A portal mailing its codes from another domain (Dec 19: documentportal.info's from no-reply@snappt.com, so every
    sign-in there waited 90 s and opened a code card)."""

    def setUp(self):
        authentication._used.clear()

    def test_a_known_sender_domain(self):
        m = message("s1", html=SNAPPT_HTML, sender="Snappt <no-reply@snappt.com>", auth=SNAPPT_AUTH)
        answer, acct = ask(m, site="documentportal.info")
        self.assertEqual(answer, {"found": True, "code": CODE})
        self.assertIn("from:snappt.com", acct.queries[0]["q"])
        self.assertIn("from:documentportal.info", acct.queries[0]["q"])

    def test_a_sender_elsewhere_that_names_the_site(self):
        html = SNAPPT_HTML.replace("applicant portal", "applicant portal at https://apply.example-portal.com")
        m = message("s2", html=html, sender="Portal Co <codes@portal-co.example>", auth=SNAPPT_AUTH)
        answer, acct = ask(m, site="apply.example-portal.com")
        self.assertEqual(answer, {"found": True, "code": CODE})
        self.assertIn('"example-portal.com"', acct.queries[0]["q"])

    def test_a_sender_elsewhere_that_doesnt_name_it(self):
        m = message("s3", html=SNAPPT_HTML, sender="Portal Co <codes@portal-co.example>", auth=SNAPPT_AUTH)
        answer, _ = ask(m, site="apply.example-portal.com")
        self.assertEqual(answer, {"found": False, "checked": {"listed": 1, "sender": 1}})

    def test_a_lookalike_name_is_not_the_site(self):
        html = SNAPPT_HTML.replace("applicant portal", "portal at example-portal.com.evil.example")
        m = message("s4", html=html, sender="Evil <codes@evil.example>", auth=SNAPPT_AUTH)
        answer, _ = ask(m, site="example-portal.com")
        self.assertEqual(answer["found"], False)

    def test_the_sites_own_mail_first(self):
        own = message("s5", html=SNAPPT_HTML, sender="Snappt <no-reply@snappt.com>", auth=SNAPPT_AUTH)
        other = message("s6", html=SNAPPT_HTML.replace(CODE, "771100") + " documentportal.info",
                        sender="Else <x@else.example>", auth=SNAPPT_AUTH, at=int(time.time() * 1000) - 5_000)
        answer, _ = ask(own, other, site="documentportal.info")
        self.assertEqual(answer, {"found": True, "code": CODE})


# Lemonade's sign-in mail as it's sent: HTML alone, its lines ending in CRLF, the site named only by the sender.
LEMONADE_HTML = f"""<!DOCTYPE html>
<html>
\t<head>
\t\t<meta content="text/html; charset=UTF-8" http-equiv="Content-Type"/>
\t</head>
\t<body>
        <div style="max-width:500px;">

            Hi Alex,
            <br/><br/>
\t\t\tHere\u2019s your one-time password. Use it to log in:
            <br/><br/>
            <span style="font-size: 25px">{CODE}</span>
            <br/><br/>
      \t     If it wasn\u2019t you trying to log in, just ignore this email. Your account is perfectly safe!
            <br/><br/>
             Talk soon,
                <br/><br/>
            \tMaya
            <div style="padding-top: 10px;">
            <img src="http://www.lemonade.com/logo-with-opacity.png" style="width: 80px; max-width: 80px;" width="120">
\t\t</div>
\t\t</div>
</body>
</html>
""".replace("\n", "\r\n")


class CrlfHtml(unittest.TestCase):
    """Dec 25: the code mail was in Gmail four minutes before www.lemonade.com's challenge looked, and it was listed and
    read on every look, but the \\r after the code hid it (no_code), so a card asked the user for it."""

    def setUp(self):
        authentication._used.clear()

    def mail(self, mid, html=LEMONADE_HTML, plain=None):
        return message(mid, html=html, plain=plain, sender="Maya from Lemonade <maya.ai@lemonade.com>",
                       auth="mx.google.com; dkim=pass header.i=@lemonade.com; dmarc=pass header.from=lemonade.com")

    def test_finds_the_code_in_html_with_crlf_lines(self):
        answer, _ = ask(self.mail("l1"), site="www.lemonade.com")
        self.assertEqual(answer, {"found": True, "code": CODE})

    def test_any_line_ending_reads_the_same(self):
        for html in (DO_HTML, SNAPPT_HTML, LEMONADE_HTML):
            for ending in ("\n", "\r\n", "\r"):
                authentication._used.clear()
                sent = html.replace("\r\n", "\n").replace("\n", ending)
                answer, _ = ask(self.mail("l2", html=sent), site="lemonade.com")
                self.assertEqual(answer, {"found": True, "code": CODE}, repr(ending))
                authentication._used.clear()
                answer, _ = ask(self.mail("l3", html=None, plain=f"Your sign-in code:{ending}{ending}{CODE}{ending}Bye"),
                                site="lemonade.com")
                self.assertEqual(answer, {"found": True, "code": CODE}, repr(ending))

    def test_a_declared_sender_names_the_service_itself(self):
        acct = Account([self.mail("l4")])
        with mock.patch.dict(mail.accounts, {ME: acct}, clear=True):
            asked = {"sender": "maya.ai@lemonade.com", "since": time.time() * 1000 - 120_000}
            self.assertEqual(authentication.authentication_code(service="Elsewhere", **asked)["checked"],
                             {"listed": 1, "service": 1})
            self.assertEqual(authentication.authentication_code(service="lemonade", **asked), {"found": True, "code": CODE})


class Codes(unittest.TestCase):
    def test_label_patterns(self):
        for text in (f"Your verification code is {CODE}.", f"{CODE} is your Example code",
                     f"Security code:\n\n  {CODE}\n", f"Use code {CODE} to sign in", f"Your one-time passcode: {CODE}"):
            self.assertEqual(authentication.verification_code(text), CODE, text)

    def test_never_a_general_number(self):
        for text in ("Your order 12345678 shipped on 2026-12-19", "Invoice 4821 for $1200",
                     "Verification code\nHi, call 5551234 or 5559876"):
            self.assertIsNone(authentication.verification_code(text), text)

    def test_two_codes_is_none(self):
        self.assertIsNone(authentication.verification_code("Your code is 111111. Your old code was 222222."))


if __name__ == "__main__":
    unittest.main()
