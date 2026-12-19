"""The core's HTTP API, as this extension reaches it: its host gives it SWITCH_URL (the core) and
SWITCH_TOKEN (its own credential). Blobs, another extension's tool, the brain's query, a
notification on the user's phone, and a file to another Mac. Standard library only.

Copied as is into each Python extension that needs it (as sbmcp.py is); keep the copies the same.
"""
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request

# What a folder or file is sent as to another Mac, run there by its macos extension's exec: that
# Mac's own SWITCH_URL and SWITCH_TOKEN fetch the blob from the core.
RECEIVE = "\n".join([
    'case $DEST in "~/"*) DEST="$HOME/$(printf %s "$DEST" | cut -c3-)" ;; esac',
    'get() { curl -fsS -H "Authorization: Bearer $SWITCH_TOKEN" "$SWITCH_URL$BLOB" "$@"; }',
    'if [ "$KIND" = folder ]; then mkdir -p "$DEST" && get | tar xzf - -C "$DEST" --strip-components 1',
    'else mkdir -p "$(dirname "$DEST")" && get -o "$DEST.part" && mv -f "$DEST.part" "$DEST"; fi',
])

# What a file or folder on another Mac is stored as, run there by its macos extension's exec: a folder as a
# gzipped tar of it, a file as is; it prints the core's answer to the store, then which it was.
SEND = "\n".join([
    'case $SRC in "~/"*) SRC="$HOME/$(printf %s "$SRC" | cut -c3-)" ;; esac',
    'if [ ! -e "$SRC" ]; then echo "no file $SRC" >&2; exit 2; fi',
    'kind=file; [ -d "$SRC" ] && kind=folder',
    'if [ $kind = folder ]; then tar czf - -C "$(dirname "$SRC")" "$(basename "$SRC")"; else cat "$SRC"; fi |',
    'curl -fsS -T - -H "Content-Type: application/octet-stream" -H "Authorization: Bearer $SWITCH_TOKEN" "$SWITCH_URL$BLOB" &&',
    "printf '\\n%s\\n' \"$kind\"",
])


class CoreError(RuntimeError):
    pass


class NoApp(CoreError):
    """The core's "No app <name>; there's <a>, <b>": no extension instance by that name (a host named wrong)."""

    def __init__(self, said):
        super().__init__(said)
        m = re.match(r"No app (\S+?);? ?(?:there's (.*))?$", said.strip())
        self.app = m.group(1) if m else ""
        self.known = [a.strip() for a in (m.group(2) or "").split(",") if a.strip()] if m else []


def _core():
    return (os.environ.get("SWITCH_URL") or os.environ.get("SWITCH_CORE") or "http://127.0.0.1:4871").rstrip("/")


def _open(method, path, body=None, content_type="text/plain", timeout=600, length=None):
    req = urllib.request.Request(_core() + path, data=body, method=method)
    token = os.environ.get("SWITCH_TOKEN")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    if body is not None:
        req.add_header("Content-Type", content_type)
    if length is not None:  # a file streamed as the body: its size, so it goes as is rather than chunked
        req.add_header("Content-Length", str(length))
    try:
        return urllib.request.urlopen(req, timeout=timeout)
    except urllib.error.HTTPError as e:
        said = e.read().decode("utf-8", "replace")
        try:
            said = json.loads(said).get("error") or said
        except (ValueError, AttributeError):
            pass
        raise CoreError(f"{method} {path.split('?')[0]}: {e.code} {str(said)[:300]}") from None
    except urllib.error.URLError as e:
        raise CoreError(f"{method} {path.split('?')[0]}: {e.reason}") from None


def blob_put(source, type=None, timeout=600):
    """A file (its path) or bytes into the core's blobs: its ref, sha256:<hash>. A file is streamed from disk, never
    held whole in memory (a multi-GB one would be)."""
    if isinstance(source, (bytes, bytearray)):
        said = _put(bytes(source), None, type, timeout)
    else:
        with open(source, "rb") as f:
            said = _put(f, os.fstat(f.fileno()).st_size, type, timeout)
    if not isinstance(said, dict) or not isinstance(said.get("hash"), str):
        raise CoreError(f"PUT /blobs: no hash in {str(said)[:200]}")
    return f"sha256:{said['hash']}"


def _put(body, length, type, timeout):
    with _open("PUT", "/blobs", body, type or "application/octet-stream", timeout, length) as r:
        return json.loads(r.read() or b"{}")


def _blob(ref, timeout):
    """A blob's response, to read as it comes."""
    return _open("GET", "/blobs/" + urllib.parse.quote(str(ref).removeprefix("sha256:")), timeout=timeout)


def blob_get(ref, dest=None, timeout=600):
    """A blob (sha256:<hash> or the hash) as bytes, or written to dest (answers dest)."""
    with _blob(ref, timeout) as r:
        if dest is None:
            return r.read()
        os.makedirs(os.path.dirname(os.path.abspath(dest)), exist_ok=True)
        part = f"{dest}.part"
        with open(part, "wb") as f:
            while chunk := r.read(1 << 20):
                f.write(chunk)
        os.replace(part, dest)
        return dest


def call(app, tool, args=None, timeout=600):
    """Another extension's tool (`<app>_<tool>`): its MCP result (content, structuredContent, isError)."""
    body = json.dumps(args or {}).encode()
    with _open("POST", f"/widgets/{app}/{tool}", body, "text/plain", timeout) as r:
        said = json.loads(r.read() or b"{}")
    return said if isinstance(said, dict) else {}


def text_of(result):
    return "\n".join(c.get("text", "") for c in result.get("content") or [] if isinstance(c, dict) and c.get("type") == "text")


def output(result):
    """A tool's result as its value: structuredContent, else its text as JSON, else the text. Raises on an error."""
    text = text_of(result)
    if result.get("isError"):
        raise CoreError(text or "the tool failed")
    if result.get("structuredContent") is not None:
        return result["structuredContent"]
    try:
        v = json.loads(text)
        return v if isinstance(v, (dict, list)) else text
    except ValueError:
        return text


def query(q, timeout=60):
    """The brain's query, in the query language (`type:… | where …`), as this extension: its rows."""
    source = os.environ.get("SWITCH_EXTENSION") or (os.environ.get("SB_INSTANCE") or "").split("@")[0]
    body = json.dumps({"q": q, "source": source}).encode()
    with _open("POST", "/query", body, "text/plain", timeout) as r:
        return json.loads(r.read() or b"{}")


def notify(title, text, timeout=60):
    """A notification on the user's phone; answers whether it went."""
    try:
        return not call("iphone", "notify", {"title": title, "body": text}, timeout).get("isError")
    except CoreError:
        return False


def machine():
    """The machine this runs on, as Switch names it."""
    return os.environ.get("SWITCH_MACHINE") or (os.environ.get("SB_INSTANCE") or "@local").split("@")[-1]


def exec_on(mac, command, env=None, timeout=900):
    """A shell command on a Mac, by its macos extension: its stdout, or CoreError with its stderr."""
    result = call(f"macos-{mac}", "exec", {"command": command, "env": env or {}, "timeout_s": timeout}, timeout + 30)
    done = result.get("structuredContent") or {}
    if result.get("isError") and text_of(result).startswith("No app "):
        raise NoApp(text_of(result))
    if result.get("isError") or done.get("code") != 0:
        raise CoreError((done.get("stderr") or "").strip() or text_of(result) or f"exec on {mac} didn't run")
    return done.get("stdout") or ""


def send_file(path, mac, dest, timeout=900):
    """A file here to dest on a Mac (this one: a copy), through the core's blobs. Answers its blob, or None here."""
    if mac in ("", "local", machine()):
        import shutil
        os.makedirs(os.path.dirname(os.path.abspath(dest)), exist_ok=True)
        shutil.copyfile(path, dest)
        return None
    ref = blob_put(path, timeout=timeout)
    exec_on(mac, RECEIVE, {"DEST": dest, "BLOB": "/blobs/" + ref.removeprefix("sha256:"), "KIND": "file"}, timeout)
    return ref


def request(target, action, args=None, timeout=600):
    """An appendage's action by its instance (`macos@<mac>`, `server@<mac>`, `name@x`) as an extension's tool: the
    {ok, output, error} it answers. `macos@` browser is the browser extension's `act`, other `macos@` actions are
    that Mac's macos extension, `name@x` is the extension `name`. A tool that failed is ok false; the core not
    answering raises CoreError."""
    name, _, on = target.partition("@")
    if name == "macos" and action == "browser":
        app, tool = "browser", "act"
    elif name == "macos":
        app, tool = f"macos-{machine() if on in ('', 'local') else on}", action
    else:
        app, tool = name, action
    result = call(app, tool, args, timeout)
    text = text_of(result)
    if result.get("isError"):
        return {"ok": False, "output": None, "error": text or f"No tool {app}_{tool}"}
    value = result.get("structuredContent")
    if value is None:
        try:
            v = json.loads(text)
            value = v if isinstance(v, (dict, list)) else text
        except ValueError:
            value = text
    return {"ok": True, "output": value, "error": None}


def fetch_file(mac, path, dest, timeout=900):
    """A file or folder on a Mac to dest here, through the core's blobs. Answers its kind, file or folder."""
    mac = machine() if mac in ("", "local") else mac
    out = exec_on(mac, SEND, {"SRC": path, "BLOB": "/blobs"}, timeout)
    said, _, kind = out.strip().partition("\n")
    try:
        ref = "sha256:" + json.loads(said)["hash"]
    except (ValueError, KeyError, TypeError):
        raise CoreError(f"{mac} didn't store {path}") from None
    kind = kind.strip() or "file"
    if kind == "folder":
        import shutil
        import subprocess
        os.makedirs(dest, exist_ok=True)
        # Streamed into tar as it comes: a folder can be gigabytes (a model's weights), more than this machine has.
        with _blob(ref, timeout) as r:
            untar = subprocess.Popen(["tar", "xzf", "-", "-C", dest, "--strip-components", "1"], stdin=subprocess.PIPE)
            try:
                shutil.copyfileobj(r, untar.stdin, 1 << 20)
            except BrokenPipeError:  # tar stopped early: its exit code says why
                pass
            finally:
                try:
                    untar.stdin.close()
                except BrokenPipeError:
                    pass
                code = untar.wait()
        if code != 0:
            raise CoreError(f"couldn't unpack {path} at {dest}")
    else:
        blob_get(ref, dest, timeout)
    return kind
