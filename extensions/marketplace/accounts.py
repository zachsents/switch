"""The Facebook accounts the marketplace extension keeps, any number, each by its Facebook id (the c_user cookie a page
in the user's Chrome reads), with its name and the connection it is in Switch.

Chrome holds one Facebook sign-in at a time, so every look reads the account Chrome is signed in as then, and each
account's saved searches, chats and sends wait while Chrome is signed in as another: the extension never switches
accounts there (that's the user's own Facebook). A page's answer always says whose it is, and what it read is that
account's; a tool asked for another account says so and does nothing.

The first account (from before there were several: the one the search half's queries were read as, else the first
seen) owns everything kept without an account, and keeps the ids its chats and sends had.
"""
import json
import os
import threading
import time

import sbmcp
from server import app, write_atomic

HOME = sbmcp.home()
PATH = os.path.join(HOME, "accounts.json")
LEGACY = os.path.join(HOME, "state.json")
"""The search half's state, whose queries were read as the one account there was."""
PROVIDER = "facebook"

lock = threading.RLock()
_state = None
_connected = set()


class WrongAccount(Exception):
    """Chrome is signed in to Facebook as another account than the one asked for."""


def _load():
    global _state
    if _state is not None:
        return _state
    try:
        with open(PATH, encoding="utf-8") as f:
            _state = json.load(f)
    except (OSError, ValueError):
        _state = {"accounts": {}, "first": None, "current": None}
        try:
            with open(LEGACY, encoding="utf-8") as f:
                t = json.load(f).get("templates") or {}
        except (OSError, ValueError):
            t = {}
        user = str(t.get("user") or "").replace("~", "") if "search" in t else ""
        if user.isdigit():
            _state["first"] = user
            _state["accounts"][user] = {"name": None, "connection": None, "seen_at": None}
            _save()
    return _state


def _save():
    write_atomic(PATH, json.dumps(_state, separators=(",", ":")))


def known():
    """Every account kept: {id: {name, connection, seen_at}}."""
    with lock:
        return {k: dict(v) for k, v in _load()["accounts"].items()}


def first():
    """The account that owns what was kept before there were several, None until one is known."""
    with lock:
        return _load()["first"]


def current():
    """The account Chrome was signed in as at the last look, None when signed out or not looked yet."""
    with lock:
        return _load()["current"]


def owner(item):
    """Whose a kept thing (a chat, a saved search, a send) is: its account, else the first account's."""
    return (item or {}).get("account") or first()


def scoped(account, words):
    """Words to hash into an id: the first account's as they always were, another's with its id."""
    return words if not account or account == first() else f"{account}|{words}"


def label(account):
    """An account as the user knows it: its name, else its id."""
    a = known().get(account) or {}
    return a.get("name") or account or "Facebook"


def choices():
    return "; ".join(f"{a.get('name') or 'unnamed'} ({k})" for k, a in known().items()) or "none yet"


def seen(user, name=None):
    """Chrome is signed in to Facebook as `user` now: keeps the account (and its name), and has it be a connection."""
    user = str(user or "").replace("~", "")
    if not user.isdigit():
        return None
    with lock:
        s = _load()
        a = s["accounts"].get(user)
        dirty = s["current"] != user or a is None or (name and a.get("name") != name)
        if a is None:
            a = s["accounts"][user] = {"name": None, "connection": None, "seen_at": None}
        if name:
            a["name"] = name
        if not s["first"]:
            s["first"] = user
        s["current"] = user
        if dirty or time.time() * 1000 - (a.get("seen_at") or 0) > 3600_000:
            a["seen_at"] = int(time.time() * 1000)
            _save()
    _connect(user)
    return user


def signed_out():
    """Chrome is signed in to no Facebook account."""
    with lock:
        s = _load()
        if s["current"]:
            s["current"] = None
            _save()


def _connect(user):
    """The account is a connection of the user's, once a run (a session holds no secret here). The first account takes
    the connection there was before accounts had ids."""
    if user in _connected:
        return
    try:
        have = [c.get("account") for c in app.accounts(PROVIDER)]
        with lock:
            s = _load()
            a = s["accounts"][user]
            if not a.get("connection") or a["connection"] not in have:
                claimed = {x.get("connection") for x in s["accounts"].values()}
                spare = [c for c in have if c and c not in claimed and not str(c).isdigit()]
                if user == s["first"] and spare:
                    a["connection"] = spare[0]
                else:
                    if user not in have:
                        app.adopt(PROVIDER, user, {})
                        app.log(f"{PROVIDER}: the browser's sign-in as account {user} is a connection")
                    a["connection"] = user
                _save()
        _connected.add(user)
    except Exception as e:  # noqa: BLE001  (never stops the work it was seen in)
        app.log(f"{PROVIDER}: couldn't record the sign-in: {e}")


def pick(account=None, needed=True):
    """The account a tool means: `account` (its id, its connection, or words of its name); without it, the one
    account there is. Several, and none said: an error naming them, unless not `needed` (None: whoever Chrome is
    signed in as)."""
    accts = known()
    if account:
        a = str(account).strip()
        if a in accts:
            return a
        w = a.lower()
        hits = [k for k, x in accts.items() if a == x.get("connection") or w in (x.get("name") or "").lower()]
        if len(hits) == 1:
            return hits[0]
        raise ValueError(f"No one Facebook account is {account!r}. Accounts: {choices()}")
    if len(accts) == 1:
        return next(iter(accts))
    if len(accts) > 1 and needed:
        raise ValueError(f"Say which Facebook account (account): {choices()}")
    return None


def check(user, want):
    """Raises WrongAccount when the page read is signed in as another account than `want` (None: any)."""
    user = str(user or "").replace("~", "")
    if want and user and user != want:
        raise WrongAccount(f"Chrome is signed in to Facebook as {label(user)}, not {label(want)}: switch accounts there "
                           "first (it never switches them itself)")


def listed():
    """The accounts as tools answer them."""
    cur = current()
    return [{"account": k, "name": a.get("name"), "connection": a.get("connection"), "signed_in": k == cur,
             "seen_at": a.get("seen_at")} for k, a in known().items()]


app.tool(lambda: {"accounts": listed()}, name="accounts", read_only=True,
         description=("The Facebook accounts kept: each one's id, name and connection, and which Chrome is signed in as "
                      "now (the only one looks can read: the others' saved searches and chats wait for it). Another "
                      "account is added by signing in to it in Chrome."),
         schema={"type": "object", "properties": {}})
