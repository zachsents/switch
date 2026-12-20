#!/usr/bin/env python3
"""Google Drive: a file on the person's Drive, and a link anyone with it can open, in one step.

`upload` takes a file or folder on this server, a blob, or a path on any Mac (that Mac's appendage sends it here with
transfer_file), zips a folder, and puts it in a "Switchboard" folder on the account's Drive: resumably, so a dropped
connection picks up where it was, and checked against Drive's MD5 so every byte arrived. Then it shares it view-only
with anyone who has the link (not findable by search) and opens that link from outside, signed out, before it answers
with it. Nobody is told anything: the link goes wherever the caller sends it. `share` turns a file's link on or off,
`trash` takes a file's link down and puts it in the Drive's trash (a trashed file
still opens by its link until it's deleted for good, so the link comes off first), `files` lists what it has uploaded, `accounts` the connected
Drives.

Scope drive.file only: on the Drive it sees and changes nothing but the files and folders it made itself. Connecting an
account is `connect`, a consent URL that works in any browser, the person's phone included; Google sends it back to
the core's callback, which calls `finish`. Secrets never touch the log (google_oauth.py): the OAuth client and each
account's refresh token live in `secrets.json` in its own `SB_HOME`.

An upload is a job that outlasts the call asking for it (a big one takes longer than the ten minutes a call may): the
call answers the job as it stands before then, and `upload_status` or the brain follow it to its end.

What it records: each upload as `drive-upload:<id>` in drive/uploads (its state, and the file's id, link and MD5 once
done), each file as `drive-file:<id>` in drive/files (`gone` once trashed), each account as
`drive-account:<account>` in drive/accounts, an ask in asks when an account's access dies, and a heartbeat of itself
in vitals/google-drive every 15 minutes.
"""

import hashlib
import html
from http import client as httpclient
import json
import mimetypes
import os
import re
import shutil
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile

import refusals
import sbmcp
import reconnect
import switch_core
from server import part, home as home_of
from google_oauth import CONNECT, OPENS, SWITCH, Disconnected, Google, TokenError

INSTANCE = os.environ.get("SB_INSTANCE", "google-drive@dev")
HOME = home_of("drive")
os.makedirs(HOME, mode=0o700, exist_ok=True)
MACHINE = INSTANCE.split("@", 1)[-1]
RECEIVER = os.environ.get("DRIVE_RECEIVER") or (("macos@" if sys.platform == "darwin" else "server@") + MACHINE)
"""The appendage a Mac sends files to for this one: the keeper of the machine it runs on (the server's, or this Mac's)."""
KEYCHAIN = "switchboard-google-drive"
SCOPE = "https://www.googleapis.com/auth/drive.file"
API = os.environ.get("DRIVE_API", "https://www.googleapis.com/drive/v3")
UPLOAD = os.environ.get("DRIVE_UPLOAD", "https://www.googleapis.com/upload/drive/v3/files")
VIEW = os.environ.get("DRIVE_VIEW", "https://drive.google.com")
ROOT = os.environ.get("DRIVE_FOLDER", "Switchboard")
FOLDER_MIME = "application/vnd.google-apps.folder"
FILE_FIELDS = "id,name,size,mimeType,md5Checksum,webViewLink,webContentLink,createdTime,parents,trashed,permissionIds"
CHUNK = int(os.environ.get("DRIVE_CHUNK", str(16 * 1024 * 1024)))
"""Bytes per request of an upload: a multiple of 256 KiB, as Drive asks."""
HEARTBEAT_S = 15 * 60
QUOTA_EVERY_S = 6 * 3600
BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"

app = part("drive", {"connect": "drive_connect", "accounts": "drive_accounts"})
app.event("file", "A file it put on a Drive: uploaded, or its sharing changed", stream="drive/files", kind="observation")
app.event("file.gone", "A file it uploaded was trashed", stream="drive/files", kind="gone")
app.event("account", "A connected Drive: whether it still works, and its storage", stream="drive/accounts", kind="observation")
app.event("ask", "Something the person must do: connect a Drive again", stream="asks", kind="ask")
app.event("heartbeat", "How the sense itself is", stream="vitals/google-drive", kind="observation", retention="signal")

google = Google(INSTANCE, HOME, KEYCHAIN, [SCOPE])
lock = threading.RLock()
wake = threading.Event()


def log(msg):
    print(msg, file=sys.stderr, flush=True)


def slug(address):
    """An account's key in entity ids: me@example.com is me-example-com."""
    return re.sub(r"[^a-z0-9]+", "-", address.lower()).strip("-")


def human(n):
    for unit in ("bytes", "KB", "MB", "GB"):
        if n < 1000 or unit == "GB":
            return f"{n:.0f} {unit}" if unit == "bytes" else f"{n:.1f} {unit}"
        n /= 1000


# State: the default account and the folders made on each Drive. Nothing secret.

STATE = os.path.join(HOME, "state.json")


def load_state():
    try:
        with open(STATE) as f:
            return json.load(f)
    except (FileNotFoundError, ValueError):
        return {}


state = {"default": None, "folders": {}, **load_state()}


def save_state():
    with lock:
        with open(STATE + ".new", "w") as f:
            json.dump(state, f)
        os.replace(STATE + ".new", STATE)


# HTTP


class HttpError(Exception):
    def __init__(self, status, body):
        super().__init__(f"HTTP {status}: {body[:400]}")
        self.status, self.body = status, body

    @property
    def reason(self):
        try:
            return json.loads(self.body)["error"]["errors"][0]["reason"]
        except (ValueError, KeyError, IndexError, TypeError):
            return None

    @property
    def message(self):
        try:
            return json.loads(self.body)["error"]["message"]
        except (ValueError, KeyError, TypeError):
            return self.body[:300]


RETRY = {429, 500, 502, 503, 504}


def http(method, url, token, body=None, params=None, headers=None, timeout=60, raw=False):
    """One call to Google's API, tried again on its passing failures (rate limits, 5xx, a dropped connection)."""
    if params:
        url += "?" + urllib.parse.urlencode({k: v for k, v in params.items() if v is not None})
    head = {"Accept": "application/json", "Authorization": f"Bearer {token}", **(headers or {})}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        head["Content-Type"] = "application/json; charset=UTF-8"
    for attempt in range(5):
        req = urllib.request.Request(url, data=data, headers=head, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as res:
                if raw:
                    return res
                got = res.read()
                return json.loads(got) if got else {}
        except urllib.error.HTTPError as e:
            err = HttpError(e.code, e.read().decode(errors="replace"))
            if e.code not in RETRY and err.reason not in ("rateLimitExceeded", "userRateLimitExceeded") or attempt == 4:
                raise err from None
        except (urllib.error.URLError, TimeoutError, ConnectionError, httpclient.HTTPException) as e:
            if attempt == 4:
                raise RuntimeError(f"couldn't reach Google ({e})") from None
        time.sleep(min(2 ** attempt, 20))


# Accounts


class Account:
    def __init__(self, address):
        self.address = address
        self.key = slug(address)
        self.entity = f"drive-account:{self.key}"
        self.access_token = None
        self.expires_at = 0
        self.connected = True
        self.error = None
        self.quota = None
        self.quota_at = 0
        self.reported = None
        self.reported_at = 0
        self.asked = False
        self.folder_lock = threading.Lock()

    def token(self):
        if self.access_token and time.time() < self.expires_at - 120:
            return self.access_token
        try:
            self.access_token, lasts = google.access(self.address)
        except Disconnected as e:
            self.connected, self.error = False, str(e)
            report(self)
            ask_reconnect(self)
            raise RuntimeError(f"{self.address} isn't connected anymore ({e}): I've put connecting it again in the user's queue") from None
        self.expires_at = time.time() + lasts
        return self.access_token

    def call(self, method, path, body=None, **params):
        try:
            return http(method, f"{API}/{path}", self.token(), body, params)
        except HttpError as e:
            e.account = self.address  # the account Google said no to, which a refusal names (refusals.py)
            raise


accounts = {}
"""Connected accounts by address: every Google connection holding drive.file, read again by load_accounts."""


def load_accounts():
    """Takes up every connected account not known yet. The connections can't be read until the server's handshake is
    done, which is after import, and a consent the core finishes never comes through finish here: so this reads them
    again in the loop and whenever an account asked for (or any) is missing."""
    found = google.stored()
    with lock:
        for a in sorted(found):
            accounts.setdefault(a, Account(a))


def known(address):
    a = address.strip().lower()
    return any(a in (acct.address.lower(), acct.key) for acct in list(accounts.values()))


def find_account(address=None):
    if not (known(address) if address else accounts):
        load_accounts()
    with lock:
        if address:
            a = address.strip().lower()
            for acct in accounts.values():
                if a in (acct.address.lower(), acct.key):
                    return acct
            raise ValueError(f"no Drive connected for {address} (connected: {', '.join(sorted(accounts)) or 'none'}); "
                             "connect gives a link to connect it")
        if not accounts:
            raise ValueError("no Drive is connected yet: connect gives the link the user opens to connect one")
        if state.get("default") in accounts:
            return accounts[state["default"]]
        if len(accounts) == 1:
            return next(iter(accounts.values()))
        raise ValueError(f"say which Drive: {', '.join(sorted(accounts))}")


def report(acct, force=False):
    """The account's own observation: connected or not, and its storage. Recorded when that changes, and every few hours."""
    facts = {"address": acct.address, "connected": acct.connected, "error": acct.error,
             "default": state.get("default") == acct.address, "scope": "drive.file"}
    if acct.quota:
        facts.update(storage_used=int(acct.quota.get("usage", 0)), storage_limit=int(acct.quota["limit"]) if acct.quota.get("limit") else None)
    if facts == acct.reported and not force and time.time() - acct.reported_at < QUOTA_EVERY_S:
        return
    acct.reported, acct.reported_at = facts, time.time()
    if acct.connected:
        used = facts.get("storage_used")
        limit = facts.get("storage_limit")
        room = f", {human(used)} of {human(limit)} used" if used is not None and limit else ""
        summary = f"{acct.address}'s Drive: connected for uploads{room}"
    else:
        summary = f"{acct.address}'s Drive: disconnected ({acct.error})"
    app.emit("account", {"entity": acct.entity, "summary": summary, "facts": {**facts, "checked_at": int(time.time() * 1000)}},
             about=[acct.entity])


def check(acct):
    """Whether the account still works (a token and a small call), and its storage now and then."""
    try:
        if time.time() - acct.quota_at > QUOTA_EVERY_S or not acct.connected:
            acct.quota = acct.call("GET", "about", fields="storageQuota").get("storageQuota")
            acct.quota_at = time.time()
        else:
            acct.token()
        acct.connected, acct.error, acct.asked = True, None, False
    except RuntimeError as e:
        if not acct.connected:
            return  # token() recorded it and asked
        log(f"{acct.address}: {e}")
        return
    except (HttpError, TokenError, OSError, ValueError) as e:
        # Google or the network having a bad moment isn't the account dying: try again next time.
        log(f"{acct.address}: {e}")
        return
    report(acct)


def ask_reconnect(acct):
    """Puts connecting a dead account again in the person's queue: one card an account for all its senses
    (reconnect.py), so an account Gmail already asked about gets none from here; it closes itself when it's back."""
    if acct.asked:
        return

    def emit(ask_id):
        try:
            link = google.consent_url(acct.address)
        except (RuntimeError, OSError) as e:
            log(f"{acct.address}: can't make a link to connect it again ({e}); I'll try next time")
            return False
        app.emit("ask", {
            "type": "task",
            "text": (f"Google stopped letting me use **{acct.address}** ({acct.error}): its Drive, Gmail and Sheets. "
                     "Connect it again from any browser, your phone's too: pick that account, then Allow."),
            "assists": [{"label": f"Connect {acct.address}", "url": link}],
            "resolve_when": f'entities | where id == "{acct.entity}" and facts.connected == true',
        }, about=[acct.entity], id=ask_id)
        return True

    if reconnect.ask(acct.address, emit):
        acct.asked = True

def heartbeat():
    live = sorted(a.address for a in accounts.values() if a.connected)
    down = sorted(a.address for a in accounts.values() if not a.connected)
    summary = (f"Uploads to {len(live)} Drive{'s' if len(live) != 1 else ''}: {', '.join(live)}" if live else "No Drive connected yet")
    if down:
        summary += f"; disconnected: {', '.join(down)}"
    app.emit("heartbeat", {"entity": "sense:google-drive", "summary": summary,
                           "facts": {"connected": live, "disconnected": down, "default": state.get("default"),
                                     "checked_at": int(time.time() * 1000)}}, about=["sense:google-drive"])


def loop():
    # periodic: the google-drive heartbeat and token check are on a clock (HEARTBEAT_S), woken early by `wake` when accounts change
    while True:
        load_accounts()
        for acct in list(accounts.values()):
            check(acct)
        heartbeat()
        wake.wait(HEARTBEAT_S)
        wake.clear()


# Folders: everything goes in Switchboard at the top of the Drive, or a folder within it.


def quoted(name):
    return name.replace("\\", "\\\\").replace("'", "\\'")


def alive(acct, folder_id):
    try:
        return not acct.call("GET", f"files/{folder_id}", fields="id,trashed", supportsAllDrives="true").get("trashed")
    except HttpError as e:
        if e.status == 404:
            return False
        raise


def folder(acct, sub=None):
    """The id of the folder an upload goes in, and its path: made when missing, remembered after."""
    parts = [ROOT] + [p.strip() for p in re.split(r"[/\\]", sub or "") if p.strip()]
    with acct.folder_lock:
        known = state["folders"].setdefault(acct.address, {})
        parent, path = "root", ""
        for part in parts:
            path = f"{path}/{part}" if path else part
            fid = known.get(path)
            if not fid or not alive(acct, fid):
                found = acct.call("GET", "files", q=f"name = '{quoted(part)}' and mimeType = '{FOLDER_MIME}' and '{parent}' in parents "
                                                    "and trashed = false", fields="files(id)", spaces="drive", pageSize=1).get("files", [])
                fid = found[0]["id"] if found else acct.call(
                    "POST", "files", {"name": part, "mimeType": FOLDER_MIME, "parents": [parent]}, fields="id")["id"]
                known[path] = fid
                save_state()
            parent = fid
        return parent, path


# Getting the file here


def mac_instance(mac):
    mac = mac.strip()
    return mac if "@" in mac else f"macos@{mac}"


def unknown_host(mac, e):
    """What a caller is told when mac names no Mac Switch has: the names that do exist."""
    hosts = [a.split("-", 1)[1] if a.startswith("macos-") else a for a in e.known if a.startswith("macos-")]
    names = ", ".join(hosts)
    return f"no Mac named {mac!r}" + (f"; use one of: {names}" if names else "") + " (mac is a machine name, or macos@<name>)"


def receive(args, work, ctx):
    """The file or folder to upload, as a local path, and where it came from."""
    path, mac, blob = args.get("path"), args.get("mac"), args.get("blob")
    if blob:
        out = os.path.join(work, safe_name(args.get("name") or "file"))
        try:
            switch_core.blob_get(blob, out, 1800)
        except (switch_core.CoreError, OSError) as e:
            raise ValueError(f"can't fetch {blob}: {e}")
        return out, blob
    if not path:
        raise ValueError("give path (on the server, or on the Mac named in mac) or blob")
    if not mac:
        local = os.path.expanduser(path)
        if not os.path.exists(local):
            raise sbmcp.Refused(f"no such file on {MACHINE}: {path} (for a file on another Mac, say which in mac)")
        return local, f"{MACHINE}:{path}"
    target = mac_instance(mac)
    if target == RECEIVER:  # on this very Mac: read it where it is, no copy
        local = os.path.expanduser(path)
        if not os.path.exists(local):
            raise sbmcp.Refused(f"no such file on {MACHINE}: {path}")
        return local, f"{MACHINE}:{path}"
    dest = os.path.join(work, safe_name(os.path.basename(path.rstrip("/")) or "upload"))
    ctx.progress(f"Bringing {os.path.basename(path.rstrip('/'))} from {target.split('@')[-1]}")
    try:
        switch_core.fetch_file(target.split("@")[-1], path, dest, 1800)
    except switch_core.NoApp as e:
        raise sbmcp.Refused(unknown_host(mac, e))
    except (switch_core.CoreError, OSError) as e:
        if str(e).startswith("no file "):  # the Mac answered: nothing at that path, the caller's to fix
            raise sbmcp.Refused(f"no such file on {target.split('@')[-1]}: {path}")
        raise ValueError(f"couldn't bring {path} from {target}: {e}")
    local = dest
    if not os.path.exists(local):
        raise ValueError(f"{target} said it sent {path}, but nothing arrived at {local}")
    return local, f"{target.split('@')[-1]}:{path}"


def safe_name(name):
    name = os.path.basename(name.strip().replace("\\", "/").rstrip("/")) or "file"
    return name if name not in (".", "..") else "file"


def zipped(folder_path, work, name=None):
    """A folder as one zip, its files under the folder's name; macOS's ._ files and .DS_Store left out."""
    base = os.path.basename(folder_path.rstrip("/")) or "folder"
    out = os.path.join(work, safe_name(name or base + ".zip"))
    if not out.lower().endswith(".zip"):
        out += ".zip"
    count = 0
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for root, dirs, files in os.walk(folder_path):
            dirs[:] = sorted(d for d in dirs if d != "__MACOSX")
            for f in sorted(files):
                if f.startswith("._") or f == ".DS_Store":
                    continue
                full = os.path.join(root, f)
                z.write(full, os.path.join(base, os.path.relpath(full, folder_path)))
                count += 1
    if not count:
        raise ValueError(f"{base} has no files in it")
    return out


def md5_of(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


# Uploading, resumably: https://developers.google.com/workspace/drive/api/guides/manage-uploads#resumable


def start_session(acct, meta, mime, size):
    res = http("POST", UPLOAD, acct.token(), meta, {"uploadType": "resumable", "fields": FILE_FIELDS, "supportsAllDrives": "true"},
               {"X-Upload-Content-Type": mime, "X-Upload-Content-Length": str(size)}, raw=True)
    location = res.headers.get("Location")
    res.close()
    if not location:
        raise RuntimeError("Drive didn't open an upload session")
    return location


def put(session, data, start, size):
    """Sends bytes from `start` (or, with none, asks where the upload stands). Its status, Range header and body."""
    u = urllib.parse.urlsplit(session)
    conn = (httpclient.HTTPSConnection if u.scheme == "https" else httpclient.HTTPConnection)(u.netloc, timeout=120)
    headers = {"Content-Length": str(len(data)),
               "Content-Range": f"bytes {start}-{start + len(data) - 1}/{size}" if data else f"bytes */{size}"}
    try:
        conn.request("PUT", u.path + (f"?{u.query}" if u.query else ""), body=data, headers=headers)
        res = conn.getresponse()
        return res.status, res.getheader("Range"), res.read()
    finally:
        conn.close()


def upto(rng):
    """The next byte Drive wants, from a 308's Range header (bytes=0-N); none received is 0."""
    return int(rng.rsplit("-", 1)[1]) + 1 if rng else 0


def send_bytes(acct, local, meta, mime, ctx, session=None, on_session=None):
    """Sends a file to Drive resumably and answers Drive's file. `session`, an upload session opened before (by a run
    cut off by a restart), is asked where it got to and carried on; `on_session` hears each session opened, to keep."""
    size = os.path.getsize(local)
    for _ in range(3):
        offset = None  # unknown: ask the session where it stands before sending
        if not session:
            session, offset = start_session(acct, meta, mime, size), 0
            if on_session:
                on_session(session)
        failures = 0
        with open(local, "rb") as f:
            # gap-filler: the sleep inside is the backoff after a failed upload chunk; Drive's resumable upload has no event for when it is ready again
            while True:
                if ctx.cancelled.is_set():
                    raise RuntimeError("cancelled before the upload finished")
                if offset is None:
                    try:
                        status, rng, body = put(session, b"", None, size)
                    except (OSError, httpclient.HTTPException) as e:
                        status, rng, body = None, None, str(e).encode()
                else:
                    f.seek(offset)
                    data = f.read(CHUNK) if offset < size else b""
                    try:
                        status, rng, body = put(session, data, offset, size)
                    except (OSError, httpclient.HTTPException) as e:
                        status, rng, body = None, None, str(e).encode()
                if status in (200, 201):
                    return json.loads(body)
                if status == 308:
                    offset, failures = upto(rng), 0
                    ctx.progress(f"Uploaded {human(offset)} of {human(size)}", offset, size)
                    continue
                if status in (404, 410):
                    log(f"upload session for {meta['name']} expired at {human(offset or 0)}; starting a new one")
                    session = None
                    break
                if status is not None and status not in RETRY:
                    raise HttpError(status, body.decode(errors="replace"))
                failures += 1
                if failures > 6:
                    raise RuntimeError(f"Drive kept failing at {human(offset or 0)} of {human(size)}: {body[:200].decode(errors='replace')}")
                time.sleep(min(2 ** failures, 30))
                offset = None  # ask where it got to before sending more
    raise RuntimeError("Drive's upload session kept expiring")


# Sharing


def link_on(acct, file_id):
    try:
        acct.call("POST", f"files/{file_id}/permissions", {"type": "anyone", "role": "reader", "allowFileDiscovery": False},
                  supportsAllDrives="true", fields="id")
    except HttpError as e:
        if e.status == 403:
            raise RuntimeError(f"{acct.address}'s Drive won't share by link ({e.reason}: {e.message}); a Workspace's sharing "
                               "policy may keep files inside its domain") from None
        raise


def link_off(acct, file_id):
    try:
        acct.call("DELETE", f"files/{file_id}/permissions/anyoneWithLink", supportsAllDrives="true")
    except HttpError as e:
        if e.status != 404:
            raise


def signed_out_view(file_id, name):
    """One look at the file's link as a stranger would: no cookies, no account. True when Drive shows the file, False
    when it asks to sign in or refuses (Drive answers a closed link with a sign-in redirect or a 401), None when Drive
    couldn't be reached."""
    url = f"{VIEW}/file/d/{file_id}/view"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": BROWSER, "Accept-Language": "en"})
        with urllib.request.urlopen(req, timeout=30) as res:
            host = urllib.parse.urlsplit(res.geturl()).netloc
            page = res.read(400_000).decode(errors="replace")
            return res.status == 200 and "accounts.google.com" not in host and (
                name in page or html.escape(name) in page or json.dumps(name)[1:-1] in page)
    except urllib.error.HTTPError as e:
        return False if e.code in (401, 403, 404) else None
    except (urllib.error.URLError, TimeoutError, ConnectionError, httpclient.HTTPException):
        return None


def signed_out_download(file_id):
    """One signed-out try of the file's download link: True when Drive serves it (or its large-file warning), False
    when it sends a stranger to sign in or refuses, None when Drive couldn't be reached. Reads none of the file."""
    try:
        req = urllib.request.Request(f"{VIEW}/uc?id={file_id}&export=download", headers={"User-Agent": BROWSER})
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.status == 200 and "accounts.google.com" not in urllib.parse.urlsplit(res.geturl()).netloc
    except urllib.error.HTTPError as e:
        return False if e.code in (401, 403, 404) else None
    except (urllib.error.URLError, TimeoutError, ConnectionError, httpclient.HTTPException):
        return None


def opens_signed_out(file_id, name):
    """Whether the link opens the file signed out, looked at until it does (sharing takes a moment to reach the link)
    or six looks pass: True, False as last seen, or None if Drive was never reachable."""
    seen = None
    for attempt in range(6):
        seen = signed_out_view(file_id, name)
        if seen:
            return True
        time.sleep(2 + attempt * 2)
    return seen


def closes_signed_out(file_id, name):
    """Whether a link taken down has stopped opening the file for a stranger: its page and its download both refuse,
    on two looks in a row. Google's servers catch up at their own pace (a page stayed open for under a minute after
    the download closed, Nov 13), so it looks for about a minute: True, False if it still opened at the last look, or
    None if Drive was never reachable."""
    streak, seen = 0, None
    for attempt in range(8):
        looks = (signed_out_view(file_id, name), signed_out_download(file_id))
        seen = None if None in looks else not any(looks)
        streak = streak + 1 if seen else 0
        if streak == 2:
            return True
        time.sleep(3 + attempt * 2)
    return seen


def file_id_of(file):
    """A file's id from its id, its drive-file:<id> entity, or any Drive link to it."""
    file = (file or "").strip()
    m = re.search(r"/d/([A-Za-z0-9_-]{10,})", file) or re.search(r"[?&]id=([A-Za-z0-9_-]{10,})", file)
    if m:
        return m.group(1)
    file = file.removeprefix("drive-file:")
    if not re.fullmatch(r"[A-Za-z0-9_-]{10,}", file):
        raise ValueError(f"not a Drive file id or link: {file}")
    return file


def describe(acct, f, extra=None):
    shared = "anyoneWithLink" in (f.get("permissionIds") or [])
    return {
        "file_id": f["id"], "entity": f"drive-file:{f['id']}", "name": f.get("name"), "size": int(f.get("size") or 0),
        "account": acct.address, "link": f.get("webViewLink") or f"{VIEW}/file/d/{f['id']}/view",
        "download": f.get("webContentLink"), "shared": "anyone with the link" if shared else "private",
        "md5": f.get("md5Checksum"), "created": f.get("createdTime"), **(extra or {}),
    }


def observe(acct, facts, about=()):
    entity = facts["entity"]
    where = f" in {facts['folder']}" if facts.get("folder") else ""
    summary = (f"{facts['name']} ({human(facts['size'])}) on {acct.address}'s Drive{where}, "
               + ("shared with anyone who has the link" if facts["shared"] != "private" else "private"))
    app.emit("file", {"entity": entity, "summary": summary, "facts": {k: v for k, v in facts.items() if k != "entity"}},
             about=list(dict.fromkeys([entity, acct.entity, *about])))


def get_file(acct, file_id):
    try:
        return acct.call("GET", f"files/{file_id}", fields=FILE_FIELDS, supportsAllDrives="true")
    except HttpError as e:
        if e.status == 404:
            raise refusals.NotFound(f"no file {file_id} that I can reach on {acct.address}'s Drive: I only see files I "
                                    "uploaded myself (scope drive.file)") from None
        raise


# Actions


# Uploads: each one a job that outlasts the call asking for it. A big one takes longer than a tool call may (ten
# minutes): the call waits for it up to WAIT_S, then answers with the job as it stands, and the job carries on. Each
# job is drive-upload:<id> in drive/uploads, emitted as its state changes (receiving, zipping, uploading, sharing,
# done, failed), so a caller can wait on its end in the brain; upload_status waits on it too. Jobs are kept in
# uploads.json with their upload session, so one cut off by a restart carries on where Drive has it.

MAX_WAIT_S = 540
"""The longest a call waits for its upload before answering with the job: before the ten minutes a tool call may take."""
WAIT_S = MAX_WAIT_S
"""How long upload waits when not told."""
KEEP_S = 3 * 86400
"""An ended job is kept this long, for upload_status and for the same upload asked again."""
SAME_S = 30 * 60
"""The same upload asked again this soon after it was done answers the one done, unless asked `again`."""
EMIT_EVERY_S = 300
POLL_S = 1
JOBS = os.path.join(HOME, "uploads.json")
ACTIVE = ("queued", "receiving", "zipping", "uploading", "verifying", "sharing")
RESTARTS = 3
ACCOUNTS_WAIT_S = 300
"""How long uploads a restart cut off wait for their accounts to be readable again before carrying on."""
ACCOUNTS_RETRY_S = 2
app.event("upload", "An upload to a Drive: how it stands, and the file once it's there", stream="drive/uploads", kind="observation")

jobs = {}
"""Upload jobs by id."""
controls = {}
"""A running job's cancel event, by id."""


def load_jobs():
    try:
        with open(JOBS) as f:
            got = json.load(f)
    except (FileNotFoundError, ValueError):
        return {}
    cutoff = time.time() - KEEP_S
    return {k: j for k, j in got.items() if j.get("state") in ACTIVE or (j.get("ended") or 0) / 1000 > cutoff}


def save_jobs():
    with lock:
        cutoff = time.time() - KEEP_S
        for k in [k for k, j in jobs.items() if j["state"] not in ACTIVE and (j.get("ended") or 0) / 1000 < cutoff]:
            del jobs[k]
        with open(JOBS + ".new", "w") as f:
            json.dump(jobs, f)
        os.replace(JOBS + ".new", JOBS)


def job_view(job):
    """A job as a caller sees it: its state, how far, and the file's facts once it's done."""
    out = {"upload": job["id"], "upload_entity": job["entity"], "state": job["state"], "progress": job.get("said")}
    if job.get("size"):
        out["size"] = job["size"]
    if job.get("sent") is not None and job["state"] == "uploading":
        out["sent"] = job["sent"]
    if job["state"] == "done":
        out.update(job.get("result") or {})
    if job["state"] == "failed":
        out["error"] = job.get("error")
    return out


def emit_job(job, force=False):
    if not force and time.time() - job.get("_emitted", 0) < EMIT_EVERY_S:
        return
    job["_emitted"] = time.time()
    view = job_view(job)
    facts = {k: v for k, v in view.items() if k not in ("upload_entity", "entity")}
    if view.get("entity"):
        facts["file_entity"] = view["entity"]
    facts.update({"name": job.get("title"), "source": job.get("source"), "account": job.get("account"),
                  "started": job["started"], "ended": job.get("ended"), "for_work": job.get("work")})
    title = job.get("title") or os.path.basename((job["args"].get("path") or "").rstrip("/")) or job["args"].get("blob") or "a file"
    word = {"done": "uploaded", "failed": f"failed: {job.get('error')}"}.get(job["state"], job.get("said") or job["state"])
    about = [job["entity"], *([f"drive-file:{job['result']['file_id']}"] if job.get("result") else []),
             *(job["args"].get("about") or [])]
    app.emit("upload", {"entity": job["entity"], "summary": f"Upload of {title} to {job.get('account')}'s Drive: {word}",
                        "facts": facts}, about=list(dict.fromkeys(about)))


def set_state(job, state, said=None):
    with lock:
        job["state"] = state
        if said:
            job["said"] = said
        if state not in ACTIVE:
            job["ended"] = int(time.time() * 1000)
        save_jobs()
    emit_job(job, force=True)


class JobCtx:
    """What an upload's steps report to: the job, not the call that started it (which may have answered by then)."""

    def __init__(self, job, cancelled):
        self.job, self.cancelled, self.work = job, cancelled, job.get("work")

    def progress(self, message, done=None, total=None):
        with lock:
            self.job["said"] = str(message)
            if done is not None:
                self.job["sent"] = done
        emit_job(self.job)


def same_key(args, address):
    """What makes two asks the same upload: where it comes from, its name, Drive, folder, sharing and conversion."""
    return json.dumps([args.get("path"), args.get("mac"), args.get("blob"), args.get("name"), address,
                       args.get("folder_name"), bool(args.get("link", True))] + ([True] if args.get("convert") else []))


GOOGLE_TYPES = {
    "application/vnd.google-apps.spreadsheet": (".xlsx", ".xls", ".ods", ".csv", ".tsv"),
    "application/vnd.google-apps.document": (".docx", ".doc", ".odt", ".rtf", ".txt", ".md", ".html", ".htm"),
    "application/vnd.google-apps.presentation": (".pptx", ".ppt", ".odp"),
}
"""What a file becomes when it's converted: a Google Sheet, Doc or Slides, by its extension."""


def google_type(title):
    """The Google type a file of this name converts to, or a refusal naming what converts."""
    ext = os.path.splitext(title)[1].lower()
    for kind, exts in GOOGLE_TYPES.items():
        if ext in exts:
            return kind
    raise sbmcp.Refused(f"{title} can't become a Google Sheet, Doc or Slides: convert takes "
                        + ", ".join(e for exts in GOOGLE_TYPES.values() for e in exts))


def start_job(job):
    cancelled = threading.Event()
    controls[job["id"]] = cancelled
    threading.Thread(target=run_job, args=(job, cancelled), daemon=True, name=f"drive-upload-{job['id']}").start()


def run_job(job, cancelled):
    work = os.path.join(HOME, "incoming", job["id"])
    try:
        out = do_upload(job, JobCtx(job, cancelled), work)
        with lock:
            job["result"] = out
        set_state(job, "done", "Done")
    except Exception as e:  # noqa: BLE001  (every failure is the job's end, said in its record)
        log(f"upload {job['id']} failed: {e}")
        with lock:
            e = refusals.of(e) or e  # Google's no to an id or account the caller gave is the caller's (refusals.py)
            job["error"] = str(e) or e.__class__.__name__
            job["kind"] = "refused" if isinstance(e, sbmcp.Refused) else "invalid" if isinstance(e, ValueError) else "error"
        set_state(job, "failed")
    finally:
        controls.pop(job["id"], None)
        shutil.rmtree(work, ignore_errors=True)


def do_upload(job, ctx, work):
    args = job["args"]
    acct = find_account(job["account"])
    local = job.get("local")
    if not (local and os.path.isfile(local) and os.path.getsize(local) == job.get("size")):
        # Nothing staged to upload: from what a run before this one received, or from the file itself.
        with lock:
            job.pop("session", None)
        got = job.get("received") or {}
        if got.get("local") and os.path.exists(got["local"]):
            local, source = got["local"], got["source"]
            os.makedirs(work, mode=0o700, exist_ok=True)
            zip_cut = os.path.join(work, safe_name(args.get("name") or os.path.basename(local.rstrip("/")) + ".zip"))
            if os.path.isdir(local) and os.path.isfile(zip_cut):  # a zip a restart cut off: made again below
                os.remove(zip_cut)
        else:
            shutil.rmtree(work, ignore_errors=True)
            os.makedirs(work, mode=0o700)
            set_state(job, "receiving", "Getting the file")
            local, source = receive({k: args.get(k) for k in ("path", "mac", "blob", "name")}, work, ctx)
            with lock:  # here now: a restart from here on doesn't fetch it again
                job["received"] = {"local": local, "source": source}
                save_jobs()
        if os.path.isdir(local):
            set_state(job, "zipping", f"Zipping {os.path.basename(local.rstrip('/'))}")
            local = zipped(local, work, args.get("name"))
            title = os.path.basename(local)
        else:
            title = safe_name(args.get("name") or os.path.basename(local))
        with lock:
            job.update({"local": local, "source": source, "title": title, "size": os.path.getsize(local)})
    title, size = job["title"], job["size"]
    mime = mimetypes.guess_type(title)[0] or "application/octet-stream"
    parent, where = folder(acct, args.get("folder_name"))
    meta = {"name": title, "parents": [parent], **({"description": args["description"]} if args.get("description") else {})}
    if args.get("convert"):
        # Drive converts it on the way in: the file is a Google Sheet, Doc or Slides, named without the extension.
        meta.update(mimeType=google_type(title), name=os.path.splitext(title)[0])
    set_state(job, "uploading", f"Uploading {title} ({human(size)}) to {acct.address}'s Drive")

    def keep(session):
        with lock:
            job["session"] = session
            save_jobs()

    f = job.get("uploaded") or send_bytes(acct, local, meta, mime, ctx, session=job.get("session"), on_session=keep)
    with lock:  # on Drive now: a restart from here on checks and shares it, never sends it again
        job["uploaded"] = f
        save_jobs()
    set_state(job, "verifying", "Checking every byte arrived (MD5)")
    local_md5 = md5_of(local)
    verified = bool(f.get("md5Checksum"))  # a converted file has no MD5 of its own to check against
    if f.get("md5Checksum") and f["md5Checksum"] != local_md5:
        acct.call("PATCH", f"files/{f['id']}", {"trashed": True}, supportsAllDrives="true")
        raise RuntimeError(f"Drive's copy of {title} doesn't match what I sent (MD5 {f['md5Checksum']} vs {local_md5}); I trashed it")
    signed_out = None
    if args.get("link", True):
        set_state(job, "sharing", "Sharing it by link")
        link_on(acct, f["id"])
        f = get_file(acct, f["id"])
        ctx.progress("Opening the link signed out")
        signed_out = opens_signed_out(f["id"], title)
    facts = describe(acct, f, {"folder": where, "source": job.get("source"), "md5_verified": verified, "opens_signed_out": signed_out,
                               "uploaded_at": int(time.time() * 1000), "for_work": job.get("work"), "upload": job["id"]})
    about = args.get("about")
    observe(acct, facts, [about] if isinstance(about, str) else about or ())
    out = {k: facts[k] for k in ("link", "download", "name", "size", "account", "folder", "shared", "opens_signed_out",
                                 "md5_verified", "md5", "file_id", "entity")}
    if args.get("convert"):
        out["converted_to"] = f.get("mimeType")
    if args.get("link", True) and not signed_out:
        out["warning"] = "Sharing is on, but the link didn't open signed out when I tried: check it before sending it"
    return out


def follow(job, wait_s, ctx):
    """Waits on a job up to `wait_s` for the asker (saying how it goes), then answers how it stands. An upload that
    failed fails the call, as it always has; one still going answers its handle."""
    deadline = time.time() + max(0, min(float(wait_s), MAX_WAIT_S))
    said = None
    # gap-filler: the upload runs in its own thread with no completion callback to the call; looked at each second, at most MAX_WAIT_S
    while job["state"] in ACTIVE and time.time() < deadline and not (ctx and ctx.cancelled.is_set()):
        if ctx and job.get("said") and job["said"] != said:
            said = job["said"]
            ctx.progress(said)
        time.sleep(POLL_S)
    if job["state"] == "failed":
        raise {"refused": sbmcp.Refused, "invalid": ValueError}.get(job.get("kind"), RuntimeError)(job["error"])
    out = job_view(job)
    if job["state"] in ACTIVE:
        out["note"] = (f"Still going, and it carries on by itself: upload_status with upload {job['id']} waits on it, or "
                       f"expect when a google.drive.upload event for {job['entity']} (payload.data.entity) has payload.data.facts.state "
                       "done or failed. Done carries file_id, link and md5. Don't upload it again.")
    return out


def upload(ctx=None, path=None, mac=None, blob=None, name=None, account=None, folder_name=None, link=True, about=None,
           description=None, wait_seconds=None, again=False, convert=False):
    acct = find_account(account)
    args = {"path": path, "mac": mac, "blob": blob, "name": name, "folder_name": folder_name, "link": link,
            "about": [about] if isinstance(about, str) else about, "description": description, "convert": bool(convert)}
    if not (path or blob):
        raise ValueError("give path (on the server, or on the Mac named in mac) or blob")
    if convert:
        google_type(name or os.path.basename((path or "").rstrip("/")))
    if path and not blob and (not mac or mac_instance(mac) == RECEIVER) and not os.path.exists(os.path.expanduser(path)):
        raise sbmcp.Refused(f"no such file on {MACHINE}: {path}" + ("" if mac else " (for a file on another Mac, say which in mac)"))
    key = same_key(args, acct.address)
    with lock:
        same = sorted((j for j in jobs.values() if j.get("key") == key), key=lambda j: j["started"])
        running = next((j for j in same if j["state"] in ACTIVE), None)
        recent = next((j for j in reversed(same) if j["state"] == "done" and time.time() - j["ended"] / 1000 < SAME_S), None)
        if running:
            job = running
        elif recent and not again:
            return {**job_view(recent), "note": "Already uploaded a moment ago by the same ask: this is that file "
                                                "(again: true uploads it once more)."}
        else:
            jid = uuid.uuid4().hex[:12]
            job = {"id": jid, "entity": f"drive-upload:{jid}", "state": "queued", "args": args, "key": key,
                   "account": acct.address, "work": ctx.work if ctx else None, "started": int(time.time() * 1000),
                   "said": "Starting", "restarts": 0}
            jobs[jid] = job
            save_jobs()
    if job is not running:
        emit_job(job, force=True)
        start_job(job)
    out = follow(job, WAIT_S if wait_seconds is None else wait_seconds, ctx)
    if job is running:
        out["note"] = "This upload was already under way from the same ask: this is it, not a second one. " + out.get("note", "")
    return out


def upload_status(ctx=None, upload=None, wait_seconds=0):
    with lock:
        job = jobs.get((upload or "").removeprefix("drive-upload:")) if upload else (
            max(jobs.values(), key=lambda j: j["started"]) if jobs else None)
    if not job:
        raise ValueError(f"no upload {upload} (kept {KEEP_S // 86400} days after it ends)" if upload else "no uploads yet")
    return follow(job, wait_seconds or 0, ctx)


def upload_cancel(ctx=None, upload=None):
    jid = (upload or "").removeprefix("drive-upload:")
    with lock:
        job, cancel = jobs.get(jid), controls.get(jid)
    if not job:
        raise ValueError(f"no upload {upload}")
    if job["state"] not in ACTIVE or not cancel:
        return job_view(job)
    cancel.set()
    return {**job_view(job), "note": "Stopping it: it ends failed (cancelled) at its next chunk; nothing is left on the Drive."}


def resume_uploads():
    """Takes up the uploads a restart cut off: each carries on where Drive has it, or starts again from its file; one
    cut off too often ends failed, said in its record. The connections can't be read until the server's handshake is
    done (and the core may take a moment more to answer them), so it waits for the accounts its jobs need first:
    taking a job up before then failed it with "no Drive connected" (Dec 19)."""
    with lock:
        cut = [j for j in jobs.values() if j["state"] in ACTIVE]
        keep = {j["id"] for j in cut}
    if cut:
        app._ready.wait(ACCOUNTS_WAIT_S)
    end = time.time() + ACCOUNTS_WAIT_S
    # gap-filler: the core says nothing when a restarted extension's connections become readable; read again every ACCOUNTS_RETRY_S, at most ACCOUNTS_WAIT_S
    while True:
        load_accounts()
        if all(known(j["account"]) for j in cut) or time.time() >= end:
            break
        time.sleep(ACCOUNTS_RETRY_S)
    incoming = os.path.join(HOME, "incoming")
    for d in os.listdir(incoming) if os.path.isdir(incoming) else ():
        if d not in keep:  # staged by a run no job carries on
            shutil.rmtree(os.path.join(incoming, d), ignore_errors=True)
    for job in cut:
        with lock:
            # Only restarts that cut it off with nothing gained since the last count: one that keeps moving between
            # them (deploys come often) carries on as long as it does.
            mark = [ACTIVE.index(job["state"]), job.get("sent") or 0, bool(job.get("received")), bool(job.get("uploaded"))]
            job["restarts"] = job.get("restarts", 0) + 1 if mark == job.get("mark") else 1
            job["mark"] = mark
            job["said"] = f"Carrying on after a restart (it was {job['state']})"
        if job["restarts"] > RESTARTS:
            with lock:
                job["error"] = f"cut off by a restart {RESTARTS} times without getting further; ask for it again"
            set_state(job, "failed")
            continue
        log(f"upload {job['id']} cut off while {job['state']}: carrying on")
        emit_job(job, force=True)
        start_job(job)


jobs.update(load_jobs())


ROLES = ("reader", "commenter", "writer")
EMAIL = re.compile(r"[^@\s]+@[^@\s]+\.[^@\s]+")


def people_on(acct, file_id):
    """The people a file is shared with, as Drive has them: [{email, role}]."""
    perms = acct.call("GET", f"files/{file_id}/permissions", fields="permissions(id,type,emailAddress,role)",
                      supportsAllDrives="true").get("permissions") or []
    return [{"email": p.get("emailAddress"), "role": p.get("role")} for p in perms if p.get("type") == "user"]


def share_with(acct, file_id, email, role, notify, message=None):
    try:
        acct.call("POST", f"files/{file_id}/permissions", {"type": "user", "role": role, "emailAddress": email},
                  supportsAllDrives="true", sendNotificationEmail="true" if notify else "false", fields="id",
                  **({"emailMessage": message} if notify and message else {}))
    except HttpError as e:
        if e.status in (400, 403):
            raise RuntimeError(f"{acct.address}'s Drive won't share it with {email} ({e.reason}: {e.message})") from None
        raise


def unshare_with(acct, file_id, email):
    perms = acct.call("GET", f"files/{file_id}/permissions", fields="permissions(id,type,emailAddress)",
                      supportsAllDrives="true").get("permissions") or []
    for p in perms:
        if p.get("type") == "user" and (p.get("emailAddress") or "").lower() == email.lower():
            acct.call("DELETE", f"files/{file_id}/permissions/{p['id']}", supportsAllDrives="true")


def share(ctx=None, file=None, link=None, account=None, people=None, role="reader", notify=False, message=None, remove=False):
    acct = find_account(account)
    fid = file_id_of(file)
    people = [people] if isinstance(people, str) else list(people or [])
    for email in people:
        if not EMAIL.fullmatch(email.strip()):
            raise ValueError(f"not an email address: {email}")
    if role not in ROLES:
        raise ValueError(f"role is one of {', '.join(ROLES)}")
    if link is None:
        link = None if people else True  # with people alone, the link stays as it was
    f = get_file(acct, fid)
    for email in people:
        (unshare_with(acct, fid, email.strip()) if remove else
         share_with(acct, fid, email.strip(), role, notify, message))
    if link is True:
        link_on(acct, fid)
    elif link is False:
        link_off(acct, fid)
    f = get_file(acct, fid)
    checked = ({"opens_signed_out": opens_signed_out(fid, f["name"])} if link is True else
               {"link_closed": closes_signed_out(fid, f["name"])} if link is False else {})
    facts = describe(acct, f, checked)
    observe(acct, facts)
    out = {k: facts[k] for k in ("link", "download", "name", "account", "shared", "file_id")} | checked
    if people:
        now = people_on(acct, fid)
        out["people"] = now
        has = {(p["email"] or "").lower(): p["role"] for p in now}
        wrong = [e for e in people if (e.strip().lower() in has) == bool(remove)
                 or (not remove and has.get(e.strip().lower()) not in (role, "owner"))]
        if wrong:
            out["warning"] = f"Drive doesn't show {', '.join(wrong)} as asked: check it by hand"
    if checked and True not in checked.values():
        out["warning"] = ("Sharing is on, but the link didn't open signed out when I tried" if link else
                          "The link is off, but I couldn't confirm signed out that it stopped opening") + ": check it by hand"
    return out


def trash(ctx=None, file=None, account=None):
    acct = find_account(account)
    fid = file_id_of(file)
    f = get_file(acct, fid)
    # Drive keeps serving a trashed file to anyone with its link until it's deleted for good, so the link comes off first.
    link_off(acct, fid)
    acct.call("PATCH", f"files/{fid}", {"trashed": True}, supportsAllDrives="true", fields="id")
    app.emit("file.gone", {"entity": f"drive-file:{fid}"}, about=[f"drive-file:{fid}", acct.entity])
    closed = closes_signed_out(fid, f["name"]) is True
    return {"trashed": f["name"], "file_id": fid, "account": acct.address, "link_closed": closed,
            **({"note": "Its link is taken down (its page and its download both refuse a signed-out visitor) and it's "
                        "in the Drive's trash, which Drive empties after 30 days."} if closed else
               {"warning": "It's in the Drive's trash with its link taken down, but I couldn't confirm signed out "
                           "that the link is closed: check it by hand"})}


def files(account=None, limit=25, query=None):
    acct = find_account(account)
    q = f"trashed = false and mimeType != '{FOLDER_MIME}'"
    if query:
        q += f" and name contains '{quoted(query)}'"
    got = acct.call("GET", "files", q=q, orderBy="createdTime desc", pageSize=min(int(limit), 100),
                    fields=f"files({FILE_FIELDS})", spaces="drive", supportsAllDrives="true", includeItemsFromAllDrives="true")
    return [{k: d[k] for k in ("name", "size", "link", "shared", "created", "file_id")} for d in
            (describe(acct, f) for f in got.get("files", []))]


def list_accounts():
    load_accounts()
    out = []
    for acct in accounts.values():
        check(acct)
        q = acct.quota or {}
        out.append({"address": acct.address, "connected": acct.connected, "error": acct.error,
                    "default": state.get("default") == acct.address or len(accounts) == 1,
                    "storage_used": int(q["usage"]) if q.get("usage") else None,
                    "storage_limit": int(q["limit"]) if q.get("limit") else None})
    return out


def connect(address=None, default=False):
    if SWITCH:
        from authorize import authorize  # noqa: PLC0415  (made after the server)
        if not address:
            raise ValueError("Name the existing account to authorize; a new one connects through Switch's Connect button (connections_request)")
        result = authorize(address)
        if result.get("connected") and default:
            with lock:
                state["default"] = address
                save_state()
        return {**result, "account": address}
    url = google.consent_url(address)
    with lock:
        started = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)["state"][0]
        state.setdefault("make_default", {})[started] = bool(default)
        save_state()
    opens = OPENS if SWITCH else "Opens in any browser, a phone's included: Google comes back to Switchboard's own callback, which finishes it."
    return {"url": url, "note": opens + " It asks only to add files to the Drive and see the ones it added."}


def finish(code=None, state=None, redirect_uri=None):
    states = globals()["state"]
    t = google.finish({"code": code, "state": state, "redirect_uri": redirect_uri},
                      "Drive access wasn't granted: start again from Switchboard and allow Switchboard to add files to your Drive.")
    about = http("GET", f"{API}/about", t["access_token"], params={"fields": "user(emailAddress),storageQuota"})
    address = about["user"]["emailAddress"]
    google.keep(address, t)
    with lock:
        acct = accounts.get(address) or Account(address)
        acct.access_token, acct.expires_at = t["access_token"], time.time() + t.get("expires_in", 3600)
        acct.connected, acct.error, acct.asked = True, None, False
        acct.quota, acct.quota_at = about.get("storageQuota"), time.time()
        accounts[address] = acct
        wanted = states.get("make_default", {}).pop(state or "", False)
        if wanted or not states.get("default"):
            states["default"] = address
        save_state()
    for other in accounts.values():
        report(other, force=True)
    wake.set()
    return {"address": address, "connected": True,
            "note": "I can put files on this Drive and share them by link now. I only ever see the files I put there myself, "
                    "in its Switchboard folder. You can close this tab."}


ACCOUNT = {"type": "string", "description": "Which connected Drive, like me@example.com (default: the default one; see accounts)."}
FILE = {"type": "string", "description": "The file: its id, its drive-file:<id> entity, or its link."}

app.tool(upload, name="upload", description=(
    "Put a file or folder on the user's Google Drive and get back a link anyone with it can open, in one step: from a path on "
    "a Mac (mac and path: that Mac sends it to the server first, so it must be awake), a path on the server, or a blob. "
    "A folder goes up as one zip. It lands in the Drive's Switchboard folder (or folder within it), resumably, and is "
    "checked byte for byte (MD5). With link (the default) it's shared view-only with anyone who has the link (not "
    "findable), and the link is opened signed out to prove it works before it's returned: opens_signed_out says so. "
    "Nobody is told: the link goes only where you send it, with the user's approval when it goes to someone in the user's name. "
    "It's a job that outlasts the call: the call waits for it up to wait_seconds (default and at most 540), then answers "
    "the job as it stands (state, upload id, upload_entity drive-upload:<id>) while it carries on; upload_status waits "
    "on it again, and a google.drive.upload event for that entity says when it's done (with file_id, link, md5) or "
    "failed. The same upload asked while it's running is that job, never a second one."),
    schema={"type": "object", "properties": {
        "path": {"type": "string", "description": "The file or folder: a path on the Mac named in mac, or on the server without it."},
        "mac": {"type": "string", "description": "The Mac it's on, by its machine name (or macos@<name>). Leave out for a path on the server."},
        "blob": {"type": "string", "description": "Or a blob already stored (sha256:...), with name."},
        "name": {"type": "string", "description": "Its name on Drive (default: the file's own; a folder's is <folder>.zip)."},
        "account": ACCOUNT,
        "folder_name": {"type": "string", "description": "A folder inside Switchboard to put it in, like Clients/Acme (made when missing)."},
        "link": {"type": "boolean", "description": "Share it with anyone who has the link (default true); false keeps it private."},
        "about": {"type": "array", "items": {"type": "string"}, "description": "Entities it's for, like ws:shop, put on its drive-file record."},
        "description": {"type": "string", "description": "A note on the file in Drive."},
        "wait_seconds": {"type": "number", "description": "How long to wait for it before answering with the job as it stands (default and at most 540); it carries on after."},
        "again": {"type": "boolean", "description": "Upload it again even if the same upload was done in the last 30 minutes."},
        "convert": {"type": "boolean", "description": "Make it a Google Sheet, Doc or Slides on the way in (xlsx, csv, docx, md, pptx and the like), named without its extension; default false keeps the file as it is."},
    }}, open_world=True)
app.tool(upload_status, name="upload_status", description=(
    "An upload as it stands (state, how far, and once done the file: file_id, link, md5); with wait_seconds, waits for "
    "it to end first. Without upload, the latest."), schema={"type": "object", "properties": {
        "upload": {"type": "string", "description": "Its id, or its drive-upload:<id> entity, as upload answered."},
        "wait_seconds": {"type": "number", "description": "Wait this long for it to end (default 0, at most 540)."}}}, read_only=True)
app.tool(upload_cancel, name="upload_cancel", description="Stop an upload under way: it ends failed (cancelled), with nothing left on the Drive.",
         schema={"type": "object", "properties": {"upload": {"type": "string", "description": "Its id or drive-upload:<id> entity."}},
                 "required": ["upload"]})
app.tool(share, name="share", description=(
    "Turn a file's link on (anyone with it can view) or off (link: false: only the user again), checked signed out either "
    "way; or share it with people by their Google address (people, as role: reader, commenter or writer), or take them "
    "off it (remove), then read back who Drive shows it shared with (people). Drive tells them only with notify (its "
    "email, with message); sharing with someone is in the user's name: only with the user's say. Only for files this "
    "tool uploaded."), schema={"type": "object", "properties": {
        "file": FILE, "link": {"type": "boolean", "description": "true to share by link (the default without people), false to take the link down; with people alone the link stays as it is."},
        "people": {"type": "array", "items": {"type": "string"}, "description": "Email addresses to share it with (or, with remove, take off it)."},
        "role": {"type": "string", "enum": list(ROLES), "description": "What people may do: reader (view, the default), commenter or writer."},
        "notify": {"type": "boolean", "description": "Drive emails them that it's shared (default false: nobody is told)."},
        "message": {"type": "string", "description": "With notify, words in Drive's email."},
        "remove": {"type": "boolean", "description": "Take people off it instead."},
        "account": ACCOUNT}, "required": ["file"]}, open_world=True)
app.tool(trash, name="trash", description=(
    "Take a file this tool uploaded off its link and put it in the Drive's trash (which Drive empties after 30 days), "
    "then check signed out that the link no longer opens it."),
    schema={"type": "object", "properties": {"file": FILE, "account": ACCOUNT}, "required": ["file"]}, destructive=True)
app.tool(files, name="files", description="What this tool has put on a Drive, newest first: name, size, link and whether it's shared.",
         schema={"type": "object", "properties": {
             "account": ACCOUNT, "query": {"type": "string", "description": "Words in the file's name."},
             "limit": {"type": "integer", "description": "Default 25, at most 100."}}}, read_only=True)
app.tool(list_accounts, name="accounts", description="The connected Drives: which is the default, whether each still works, and its storage.",
         schema={"type": "object", "properties": {}}, read_only=True)
app.tool(connect, name="connect", description=(
    "Connect a Google account's Drive (scope drive.file: it adds files and sees only those). "
    + (CONNECT if SWITCH else "Returns the consent URL; resolve_when on drive-account:<account with non-alphanumerics as "
       "hyphens, like me-example-com> having facts.connected == true. Google sends the browser back to Switchboard's own "
       "callback, which finishes it.")),
    schema={"type": "object", "properties": {
        "address": {"type": "string", "description": "The account to suggest on Google's chooser."},
        "default": {"type": "boolean", "description": "Make it the default Drive once connected (the first one is anyway)."}}})
app.tool(finish, name="finish", description="Finish a consent with the code Google sent back. The core's OAuth callback calls this.",
         schema={"type": "object", "properties": {"code": {"type": "string"}, "state": {"type": "string"},
                                                  "redirect_uri": {"type": "string"}}, "required": ["code", "state"]})
app.background(loop)
app.background(resume_uploads)

