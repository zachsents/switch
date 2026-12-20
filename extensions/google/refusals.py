"""Google's no to what a caller asked for, said to the caller as what to change: one path for every part's tools.

A Gmail message, a Drive file or a spreadsheet that isn't there for the account a call reads it as (a wrong or deleted
id, or one not shared with that account) is answered 404, or 403 for one the account can see exists but may not open.
That's the caller's to fix, so the call answers a refusal (sbmcp.Refused) that names the id, the account and what to
check, and never counts as the extension failing. Every other failure (Google's 5xx, the network, a lapsed grant,
missing scopes, an API turned off, a rate or quota) stays the extension's own and is raised as it was.

The regression it holds: Dec 20 another extension read again the last messages of a thread by their ids, one of which
Gmail no longer had; its read answered HTTP 404 as the extension's own error, and a surprise said google was failing.
"""
import functools
import json
import re

import sbmcp

IDS = ("id", "message_id", "thread", "draft", "draft_thread", "sheet", "spreadsheet", "file", "file_id", "folder",
       "label", "filter", "job", "upload")
"""The arguments a tool names what it reads by, in the order a refusal names them."""

NOT_THE_CALLERS = {"rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded", "quotaExceeded",
                   "accessNotConfigured", "insufficientPermissions", "authError"}
"""403 reasons that are the extension's own (its rate, its quota, its grant's scopes, an API turned off)."""

NOT_SHARED = {"forbidden", "insufficientFilePermissions", "appNotAuthorizedToFile"}
"""403 reasons that mean this account may not open that thing."""


class NotFound(sbmcp.Refused, LookupError):
    """No such thing for that account: a wrong or deleted id, or one not shared with it. The caller's to fix."""


class NotShared(sbmcp.Refused, PermissionError):
    """That account can't open it: it isn't shared with it (or not to edit). The caller's to fix."""


def parsed(body):
    """(reasons, status, message) from Google's error body, empty when it isn't one."""
    try:
        err = json.loads(body)["error"]
        return ({e.get("reason") for e in err.get("errors") or [] if isinstance(e, dict)}, err.get("status") or "",
                err.get("message") or "")
    except (ValueError, KeyError, TypeError, AttributeError):
        return set(), "", ""


def kind(status, body):
    """NotFound or NotShared when Google's answer is the caller's to fix, else None (the extension's own)."""
    if status in (404, 410):
        return NotFound
    if status != 403:
        return None
    reasons, state, message = parsed(body)
    text = body or ""
    if reasons & NOT_THE_CALLERS or any(w in text for w in ("SERVICE_DISABLED", "SCOPE_INSUFFICIENT", "RATE_LIMIT_EXCEEDED",
                                                             "insufficient authentication scopes", "per day")):
        return None
    if reasons & NOT_SHARED or (state == "PERMISSION_DENIED" and re.search(r"permission|protected", message, re.I)):
        return NotShared
    return None


def named(args):
    """What the call named, as 'id 1a2b…, thread 1c3d…', from its arguments (a part's arguments nested under its name
    too)."""
    flat = dict(args or {})
    for v in list(flat.values()):
        if isinstance(v, dict):
            flat = {**v, **flat}
    return ", ".join(f"{k} {flat[k]}" for k in IDS if isinstance(flat.get(k), str) and flat[k].strip())


def refusal(status, body, what, account):
    """The refusal for Google's answer, or None when it isn't the caller's: what is what the call named it by ("id
    1a2b…", as named gives it), account the one it was read as (None when no one account was)."""
    cls = kind(status, body)
    if not cls:
        return None
    _, _, message = parsed(body)
    what = f"by {what}" if what else "by what it named"
    who = account or "the connected accounts"
    if cls is NotFound:
        return NotFound(f"Google has nothing {what} that {who} can see (HTTP {status}: {message or 'not found'}). Check the id "
                        f"(a wrong or deleted one), that it's shared with {who}, or call again as another connected "
                        "account (accounts lists them).")
    return NotShared(f"{who} can't open what's named {what} (HTTP 403: {message or 'permission denied'}): it isn't shared with "
                     f"{account or 'them'}. Share it with {account or 'one of them'}, or call again as an account it is "
                     "shared with (accounts lists them).")


def of(e, args=None):
    """The refusal for an exception a Google call raised (any part's HttpError or ApiError: a status and Google's
    body), or None when it isn't the caller's to fix."""
    status, body = getattr(e, "status", None), getattr(e, "body", None)
    if isinstance(e, sbmcp.Refused) or not isinstance(status, int) or not isinstance(body, str):
        return None
    args = args or {}
    account = getattr(e, "account", None) or (args.get("account") if isinstance(args.get("account"), str) else None)
    return refusal(status, body, named(args), account)


def refusing(fn):
    """fn as a tool: a Google answer that's the caller's to fix comes back as a refusal. Keeps fn's signature, which
    sbmcp reads to hand it its arguments."""
    @functools.wraps(fn)
    def run(*a, **k):
        try:
            return fn(*a, **k)
        except Exception as e:
            r = of(e, k)
            if r is None:
                raise
            raise r from None
    return run
