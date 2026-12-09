"""One reconnect card an account, whichever of its senses (Gmail, Drive, Sheets) finds its grant dead, and however
often the extension restarts: one consent brings every sense back, so a second card would only be noise."""

import json
import os
import secrets
import threading
import time

import switch_core
from server import home

PATH = os.path.join(home("reconnect"), "asks.json")
_lock = threading.Lock()


def _asked():
    try:
        with open(PATH) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def _open(ask_id):
    try:
        return bool(switch_core.query(f'asks | where id == "{ask_id}" and open | project id')["rows"])
    except switch_core.CoreError:
        return True  # Can't tell: better no card now than a second one; the next failure asks again.


def ask(address, emit):
    """Calls emit(ask_id) to put the account's reconnect card up, unless one is open already (raised by any sense, before
    a restart too). emit sends the ask under that id; it returns whether it did. Returns the open card's id, or None."""
    key = address.lower()
    with _lock:
        asked = _asked()
        if asked.get(key) and _open(asked[key]):
            return asked[key]
        ask_id = f"{int(time.time() * 1000):012x}{secrets.token_hex(10)}"  # A record id as the core makes them
        if not emit(ask_id):
            return None
        asked[key] = ask_id
        with open(PATH + ".new", "w") as f:
            json.dump(asked, f)
        os.replace(PATH + ".new", PATH)
        return ask_id
