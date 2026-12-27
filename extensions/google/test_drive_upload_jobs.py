"""python3 -m unittest -q test_drive_upload_jobs (its check): an upload is a job that outlasts the call asking for it.

The regression (Dec 19): a 3.7 GB folder upload took longer than the ten minutes a tool call may, so the caller got a
timeout though the upload went on and finished: it couldn't tell it had landed, and a retry would have put it up twice.
Now a call answers the job as it stands before then, the job's end is recorded (drive-upload:<id>, with the file's id
and MD5), the same ask while it runs is that job, and a job a restart cut off carries on in Drive's upload session.
"""
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault("SB_HOME", tempfile.mkdtemp(prefix="google-drive-"))

import drive  # noqa: E402
import sbmcp  # noqa: E402


class Ctx:
    work = "work/test"

    def __init__(self):
        self.cancelled = threading.Event()
        self.said = []

    def progress(self, message, *_):
        self.said.append(message)


class Acct:
    address = "me@example.com"
    entity = "drive-account:me-example-com"

    def call(self, *a, **k):
        return {}


class Uploads(unittest.TestCase):
    def setUp(self):
        drive.jobs.clear()
        self.dir = tempfile.mkdtemp()
        self.file = os.path.join(self.dir, "big.bin")
        with open(self.file, "wb") as f:
            f.write(b"x" * 1000)
        self.md5 = drive.md5_of(self.file)
        self.release = threading.Event()
        self.sends = []
        self.emitted = []

        def send(acct, local, meta, mime, ctx, session=None, on_session=None):
            self.sends.append({"local": local, "session": session})
            if on_session and not session:
                on_session("https://upload.example/session-1")
            ctx.progress("Uploaded 500 bytes of 1000 bytes", 500, 1000)
            if not self.release.wait(10):
                raise RuntimeError("test never released the upload")
            if ctx.cancelled.is_set():
                raise RuntimeError("cancelled before the upload finished")
            return {"id": "FILEID1234567", "name": meta["name"], "size": "1000", "md5Checksum": drive.md5_of(local)}

        def emit(name, data, **k):
            self.emitted.append((name, data))

        patches = [
            mock.patch.object(drive, "WAIT_S", 0.3),
            mock.patch.object(drive, "POLL_S", 0.05),
            mock.patch.object(drive, "find_account", return_value=Acct()),
            mock.patch.object(drive, "folder", return_value=("PARENT", "Switchboard")),
            mock.patch.object(drive, "send_bytes", side_effect=send),
            mock.patch.object(drive.app, "emit", side_effect=emit),
            mock.patch.object(drive, "load_accounts"),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(self.release.set)

    def ends(self, job_id):
        return [d for n, d in self.emitted if n == "upload" and d["entity"] == f"drive-upload:{job_id}"
                and d["facts"]["state"] in ("done", "failed")]

    def test_a_long_upload_answers_its_job_before_the_call_limit_and_records_its_end(self):
        t0 = time.time()
        out = drive.upload(Ctx(), path=self.file, link=False)
        self.assertLess(time.time() - t0, 5)
        self.assertEqual(out["state"], "uploading")
        self.assertEqual(out["upload_entity"], f"drive-upload:{out['upload']}")
        self.assertIn("carries on by itself", out["note"])
        self.assertEqual(self.ends(out["upload"]), [])

        self.release.set()
        done = drive.upload_status(Ctx(), upload=out["upload_entity"], wait_seconds=5)
        self.assertEqual(done["state"], "done")
        self.assertEqual(done["file_id"], "FILEID1234567")
        self.assertEqual(done["md5"], self.md5)
        self.assertTrue(done["md5_verified"])
        end = self.ends(out["upload"])
        self.assertEqual(len(end), 1)
        self.assertEqual(end[0]["facts"]["file_id"], "FILEID1234567")
        self.assertEqual(end[0]["facts"]["md5"], self.md5)
        self.assertTrue(any(n == "file" for n, _ in self.emitted), "the drive-file record is still made")

    def test_a_short_upload_answers_the_file_in_the_same_call(self):
        self.release.set()
        with mock.patch.object(drive, "WAIT_S", 5):
            out = drive.upload(Ctx(), path=self.file, link=False)
        self.assertEqual(out["state"], "done")
        self.assertEqual(out["file_id"], "FILEID1234567")
        self.assertEqual(out["entity"], "drive-file:FILEID1234567")

    def test_the_same_ask_again_while_it_runs_is_that_job_not_a_second_upload(self):
        first = drive.upload(Ctx(), path=self.file, link=False)
        second = drive.upload(Ctx(), path=self.file, link=False)
        self.assertEqual(first["upload"], second["upload"])
        self.assertIn("already under way", second["note"])
        self.release.set()
        drive.upload_status(Ctx(), upload=first["upload"], wait_seconds=5)
        self.assertEqual(len(self.sends), 1)
        again = drive.upload(Ctx(), path=self.file, link=False)
        self.assertEqual(again["state"], "done")
        self.assertEqual(again["upload"], first["upload"])
        self.assertEqual(len(self.sends), 1)
        drive.upload(Ctx(), path=self.file, link=False, again=True, wait_seconds=5)
        self.assertEqual(len(self.sends), 2)

    def test_a_failed_upload_fails_the_call_and_records_why(self):
        def boom(*a, **k):
            raise RuntimeError("Drive kept failing at 0 bytes of 1000 bytes")
        with mock.patch.object(drive, "send_bytes", side_effect=boom), mock.patch.object(drive, "WAIT_S", 5):
            with self.assertRaises(RuntimeError) as r:
                drive.upload(Ctx(), path=self.file, link=False)
        self.assertIn("kept failing", str(r.exception))
        failed = [d for n, d in self.emitted if n == "upload" and d["facts"]["state"] == "failed"]
        self.assertEqual(len(failed), 1)
        self.assertIn("kept failing", failed[0]["facts"]["error"])

    def test_a_missing_file_is_refused_without_a_job(self):
        with self.assertRaises(sbmcp.Refused):
            drive.upload(Ctx(), path=os.path.join(self.dir, "nope.bin"))
        self.assertEqual(drive.jobs, {})

    def test_cancel_stops_it(self):
        out = drive.upload(Ctx(), path=self.file, link=False)
        drive.upload_cancel(Ctx(), upload=out["upload"])
        self.release.set()
        with self.assertRaises(RuntimeError):
            drive.upload_status(Ctx(), upload=out["upload"], wait_seconds=5)

    def test_a_job_a_restart_cut_off_carries_on_in_its_session(self):
        out = drive.upload(Ctx(), path=self.file, link=False)
        job = drive.jobs[out["upload"]]
        self.assertEqual(job["session"], "https://upload.example/session-1")
        with open(drive.JOBS) as f:
            kept = json.load(f)[out["upload"]]
        self.assertEqual(kept["state"], "uploading")
        # The process restarts: its threads are gone, its jobs are read back from uploads.json.
        drive.jobs.clear()
        drive.jobs.update(drive.load_jobs())
        self.release.set()
        # Right after a restart its connections aren't readable yet (Dec 19: the job was taken up then and failed
        # "no Drive connected"); they are after a few reads.
        reads = []

        def load():
            reads.append(1)

        def find(address=None):
            if len(reads) < 3:
                raise ValueError(f"no Drive connected for {address} (connected: none)")
            return Acct()

        with mock.patch.object(drive, "receive", side_effect=AssertionError("staged file should be reused")), \
                mock.patch.object(drive, "load_accounts", side_effect=load), \
                mock.patch.object(drive, "find_account", side_effect=find), \
                mock.patch.object(drive, "known", side_effect=lambda a: len(reads) >= 3), \
                mock.patch.object(drive, "ACCOUNTS_RETRY_S", 0.01), \
                mock.patch.object(drive.app, "_ready", threading.Event()) as ready:
            ready.set()
            drive.resume_uploads()
            done = drive.upload_status(Ctx(), upload=out["upload"], wait_seconds=5)
        self.assertEqual(done["state"], "done")
        self.assertEqual(self.sends[-1]["session"], "https://upload.example/session-1")


    def test_a_restart_after_the_file_arrived_doesnt_fetch_it_again_and_progress_resets_the_count(self):
        class Killed(BaseException):
            """The process killed: nothing of the job runs after it, run_job's cleanup neither."""

        fetched = []

        def receive(args, work, ctx):
            fetched.append(1)
            local = os.path.join(work, "weights")
            os.makedirs(local)
            with open(os.path.join(local, "model.bin"), "wb") as f:
                f.write(b"w" * 500)
            return local, "some-mac:/remote/weights"

        def cut_zip(local, work, name=None):
            with open(os.path.join(work, name), "wb") as f:
                f.write(b"half a zip")
            raise Killed

        # Each run of the job is called right here, no thread: a killed one can't go on beside the next.
        with mock.patch.object(drive, "start_job"), mock.patch.object(drive, "receive", side_effect=receive), \
                mock.patch.object(drive, "zipped", side_effect=cut_zip):
            out = drive.upload(Ctx(), path="/remote/weights", mac="some-mac", name="w.zip", link=False, wait_seconds=0)
            job = drive.jobs[out["upload"]]
            job["restarts"], job["mark"] = drive.RESTARTS, [drive.ACTIVE.index("receiving"), 0, False, False]
            with self.assertRaises(Killed):
                drive.do_upload(job, drive.JobCtx(job, threading.Event()), os.path.join(drive.HOME, "incoming", job["id"]))
        # The process starts again, with only what was written to disk.
        drive.jobs.clear()
        drive.jobs.update(drive.load_jobs())
        job = drive.jobs[out["upload"]]
        self.assertEqual((job["state"], job["restarts"]), ("zipping", drive.RESTARTS))
        self.release.set()
        with mock.patch.object(drive, "start_job", side_effect=lambda j: drive.run_job(j, threading.Event())), \
                mock.patch.object(drive, "receive", side_effect=receive), \
                mock.patch.object(drive.app, "_ready", threading.Event()) as ready, \
                mock.patch.object(drive, "known", return_value=True):
            ready.set()
            drive.resume_uploads()
        self.assertEqual(job["state"], "done", job.get("error"))
        self.assertEqual(len(fetched), 1)
        self.assertEqual(job["restarts"], 1)

    def test_restarts_that_get_no_further_end_it(self):
        out = drive.upload(Ctx(), path=self.file, link=False, wait_seconds=0)
        job = drive.jobs[out["upload"]]
        time.sleep(0.2)
        with drive.lock:
            job["mark"] = [drive.ACTIVE.index(job["state"]), job.get("sent") or 0, bool(job.get("received")), bool(job.get("uploaded"))]
            job["restarts"] = drive.RESTARTS
        with mock.patch.object(drive, "start_job"), mock.patch.object(drive.app, "_ready", threading.Event()) as ready, \
                mock.patch.object(drive, "known", return_value=True):
            ready.set()
            drive.resume_uploads()
        self.assertEqual(job["state"], "failed")
        self.assertIn("without getting further", job["error"])


class Resume(unittest.TestCase):
    def test_send_bytes_asks_a_kept_session_where_it_got_to_and_sends_the_rest(self):
        with tempfile.NamedTemporaryFile() as f:
            f.write(b"a" * 100)
            f.flush()
            calls = []

            def put(session, data, start, size):
                calls.append((start, len(data)))
                if not data:
                    return 308, "bytes=0-59", b""
                return 200, None, json.dumps({"id": "X" * 12}).encode()

            ctx = Ctx()
            with mock.patch.object(drive, "put", side_effect=put), \
                    mock.patch.object(drive, "start_session", side_effect=AssertionError("kept session should be used")):
                got = drive.send_bytes(None, f.name, {"name": "a"}, "application/octet-stream", ctx, session="S")
        self.assertEqual(got["id"], "X" * 12)
        self.assertEqual(calls, [(None, 0), (60, 40)])

    def test_an_expired_kept_session_starts_a_new_one(self):
        with tempfile.NamedTemporaryFile() as f:
            f.write(b"a" * 10)
            f.flush()
            answers = iter([(404, None, b""), (200, None, b'{"id": "YYYYYYYYYYYY"}')])
            opened = []
            with mock.patch.object(drive, "put", side_effect=lambda *a: next(answers)), \
                    mock.patch.object(drive, "start_session", return_value="NEW"):
                got = drive.send_bytes(None, f.name, {"name": "a"}, "x", Ctx(), session="OLD", on_session=opened.append)
        self.assertEqual(got["id"], "Y" * 12)
        self.assertEqual(opened, ["NEW"])


if __name__ == "__main__":
    unittest.main()
