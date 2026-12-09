"""Use the existing browser account for the core's declared OAuth permissions."""

import http.server
import json
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import authentication
import grant
from server import app

_lock = threading.Lock()

LANDED_JS = r"""(() => {
  if (location.protocol !== "chrome-error:") return { url: location.href };
  const page = typeof loadTimeDataRaw === "object" && loadTimeDataRaw && loadTimeDataRaw.reloadButton;
  const nav = performance.getEntriesByType("navigation")[0];
  return { url: (page && page.reloadUrl) || (nav && nav.name) || "" };
})()"""
"""Where the tab was sent, read in the tab. Chrome's error page (the loopback redirect refused, as when the browser
runs on another machine than this listener) still knows the URL it couldn't load."""


def private(app_name, tool, args):
    """Credentialed local service transport; response bodies never become error messages."""
    headers = {"content-type": "application/json"}
    if os.environ.get("SWITCH_TOKEN"):
        headers["authorization"] = "Bearer " + os.environ["SWITCH_TOKEN"]
    request = urllib.request.Request((os.environ.get("SWITCH_URL") or "http://127.0.0.1:4871") + f"/widgets/{app_name}/{tool}",
                                     data=json.dumps(args).encode(), headers=headers)
    with urllib.request.urlopen(request, timeout=90) as response:
        result = json.load(response)
    if result.get("isError"):
        raise ValueError("Authentication operation failed")
    return result.get("structuredContent") or json.loads(result["content"][0]["text"])


class Tab:
    """One private background browser session; no snapshots or URLs escape this process."""
    def __init__(self, session):
        self.session = session

    def op(self, args):
        return private("browser", "act", {**args, "session": self.session})["text"]

    def snap(self):
        return json.loads(self.op({"op": "js", "code": grant.SNAP_JS}))

    def landed(self):
        return json.loads(self.op({"op": "js", "code": LANDED_JS})).get("url", "")

    def click(self, match):
        self.op({"op": "click", "match": match})


def _answers(account):
    """Whether the account's grant still works: a connection on record whose grant Google revoked or lapsed
    (invalid_grant) needs consent again, though it lacks no scope. The core hands out an access token it still holds
    until that expires, revoked or not, so Google is asked whether the token is live (tokeninfo answers 400 if not)."""
    try:
        token, _expires = app.token("google", account)
        urllib.request.urlopen("https://oauth2.googleapis.com/tokeninfo?" + urllib.parse.urlencode({"access_token": token}),
                               timeout=20).close()
        return True
    except urllib.error.HTTPError:
        return False
    except Exception:  # noqa: BLE001  (any refusal of the core's means it doesn't answer)
        return False

def authorize(account):
    with _lock:
        connections = private("connections", "list", {})["connections"]
        found = next((c for c in connections if c["provider"] == "google" and c["account"] == account), None)
        if not found:
            raise ValueError("No existing Google account")
        if not found["missing"] and _answers(account):
            return {"connected": True, "id": found["id"]}
        result, expected = {}, {"state": "", "redirect": ""}
        callback_lock = threading.Lock()

        def answer(url):
            """Finishes the consent once with Google's answer, if `url` is this consent's redirect (False if it isn't).
            The listener gets it when the browser runs on this machine; otherwise it's read from the tab (LANDED_JS)."""
            parts = urllib.parse.urlsplit(url or "")
            params = urllib.parse.parse_qs(parts.query)
            if not expected["state"] or urllib.parse.urlunsplit((*parts[:3], "", "")) != expected["redirect"] \
                    or params.get("state") != [expected["state"]]:
                return False
            with callback_lock:
                if not result:
                    try:
                        result.update(private("connections", "finish", {
                            "state": expected["state"], **{k: v[0] for k, v in params.items() if k in ("code", "error") and len(v) == 1}}))
                    except (OSError, ValueError, KeyError):
                        result["blocked"] = "authorization_failed"
            return True

        class Callback(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_GET(self):
                origin = urllib.parse.urlsplit(expected["redirect"])
                if not answer(f"{origin.scheme}://{origin.netloc}{self.path}"):
                    self.send_error(400)
                    return
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"Authorization received. You can close this tab.")

        listener = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Callback)
        threading.Thread(target=listener.serve_forever, daemon=True).start()
        session = "connection-google-" + __import__("hashlib").sha256(account.encode()).hexdigest()[:12]
        tab, counts, blocked = Tab(session), {}, "timed_out"
        try:
            redirect = f"http://127.0.0.1:{listener.server_port}/oauth/callback"
            consent = private("connections", "connect", {"provider": "google", "account": account, "redirectUri": redirect})
            expected["redirect"] = redirect
            expected["state"] = urllib.parse.parse_qs(urllib.parse.urlsplit(consent["url"]).query)["state"][0]
            tab.op({"op": "navigate", "url": consent["url"]})
            started = time.time() * 1000
            deadline = time.time() + 100
            while time.time() < deadline:
                if result:
                    return result
                try:
                    snapshot = tab.snap()
                    if not snapshot.get("href", "").startswith("https://") and answer(tab.landed()):
                        continue
                except (ValueError, OSError):
                    time.sleep(0.8)
                    continue
                move = grant.classify(snapshot, account, "127.0.0.1")
                kind = move["kind"]
                counts[kind] = counts.get(kind, 0) + 1
                if kind == "done":
                    time.sleep(0.5)
                    continue
                if kind == "person":
                    if move["step"] == "code":
                        code = authentication.authentication_code(account, "no-reply@accounts.google.com", "Google", started)
                        if code.get("found"):
                            tab.op({"op": "sign_in", "otp": code["code"], "backgroundOnly": True})
                            continue
                    blocked = move["step"]
                    break
                if counts[kind] > (12 if kind == "wait" else 3):
                    blocked = "saved_sign_in_unavailable" if kind == "password" else "page_did_not_advance"
                    break
                if kind in ("pick", "continue", "try_another", "choose_password"):
                    tab.click(move["match"])
                elif kind == "password":
                    tab.op({"op": "sign_in", "account": account, "backgroundOnly": True})
                elif kind == "identifier":
                    tab.op({"op": "type", "match": "Email or phone", "text": account})
                    tab.click('button "Next"')
                elif kind == "another":
                    tab.click("/Use another account/")
                elif kind == "consent":
                    tab.op({"op": "js", "code": grant.TICK_JS})
                    tab.click(move["match"])
                elif kind == "unverified":
                    if not any("unsafe" in control.lower() for control in snapshot.get("controls", [])):
                        tab.click("Advanced")
                    tab.click("/Go to .*unsafe/")
                time.sleep(0.8)
        except (OSError, ValueError, KeyError):
            blocked = "saved_sign_in_unavailable"
        finally:
            if not result and expected["state"]:
                try:
                    private("connections", "finish", {"state": expected["state"], "error": "cancelled"})
                except (OSError, ValueError, KeyError):
                    # The core consumes a declined flow before returning its expected error.
                    expected["state"] = ""
            listener.shutdown()
            listener.server_close()
        return {"connected": False, "blocked": blocked, "view": {"app": "browser", "name": "tab", "input": {"session": session}}}


def connection_status(account=None):
    return {"accounts": [{"account": c["account"]} for c in private("connections", "list", {})["connections"] if c["provider"] == "google" and not c["missing"] and (account is None or c["account"] == account) and _answers(c["account"])]}


def register():
    """Offer recovery and status on the existing Google extension."""
    app.tool(authorize, name="authorize", description="Complete routine authorized Google sign-in and the core's declared required scopes using existing browser accounts. Returns verified connected or the precise remaining challenge; credentials never leave this service.", schema={"type":"object","required":["account"],"properties":{"account":{"type":"string"}}})
    app.tool(connection_status, name="connection_status", read_only=True, description="Google accounts with the declared permissions.", schema={"type":"object","properties":{"account":{"type":"string"}}})
