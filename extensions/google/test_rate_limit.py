"""python3 -m unittest -q test_rate_limit (its check): a Gmail call refused for its rate (a 429, or a 403 for a
per-minute or per-user limit) waits and is tried again, so a burst of reads slows down instead of failing; Retry-After
is honored; only a limit still hit past the backoff window is raised and recorded; a 403 for permission is raised at
once, as is a daily quota.

The regression it holds: a task's parallel reads of receipts went over Gmail's units per minute per user, and every
call over it came back as a failed read, 35 errors in a minute and a "calls failing" surprise, though a minute's wait
would have answered them all.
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
os.environ.setdefault("SB_HOME", tempfile.mkdtemp(prefix="google-rate-"))

import mail  # noqa: E402

URL = mail.API + "/messages/1a141fc1bfe8016d?format=full"
PER_MINUTE = json.dumps({"error": {"code": 403, "message": "Quota exceeded for quota metric 'Total Query Cost' and limit "
                                   "'Units per minute per user' of service 'gmail.googleapis.com'.",
                                   "errors": [{"domain": "usageLimits", "reason": "rateLimitExceeded"}],
                                   "status": "PERMISSION_DENIED"}})
PER_DAY = json.dumps({"error": {"code": 403, "message": "Quota exceeded for quota metric 'Queries' and limit 'Queries per day'.",
                                "errors": [{"reason": "dailyLimitExceeded"}]}})
FORBIDDEN = json.dumps({"error": {"code": 403, "message": "Request had insufficient authentication scopes.",
                                  "errors": [{"reason": "insufficientPermissions"}], "status": "PERMISSION_DENIED"}})


def refusal(status, body, headers=None):
    return urllib.error.HTTPError(URL, status, "refused", headers or {}, io.BytesIO(body.encode()))


class Answer:
    def __init__(self, body):
        self.body = body

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def read(self):
        return self.body.encode()


class Clock:
    """Time that moves only when the code sleeps, and a test that sleeps too often fails instead of spinning."""

    def __init__(self):
        self.now, self.slept = 1_000_000.0, []

    def time(self):
        return self.now

    def sleep(self, s):
        self.now += max(s, 0.001)
        self.slept.append(s)
        if len(self.slept) > 2000:
            raise AssertionError("slept over 2000 times: a wait that doesn't end")


class RateLimit(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.recorded = []
        mail.paces.clear()
        patches = [mock.patch.object(mail, "now", self.clock.time), mock.patch.object(mail, "nap", self.clock.sleep),
                   mock.patch.object(mail, "record_failure", lambda *a: self.recorded.append(a)),
                   mock.patch.object(mail, "log", lambda *a: None)]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def run_with(self, answers):
        calls = []

        def urlopen(req, timeout=None):
            calls.append(req.full_url)
            a = answers.pop(0)
            if callable(a):
                a = a()
            if isinstance(a, Exception):
                raise a
            return Answer(a)
        with mock.patch.object(mail.urllib.request, "urlopen", urlopen):
            return mail.http("GET", URL, token="t"), calls

    def test_per_minute_403_is_retried_and_not_recorded(self):
        got, calls = self.run_with([refusal(403, PER_MINUTE), refusal(403, PER_MINUTE), '{"id": "m"}'])
        self.assertEqual(got, {"id": "m"})
        self.assertEqual(len(calls), 3)
        self.assertEqual(self.recorded, [])
        self.assertGreater(sum(self.clock.slept), 2)

    def test_429_honors_retry_after(self):
        got, _ = self.run_with([refusal(429, "{}", {"Retry-After": "7"}), '{"ok": true}'])
        self.assertEqual(got, {"ok": True})
        self.assertAlmostEqual(sum(self.clock.slept), 7, delta=0.5)
        self.assertEqual(self.recorded, [])

    def test_limit_lasting_past_the_window_fails(self):
        with self.assertRaises(mail.HttpError) as e:
            self.run_with([lambda: refusal(403, PER_MINUTE)] * mail.MAX_TRIES)
        self.assertEqual(e.exception.status, 403)
        self.assertEqual(len(self.recorded), 1)
        self.assertLessEqual(sum(self.clock.slept), mail.BACKOFF_S + 5)

    def test_permission_403_fails_at_once(self):
        with self.assertRaises(mail.HttpError):
            self.run_with([refusal(403, FORBIDDEN), '{"never": true}'])
        self.assertEqual(self.clock.slept, [])
        self.assertEqual(len(self.recorded), 1)

    def test_daily_quota_isnt_retried(self):
        with self.assertRaises(mail.HttpError):
            self.run_with([refusal(403, PER_DAY), '{"never": true}'])
        self.assertEqual(self.clock.slept, [])

    def test_reads_are_paced_to_the_unit_budget(self):
        # Two minutes' budget of message reads (5 units each) back to back: past the first burst, they wait their turn.
        with mock.patch.object(mail, "UNITS_PER_MINUTE", 600):
            for _ in range(240):
                self.run_with(['{}'])
        self.assertGreater(self.clock.now - 1_000_000.0, 90)
        self.assertLess(len(self.clock.slept), 1000)

    def test_failures_of_one_kind_share_a_key(self):
        self.assertEqual(mail.endpoint(URL).count("?"), 1)
        mail.failures.clear()
        emitted = []
        with mock.patch.object(mail.app, "emit", lambda *a, **k: emitted.append(a)):
            for mid in ("1a141fc1bfe8016d", "1a14704213558fbc"):
                REAL_RECORD("GET", mail.API + f"/messages/{mid}?format=full", 403, PER_MINUTE, {})
        self.assertEqual(len(emitted), 1)


REAL_RECORD = mail.record_failure

if __name__ == "__main__":
    unittest.main()
