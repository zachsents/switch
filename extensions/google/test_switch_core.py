"""python3 -m unittest -q test_switch_core (its check): a file or folder moved through the core's blobs streams, so
moving one never holds it whole in memory.

The regression: an upload of a folder from a Mac (a model's 3.7 GB of weights, Dec 19) read the folder's whole tarball
into memory to hand it to tar, and the server running the extension went into swap at over 4 GB.
"""
import hashlib
import http.server
import json
import os
import sys
import tarfile
import tempfile
import threading
import tracemalloc
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import switch_core  # noqa: E402

SIZE = 24 << 20
"""Bytes moved by each test, well past what any step may hold at once."""
BOUND = 8 << 20
"""The most memory a move may take, whatever its size."""


class Blobs(http.server.BaseHTTPRequestHandler):
    """The core's /blobs, from a folder: each blob a file by its hash; both ways in 1 MiB pieces."""

    store = ""

    def log_message(self, *_):
        pass

    def do_PUT(self):
        left, h = int(self.headers["Content-Length"]), hashlib.sha256()
        part = os.path.join(self.store, "incoming")
        with open(part, "wb") as f:
            while left:
                chunk = self.rfile.read(min(left, 1 << 20))
                h.update(chunk)
                f.write(chunk)
                left -= len(chunk)
        os.replace(part, os.path.join(self.store, h.hexdigest()))
        body = json.dumps({"hash": h.hexdigest()}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = os.path.join(self.store, self.path.rsplit("/", 1)[-1])
        self.send_response(200)
        self.send_header("Content-Length", str(os.path.getsize(path)))
        self.end_headers()
        with open(path, "rb") as f:
            while chunk := f.read(1 << 20):
                self.wfile.write(chunk)


class Streams(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.store = os.path.join(self.dir.name, "blobs")
        os.makedirs(self.store)
        Blobs.store = self.store
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Blobs)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        env = {"SWITCH_URL": f"http://127.0.0.1:{self.server.server_port}", "SWITCH_TOKEN": "t"}
        self.env = mock.patch.dict(os.environ, env)
        self.env.start()

    def tearDown(self):
        self.env.stop()
        self.server.shutdown()
        self.server.server_close()
        self.dir.cleanup()

    def peak(self, work):
        tracemalloc.start()
        try:
            out = work()
            return out, tracemalloc.get_traced_memory()[1]
        finally:
            tracemalloc.stop()

    def test_a_file_put_streams(self):
        path = os.path.join(self.dir.name, "big.bin")
        with open(path, "wb") as f:
            f.write(os.urandom(SIZE))
        ref, peak = self.peak(lambda: switch_core.blob_put(path))
        with open(path, "rb") as f:
            self.assertEqual(ref, "sha256:" + hashlib.sha256(f.read()).hexdigest())
        self.assertLess(peak, BOUND, f"blob_put held {peak >> 20} MiB for a {SIZE >> 20} MiB file")

    def test_bytes_still_put(self):
        self.assertEqual(switch_core.blob_put(b"hello"), "sha256:" + hashlib.sha256(b"hello").hexdigest())

    def test_a_folder_from_a_mac_streams_into_tar(self):
        src = os.path.join(self.dir.name, "model")
        os.makedirs(src)
        with open(os.path.join(src, "weights.bin"), "wb") as f:
            f.write(os.urandom(SIZE))
        with open(os.path.join(src, "config.json"), "w") as f:
            f.write("{}")
        tarball = os.path.join(self.dir.name, "model.tgz")
        with tarfile.open(tarball, "w:gz", compresslevel=1) as t:
            t.add(src, "model")
        ref = switch_core.blob_put(tarball)
        said = json.dumps({"hash": ref.removeprefix("sha256:")}) + "\nfolder\n"
        dest = os.path.join(self.dir.name, "here", "model")
        with mock.patch.object(switch_core, "exec_on", return_value=said):
            kind, peak = self.peak(lambda: switch_core.fetch_file("mac", "~/model", dest))
        self.assertEqual(kind, "folder")
        self.assertEqual(sorted(os.listdir(dest)), ["config.json", "weights.bin"])
        self.assertEqual(os.path.getsize(os.path.join(dest, "weights.bin")), SIZE)
        self.assertLess(peak, BOUND, f"fetch_file held {peak >> 20} MiB for a {SIZE >> 20} MiB folder")

    def test_a_broken_tarball_is_an_error(self):
        ref = switch_core.blob_put(b"not a tarball" * 1000)
        said = json.dumps({"hash": ref.removeprefix("sha256:")}) + "\nfolder\n"
        with mock.patch.object(switch_core, "exec_on", return_value=said):
            with self.assertRaises(switch_core.CoreError):
                switch_core.fetch_file("mac", "~/x", os.path.join(self.dir.name, "x"))


if __name__ == "__main__":
    unittest.main()
