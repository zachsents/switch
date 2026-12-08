#!/usr/bin/env python3
"""instagram-dms: The user's Instagram DMs, read without opening a chat, for any number of accounts.

Replies to what the user (or I, from their account) asked by DM, like a booking or an inquiry, land in their
Instagram inbox, which has no API for a personal account. This sense reads it in the user's own browser, signed in
there, through the browser extension's act tool (`browser_act`, as another extension's tool): one background tab per
account (its session) on a bare instagram.com page that replays the inbox page's own GraphQL queries (page.js).
Nothing opens a chat, so nothing is marked read on their phone and nobody sees "Seen". The queries are captured from
the inbox page itself when they're missing or stop working, and stay in Instagram's own page storage, per account.
Nothing here drives the machine it runs on, so it runs on any always-on one.

Accounts are Instagram usernames, each a connection (`instagram`, multiple). The browser's tabs share one sign-in, so a
look reads whichever account is signed in there: it records under that account (connecting one it hasn't seen), and
the account whose look it was is `other_account` until the browser is signed in as it again. Each account's tab
(session) is its own: the first keeps the session from before accounts (`instagram-dms`), each other one
`instagram-dms-<username>`. Which session is whose is kept in accounts.json in its home.

It records each conversation as `instagram-thread:<thread id>` in `comms/instagram` whenever its latest message, read
state or receipts change: the account, who, the latest message and who sent it, whether the user has read it, whether
they have seen theirs, what's unanswered, and the last few messages in full. An observation whose `new_from_them` is
true is the first sight of a new message from the other side (`new_messages` lists them); a wake on that is what acts.

Every 4 to 6 minutes an account while one of its conversations is live (the user wrote and waits on them, or they
wrote in the last half hour), else every 10 to 15, one look at a time with marketplace's (meta_turn).

Its keeper hosts it as an MCP server (sbmcp) (tools `check`, `thread`, `send`, each with an optional `account`).
"""

import datetime
import json
import os
import random
import re
import sys
import threading
import time

import meta_turn
import sbmcp

app = sbmcp.Server('instagram-dms', version='6', reaches={'calls': ['browser_act']}, connections=[{'provider': 'instagram', 'kind': 'session', 'label': 'Instagram', 'scopes': [], 'multiple': True}], instructions="The user's Instagram DMs, any number of accounts (each an Instagram username), read in their own browser (the browser extension) without opening a chat, so nothing shows Seen: replays the inbox page's own queries from a background tab per account every 4 to 6 minutes while a conversation is live, else every 10 to 15, one at a time with every other look at Meta (marketplace's) and a few minutes clear of the last. The browser's tabs share one Instagram sign-in: an account is read while the browser is signed in as it (else its state is other_account), and an account newly signed in there is connected when seen. Records each conversation as instagram-thread:<thread id> in comms/instagram whenever its latest message, read state or receipts change: the account, who, the latest message and who sent it, unread, whether they've seen the user's, what's unanswered, the last few messages in full and a link; new_from_them (with new_messages) marks the first sight of a new message from the other side. Tools: check reads the inbox now (every account, or one); thread reads one conversation's history without opening it; send sends a DM in the user's name. account is needed only when more than one account could be meant.")
app.event('thread', "A DM conversation: a new message, a read, who's waiting on whom", stream='comms/instagram', kind='observation')
app.event('heartbeat', 'How the sense stands, per account: polling, signed out, another account signed in, errors', stream='vitals/instagram-dms', kind='observation', retention='signal')


HERE = os.path.dirname(os.path.abspath(__file__))
HOME = os.environ.get("SB_HOME") or os.path.join(HERE, "home")
ACCOUNTS_FILE = os.path.join(HOME, "accounts.json")
PROVIDER = "instagram"
SESSION = "instagram-dms"
"""The first account's tab: the one session from before accounts, so its tab carries over."""
STREAM = "comms/instagram"
VITALS = "vitals/instagram-dms"
SENSE = "sense:instagram-dms"
BASE = "https://www.instagram.com"
PARK = BASE + "/robots.txt"  # same origin, nothing on it runs or opens a chat
LIVE_S, NORMAL_S = 240, 600
JITTER = (1.0, 1.5)
"""Each wait is its base times a random factor in this range: never sooner than the base, never on a beat."""
GAP_S = (90, 240)
"""How far, at random, a background look stays from the last time anything here touched Meta (meta_turn)."""
LIVE_WAIT_H = 6
SIGNED_OUT_S = 600
SIGNED_OUT_AGAIN_H = 6
CANCEL_PAUSE_S = 15 * 60
HEARTBEAT_S = 600
REQUESTS_CAPTURE_S = 30 * 60
KEEP = 6  # messages kept per conversation
PAGE_JS = open(os.path.join(HERE, "page.js")).read()


def log(msg):
    print(msg, file=sys.stderr, flush=True)


def now_ms():
    return int(time.time() * 1000)


def norm_name(name):
    return str(name or "").strip().lstrip("@").lower()


# Accounts.


class Account:
    """One Instagram account: its tab (session), its id once seen (pk), its conversations and how its looks stand."""

    def __init__(self, name, session, pk=None):
        self.name = name  # its username; None until the first look says who's signed in
        self.session = session
        self.pk = pk
        self.convs = {}  # entity -> its latest facts
        self.state = "starting"
        self.detail = None
        self.errors = 0
        self.caught_up = False
        self.caught_up_at = now_ms()
        self.requests_capture_at = 0
        self.signed_out_event_at = 0
        self.next_at = 0

    def label(self):
        return f"@{self.name}" if self.name else "Instagram"


accounts = {}  # username -> Account; None -> the one whose name the first look will say
accounts_lock = threading.RLock()
poll_lock = threading.Lock()
wake = threading.Event()
loaded = threading.Event()
status = {"polls": 0, "vitals_at": 0, "said": None}


def save_accounts():
    with accounts_lock:
        kept = {a.name: {"session": a.session, "pk": a.pk} for a in accounts.values() if a.name}
    os.makedirs(HOME, exist_ok=True)
    tmp = ACCOUNTS_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(kept, f, indent=1, sort_keys=True)
    os.replace(tmp, ACCOUNTS_FILE)


def read_accounts():
    try:
        with open(ACCOUNTS_FILE, encoding="utf-8") as f:
            kept = json.load(f)
    except (OSError, ValueError):
        return {}
    return kept if isinstance(kept, dict) else {}


def session_for(name):
    """The first account keeps the session from before accounts; each other one has its own."""
    used = {a.session for a in accounts.values()}
    return SESSION if SESSION not in used else f"{SESSION}-{name}"


def add_account(name, pk=None):
    """The account by username, made (and kept) when it's new."""
    name = norm_name(name)
    with accounts_lock:
        acct = accounts.get(name)
        if acct is None:
            acct = Account(name, session_for(name), pk)
            accounts[name] = acct
            log(f"account @{name} (session {acct.session})")
            save_accounts()
            wake.set()  # its first look comes next
        return acct


def name_unnamed(unnamed, name):
    """The look in the unnamed account's tab said who it is: it becomes that account (its conversations and its tab with
    it)."""
    name = norm_name(name)
    with accounts_lock:
        accounts.pop(None, None)
        acct = accounts.get(name)
        if acct is None:
            unnamed.name = name
            accounts[name] = unnamed
            acct = unnamed
        else:
            for k, f in unnamed.convs.items():
                acct.convs.setdefault(k, f)
            if unnamed.session == SESSION:
                acct.session = SESSION
        save_accounts()
        return acct


def all_accounts():
    with accounts_lock:
        if not accounts:
            accounts[None] = Account(None, SESSION)
        return list(accounts.values())


def named():
    return sorted(a.name for a in all_accounts() if a.name)


_live = set()


def session_live(name):
    """The browser is signed in as this account: the user's Instagram connection for it says so, once."""
    if name in _live:
        return
    try:
        if not any(norm_name(x.get("account")) == name for x in app.accounts(PROVIDER)):
            app.adopt(PROVIDER, name, {})
            log(f"instagram: @{name}'s sign-in is a connection")
        _live.add(name)
    except Exception as e:  # noqa: BLE001  (never stops a poll)
        log(f"instagram: couldn't record @{name}'s sign-in: {e}")


# The page, through the browser extension.


class Paused(Exception):
    pass


class SignedOut(Exception):
    pass


class OtherAccount(Exception):
    def __init__(self, acct, me):
        self.other = me.get("username")
        who = f"@{self.other}" if self.other else "another account"
        super().__init__(f"the browser's Instagram is signed in as {who}, not {acct.label()}")


def js(op):
    return {"op": "js", "code": PAGE_JS.replace("__IGDM_ARGS__", json.dumps(op))}


def text_of(result):
    return "\n".join(c.get("text", "") for c in (result or {}).get("content") or [] if c.get("type") == "text")


def steps(acct, ops, timeout=120):
    """Runs browser ops in the account's tab as one call to the browser extension's act tool; returns every @@IGDM@@
    answer in order."""
    meta_turn.touched()
    try:
        r = app.call("browser_act", {"op": "steps", "session": acct.session, "steps": ops}, timeout=timeout + 15)
        failed = bool(r.get("isError"))
        text = text_of(r)
    except RuntimeError as e:
        failed, text = True, str(e)
    finally:
        meta_turn.touched()
    answers = []
    for m in re.findall(r"@@IGDM@@(\{.*\})", text):
        try:
            answers.append(json.loads(m))
        except ValueError:
            continue
    if any(a.get("signed_in") is False for a in answers):
        raise SignedOut()
    if failed:
        if "pressed Cancel" in text:
            raise Paused(text[:400])
        raise RuntimeError(text.split("\nDone before it:")[0][:400] or "the browser failed")
    return answers


def capture(acct):
    """Learns the DM queries (and who's signed in) from the inbox page: each is caught the first time the app runs it."""
    log(f"{acct.label()}: capturing the DM queries from the inbox page")
    # From a fresh requests page into the inbox: the inbox, its account header and its threads' details.
    steps(acct, [{"op": "navigate", "url": BASE + "/direct/requests/"}, {"op": "wait", "seconds": 4},
                 js({"op": "hook"}), js({"op": "go", "href": "/direct/inbox/"}), {"op": "wait", "seconds": 5},
                 {"op": "navigate", "url": PARK}], timeout=90)
    # From a fresh inbox into requests: the message requests.
    answers = steps(acct, [{"op": "navigate", "url": BASE + "/direct/inbox/"}, {"op": "wait", "seconds": 4},
                           js({"op": "hook"}), js({"op": "go", "href": "/direct/requests/"}), {"op": "wait", "seconds": 4},
                           js({"op": "templates"}), {"op": "wait", "seconds": 6}, js({"op": "templates"}),
                           {"op": "navigate", "url": PARK}], timeout=90)
    got = next((a.get("templates") for a in reversed(answers) if "templates" in a), {}) or {}
    ages = [f"{k} ({v['age_s']}s old)" for k, v in got.items()]
    log(f"captured: {', '.join(ages) or 'nothing'}")
    if "inbox" not in got:
        raise RuntimeError("the inbox page never ran its inbox query")
    return got


def page(acct, op, timeout=60):
    """One page op from the account's parked tab, capturing the queries first when they're missing or stale."""
    for attempt in (1, 2):
        answers = steps(acct, [{"op": "navigate", "url": PARK}, js(op)], timeout=timeout)
        a = answers[-1] if answers else {}
        if not a.get("need_capture"):
            return a
        if attempt == 2:
            raise RuntimeError(f"{a.get('failed') or a.get('missing')}: {a.get('error') or 'not captured'}")
        log(f"{acct.label()}: replay needs a capture ({a.get('failed') or a.get('missing')}: {a.get('error')})")
        capture(acct)


def matches(acct, me):
    """Whether the browser is signed in as this account: True, False, or None when nothing says yet."""
    if acct.pk and me.get("pk"):
        return str(acct.pk) == str(me["pk"])
    if acct.name and me.get("username"):
        return acct.name == norm_name(me["username"])
    return None


def owner_of(acct, me):
    """The account the browser is signed in as, seen from a look in acct's tab: acct itself, another (connected when
    new), or None when the page can't say who."""
    if not me.get("pk"):
        return None
    if acct.name is None:
        return name_unnamed(acct, me["username"]) if me.get("username") else None
    same = matches(acct, me)
    if same:
        return acct
    if me.get("username"):
        return add_account(me["username"], me["pk"])
    with accounts_lock:
        return next((a for a in accounts.values() if a.pk and str(a.pk) == str(me["pk"])), None)


def verify(acct, me):
    """Refuses to go on unless the browser is signed in as this account."""
    same = matches(acct, me or {})
    if same is None:
        raise RuntimeError(f"can't tell which Instagram account the browser is signed in as; run check for {acct.label()} first")
    if not same:
        raise OtherAccount(acct, me)
    if not acct.pk:
        acct.pk = me.get("pk")
        save_accounts()


# Conversations.


def message_parts(body):
    """In Switch, who sent a conversation's latest message and what it says, for the inbox and Contacts."""
    f = body.get("facts") or {}
    by = f.get("last_from") or ""
    if not by or by in (f.get("account"), "me"):
        sender = {"handle": f.get("account") or "", "via": "instagram", "me": True}
    else:
        sender = {"handle": by.lower(), "via": "instagram"}
        name = next((p.get("name") for p in f.get("people") or [] if p.get("username") == by), None)
        if name:
            sender["name"] = name
    message = {"id": body.get("entity"), "conversation": f"instagram:{body.get('entity')}",
               "text": f.get("last_message") or "", "at": f.get("last_at"),
               "unread": bool(f.get("unread")) and not sender.get("me"), "channel": "instagram"}
    return sender, message


def entity_of(t):
    return f"instagram-thread:{t['id']}"


def event_of(m):
    text = m.get("text") or ""
    if m.get("kind") == "SlideMessageAdminText" or re.match(r"^(Reacted .* to your message|Liked a message)", text):
        return "reaction"
    if re.search(r" sent (an attachment|a photo|a video|a voice message|a reel|a post|a sticker|a GIF)\.?$", text) or (
            m.get("kind") == "SlideMessageXMAContent" and not text):
        return "attachment"
    return "message"


def observe(acct, t, backfill):
    """The conversation's new facts, or None when nothing changed."""
    key = entity_of(t)
    prev = acct.convs.get(key)
    msgs = t["msgs"]
    if not msgs:
        return key, None
    last = msgs[-1]
    from_me = last["by"] == "me"
    theirs = [w for w in t["their_watermarks"] if w]
    seen_by_them = bool(theirs and max(theirs) >= last["at"]) if from_me else None
    unread = bool(t["marked_unread"] or (not from_me and last["at"] > (t["my_watermark"] or 0)))
    if prev and prev.get("last_id") == last["id"] and prev.get("unread") == unread and prev.get("seen_by_them") == seen_by_them:
        return key, None

    event = event_of(last)
    since = (prev or {}).get("last_at") or 0
    new = [m for m in msgs if m["by"] != "me" and m["at"] > since and event_of(m) != "reaction"]
    new_from_them = bool(not backfill and prev is not None and new) or bool(not backfill and prev is None and new and unread)
    unanswered = []
    for m in msgs:
        unanswered = [] if m["by"] == "me" else unanswered + ([m["text"]] if event_of(m) == "message" else [])
    waiting_on = None
    if not t["users"]:
        waiting_on = None  # the user's notes to themself
    elif from_me:
        waiting_on = "them"
    elif event == "message":
        waiting_on = "you"
    people = [{"username": u["username"], "name": u["name"]} for u in t["users"]]
    facts = {
        "account": acct.name,
        "title": t["title"],
        "with": [u["username"] for u in t["users"]],
        "people": people,
        "group": t["group"],
        "folder": t["folder"],
        "request": t["folder"] == "requests",
        "last_message": (last["text"] or "")[:600],
        "last_from": last["by"],
        "last_at": last["at"],
        "last_id": last["id"],
        "event": event,
        "unread": unread,
        "seen_by_them": seen_by_them,
        "waiting_on": waiting_on,
        "new_from_them": new_from_them,
        "new_messages": [{"by": m["by"], "text": m["text"], "at": m["at"]} for m in new] if new_from_them else None,
        "unanswered": unanswered[-8:],
        "messages": [{"by": m["by"], "text": (m["text"] or "")[:600], "at": m["at"]} for m in msgs[-KEEP:]],
        "muted": t["muted"],
        "thread_key": t["key"],
        "link": f"{BASE}/direct/t/{t['key'] or t['id']}/",
        "seen_at": now_ms(),
        "backfill": backfill or None,
    }
    return key, facts


def summary_of(f):
    who = "You" if f["last_from"] == "me" else f"@{f['last_from']}"
    said = f["last_message"].replace("\n", " ")
    if re.match(r"^You sent ", said):
        who = ""
    tail = ""
    if f["last_from"] != "me" and f["unread"]:
        tail = " (unread)"
    elif f["last_from"] == "me":
        tail = " (seen)" if f["seen_by_them"] else " (not seen yet)"
    return f"{who + ': ' if who else ''}{said[:160]}{tail}"


def name_of(f):
    handles = ", ".join("@" + w for w in f["with"][:3])
    if f["group"] or not handles:
        return f["title"] or handles or "Instagram chat"
    return f"{f['title']} ({handles})" if f["title"] and f["title"] != f["with"][0] else handles


def poll(acct):
    """One look in the account's tab: records what it read under the account signed in there. Answers that account."""
    with poll_lock:
        acct.caught_up = False  # until this look reads everything
        a = page(acct, {"op": "read", "requests": True})
        if a.get("requests_error") and now_ms() - acct.requests_capture_at > REQUESTS_CAPTURE_S * 1000:
            # The inbox replays but the message requests' query doesn't (Instagram moved on from the captured
            # one): capture the queries again, at most every REQUESTS_CAPTURE_S, rather than stay behind.
            acct.requests_capture_at = now_ms()
            log(f"{acct.label()}: message requests: {a['requests_error']}; capturing again")
            capture(acct)
            a = page(acct, {"op": "read", "requests": True})
        me = a.get("me") or {}
        if not me.get("username") and matches(acct, me) is not True:
            capture(acct)  # the inbox page's account header says who's signed in
            a = page(acct, {"op": "read", "requests": True})
            me = a.get("me") or {}
        owner = owner_of(acct, me)
        if owner is None:
            raise RuntimeError("can't tell which Instagram account the browser is signed in as")
        if owner.pk != me.get("pk"):
            owner.pk = me.get("pk")
            save_accounts()
        session_live(owner.name)
        if a.get("requests_error"):
            log(f"{owner.label()}: message requests: {a['requests_error']}")
        backfill = not owner.convs
        changed = 0
        for t in a.get("threads") or []:
            key, facts = observe(owner, t, backfill)
            if facts is None:
                continue
            owner.convs[key] = facts
            changed += 1
            body = {"entity": key, "kind": "instagram-thread", "name": name_of(facts), "summary": summary_of(facts), "facts": facts}
            sender, message = message_parts(body)
            app.emit("thread", body, about=[key], importance=0.7 if facts["new_from_them"] else 0.3, sender=sender, message=message)
        if changed:
            log(f"{owner.label()}: {changed} conversations changed" + (" (backfill)" if backfill else ""))
        owner.caught_up = not a.get("requests_error")
        if owner.caught_up:
            owner.caught_up_at = now_ms()
        owner.state, owner.detail, owner.errors = "ok", None, 0
        if owner is not acct:
            raise OtherAccount(acct, me)
        return owner


# State, from the brain: the latest facts of each conversation, and from accounts.json which tab is whose.


def state_rows():
    """Each conversation's latest recorded facts, as (entity, facts), from its own thread events (`switch/read`)."""
    rows = app.ask("switch/read", {"where": [{"field": "type", "op": "==", "value": "instagram-dms.thread"}],
                                   "latest": "payload.data.entity", "limit": 500})
    for row in rows.get("rows") or []:
        data = ((row.get("payload") or {}).get("data") or {}) if isinstance(row, dict) else {}
        facts = data.get("facts")
        if isinstance(facts, str):
            try:
                facts = json.loads(facts)
            except ValueError:
                facts = None
        yield data.get("entity"), facts


def load_state():
    """The accounts and their conversations. From before accounts, conversations carry the one account's username in
    facts.account, and that account (the connection it made) keeps the one session there was."""
    with accounts_lock:
        for name, kept in read_accounts().items():
            if name and norm_name(name) not in accounts and isinstance(kept, dict) and kept.get("session"):
                accounts[norm_name(name)] = Account(norm_name(name), kept["session"], kept.get("pk"))
    rows = [(e, f) for e, f in state_rows() if e and isinstance(f, dict)]
    for _, f in rows:
        if f.get("account"):
            add_account(f["account"])
    try:
        for x in app.accounts(PROVIDER):
            if x.get("account"):
                add_account(x["account"])
    except Exception as e:  # noqa: BLE001  (the conversations still say which accounts there are)
        log(f"connections: {e}")
    with accounts_lock:
        unnamed = accounts.get(None)
        if unnamed is not None and not unnamed.convs and len(accounts) > 1:
            accounts.pop(None)  # made before the accounts were read: they're known now
            if unnamed.session == SESSION:
                first = next(a for a in accounts.values() if a.session.startswith(SESSION))
                first.session = SESSION
                save_accounts()
        only = named()
        for entity, f in rows:
            name = norm_name(f.get("account"))
            if not name and len(only) == 1:
                name = only[0]
            acct = accounts.get(name or None) or all_accounts()[0]
            acct.convs.setdefault(entity, f)  # what a look has read since is newer
    for acct in all_accounts():
        log(f"{acct.label()}: {len(acct.convs)} conversations known from {STREAM}")
    loaded.set()


def ensure_loaded():
    if loaded.is_set():
        return
    try:
        load_state()
    except Exception as e:  # noqa: BLE001  (a tool still works on what it can read now)
        log(f"state: {e}")


def interval(acct):
    t = now_ms()
    live = any(
        (f.get("waiting_on") == "them" and t - (f.get("last_at") or 0) < LIVE_WAIT_H * 3600_000)
        or (f.get("last_from") != "me" and t - (f.get("last_at") or 0) < 30 * 60_000)
        for f in acct.convs.values()
    )
    return (LIVE_S if live else NORMAL_S) * random.uniform(*JITTER), live


def account_facts(acct):
    t = now_ms()
    recent = [f for f in acct.convs.values() if t - (f.get("last_at") or 0) < 7 * 86400_000]
    return {
        "account": acct.name,
        "state": acct.state,
        "detail": acct.detail,
        "conversations": len(acct.convs),
        "recent": len(recent),
        "unread": len([f for f in recent if f.get("unread") and f.get("last_from") != "me"]),
        "waiting_on_them": len([f for f in recent if f.get("waiting_on") == "them"]),
        "live": interval(acct)[1],
        "behind_ms": 0 if acct.caught_up else max(0, t - acct.caught_up_at),
    }


def account_summary(f):
    who = f"@{f['account']}" if f["account"] else "Instagram"
    return {
        "ok": f"{who}: watching {f['recent']} chats from this week; {f['unread']} unread, {f['waiting_on_them']} waiting on a reply",
        "signed_out": f"{who}: signed out in the browser",
        "other_account": f"{who}: {f['detail']}",
        "paused": f"{who}: paused, Cancel was pressed on Chrome's debugging bar",
        "error": f"{who}: can't read the inbox: {f['detail']}",
    }.get(f["state"], f"{who}: {f['state']}")


def said_of(accts):
    return [(a.name, a.state, a.caught_up) for a in accts]


def vitals(event=None, account=None):
    accts = [a for a in all_accounts() if a.state != "starting"]
    each = [account_facts(a) for a in accts]
    wrong = [f for f in each if f["state"] != "ok"]
    facts = {
        "state": wrong[0]["state"] if wrong else "ok",
        "event": event,
        "account": account,
        "accounts": each,
        "checked_at": now_ms(),
        "polls": status["polls"],
        "failing": "; ".join(account_summary(f) for f in wrong) or None,
        "behind_ms": max([f["behind_ms"] for f in each] or [0]),
    }
    summary = "; ".join(account_summary(f) for f in each) or "Starting"
    app.emit("heartbeat", {"entity": SENSE, "kind": "sense", "name": "Instagram DM watch", "summary": summary, "facts": facts},
             about=[SENSE])
    status["vitals_at"] = now_ms()
    status["said"] = said_of(accts)


def due():
    """A heartbeat is due: the last is HEARTBEAT_S old, or an account's state or whether it's caught up changed since."""
    accts = [a for a in all_accounts() if a.state != "starting"]
    return now_ms() - status["vitals_at"] > HEARTBEAT_S * 1000 or said_of(accts) != status["said"]


def look(acct):
    """One background look at an account, with what comes after it: its next look, and a heartbeat when due."""
    wait_s, _ = interval(acct)
    event = None
    try:
        with meta_turn.turn(GAP_S):
            owner = poll(acct)
        status["polls"] += 1
        wait_s = interval(owner)[0]
    except SignedOut:
        # Only the change (and a reminder every few hours) says signed_out as an event, so a wake fires once.
        if acct.state != "signed_out" or now_ms() - acct.signed_out_event_at > SIGNED_OUT_AGAIN_H * 3600_000:
            event = "signed_out"
            acct.signed_out_event_at = now_ms()
        acct.state, acct.detail = "signed_out", None
        wait_s = SIGNED_OUT_S
    except OtherAccount as e:
        status["polls"] += 1
        acct.state, acct.detail = "other_account", str(e)
        wait_s = SIGNED_OUT_S * random.uniform(*JITTER)
    except Paused as e:
        log(f"{acct.label()}: paused: {e}")
        acct.state, acct.detail = "paused", str(e)[:200]
        wait_s = CANCEL_PAUSE_S
    except Exception as e:  # REVIEW: one failed look is retried with backoff; it never kills the sense
        acct.errors += 1
        log(f"{acct.label()}: poll failed ({acct.errors}): {e}")
        acct.state, acct.detail = "error", str(e)[:200]
        wait_s = min(60 * 2 ** (acct.errors - 1), 900) * random.uniform(*JITTER)
    acct.next_at = now_ms() + int(wait_s * 1000)
    if event or due():
        vitals(event=event, account=acct.name if event else None)


def loop():
    for attempt in range(6):  # the core may still be coming up, as it is after a deploy
        try:
            load_state()
            break
        except Exception as e:  # REVIEW: without state the first poll backfills quietly, so nothing wakes twice
            log(f"state: {e}")
            time.sleep(10 * (attempt + 1))
    # gap-filler: Instagram has no API, push or feed for a personal account's DMs, so the inbox is read in the browser:
    # sparse (4-15 min an account), jittered, and serialized with every Meta look here (meta_turn's lock and gap).
    while True:
        acct = min(all_accounts(), key=lambda a: a.next_at)
        left = acct.next_at - now_ms()
        if left > 0 and wake.wait(left / 1000):
            wake.clear()
            continue  # an account was made due (a send): look again at whichever is next
        look(acct)


def soon(acct):
    """Its next background look comes now (after the usual gap), to record what just changed."""
    acct.next_at = 0
    wake.set()


# Tools.


def choices():
    return ", ".join("@" + n for n in named()) or "none yet"


def account_named(name):
    """The account a tool names, or ValueError listing the choices."""
    ensure_loaded()
    n = norm_name(name)
    with accounts_lock:
        acct = accounts.get(n)
    if acct is None:
        raise ValueError(f"no Instagram account @{n}; accounts: {choices()}")
    return acct


def known(acct, ref):
    """A known conversation of the account by thread id, link, entity or @username, or None."""
    m = re.search(r"/direct/t/(\d+)", ref)
    tid = m.group(1) if m else ref.split(":", 1)[1] if ref.startswith("instagram-thread:") else ref
    convs = acct.convs
    if f"instagram-thread:{tid}" in convs:
        return f"instagram-thread:{tid}", convs[f"instagram-thread:{tid}"]
    for k, f in convs.items():  # the short id the web's links use
        if tid and f.get("thread_key") == tid:
            return k, f
    handle = norm_name(ref)
    hits = [(k, f) for k, f in convs.items() if not f.get("group") and [w.lower() for w in f.get("with") or []] == [handle]]
    return max(hits, key=lambda kf: kf[1].get("last_at") or 0) if hits else None


def hits_for(ref, account):
    accts = [account_named(account)] if account else all_accounts()
    return [(a, *hit) for a in accts for hit in [known(a, ref)] if hit is not None]


def find(ref, account=None):
    """A known conversation by thread id, link, entity or @username, as (account, entity, facts): in the account named,
    else in whichever one account has it."""
    ref = str(ref or "").strip()
    ensure_loaded()
    hits = hits_for(ref, account)
    if not hits:
        # Just started, the brain may not have answered yet (the core was still coming up): read it again before refusing.
        try:
            load_state()
        except Exception as e:  # noqa: BLE001
            log(f"state: {e}")
        hits = hits_for(ref, account)
    if len(hits) > 1:
        raise ValueError(f"{ref!r} is a conversation in more than one account; give account: "
                         + ", ".join("@" + a.name for a, _, _ in hits if a.name))
    if hits:
        return hits[0]
    raise ValueError(f"no known Instagram conversation matches {ref!r}"
                     + (f" in @{norm_name(account)}" if account else "")
                     + "; run check first, or start a new chat in the browser")


def brief(acct, f):
    out = {k: f.get(k) for k in ("title", "with", "folder", "last_from", "last_message", "last_at", "unread", "seen_by_them",
                                 "waiting_on", "event", "unanswered", "messages", "link")}
    out["account"] = acct.name
    return out


def check(args):
    """Reads each account asked for (all, when none is named) now, and answers its recent conversations."""
    ensure_loaded()
    one = account_named(args["account"]) if args.get("account") else None
    days = float(args.get("days", 7))
    states, convs, read = [], [], set()
    for acct in [one] if one else all_accounts():
        if acct in read:
            continue  # a look at another account's tab read this one
        try:
            read.add(poll(acct))
            state, detail = "ok", None
        except SignedOut:
            state, detail = "signed_out", "signed out in the browser"
        except OtherAccount as e:
            state, detail = "other_account", str(e)
        except Exception as e:  # noqa: BLE001  (the other accounts still answer)
            state, detail = "error", str(e)[:300]
        acct.state, acct.detail = state, detail
        states.append({"account": acct.name, "state": state, "detail": detail})
    t = now_ms()
    for acct in [one] if one else all_accounts():
        for f in acct.convs.values():
            if t - (f.get("last_at") or 0) < days * 86400_000:
                convs.append(brief(acct, f))
    convs.sort(key=lambda f: -(f.get("last_at") or 0))
    return {"accounts": states, "conversations": convs}


def thread(args):
    acct, key, f = find(args.get("thread"), args.get("account"))
    with poll_lock:
        a = page(acct, {"op": "thread", "key": f["thread_key"], "count": int(args.get("count") or 20)})
    verify(acct, a.get("me"))
    th = a.get("thread")
    if not th:
        raise RuntimeError("Instagram returned no such thread")
    return {"account": acct.name, "title": th["title"], "with": [u["username"] for u in th["users"]], "link": f["link"],
            "unread": f.get("unread"), "seen_by_them": f.get("seen_by_them"),
            "messages": [{"by": m["by"], "text": m["text"], "at": datetime.datetime.fromtimestamp(m["at"] / 1000, datetime.timezone.utc).isoformat(timespec="seconds"), "kind": event_of(m)}
                         for m in th["msgs"]]}


def norm_text(s):
    return re.sub(r"\s+", " ", s or "").strip()


def send(args):
    """Types a message into a conversation from the account it's in and sends it, then checks Instagram has it."""
    text = str(args.get("text") or "").strip()
    dry = bool(args.get("dry_run"))
    if not text and not dry:
        raise ValueError("nothing to send")
    acct, key, f = find(args.get("thread"), args.get("account"))
    ids = [key.split(":", 1)[1], f.get("thread_key")]
    url = f"{BASE}/direct/t/{f.get('thread_key') or ids[0]}/"
    typing = []
    for i, line in enumerate(text.split("\n")):
        if i:
            typing.append({"op": "key", "keys": "shift+Enter"})
        if line:
            typing.append({"op": "type", "text": line, "keystrokes": True})
    with poll_lock:
        # Never type from another account: the tab says who's signed in before it opens the chat.
        verify(acct, page(acct, {"op": "templates"}).get("me"))
        try:
            answers = steps(acct, [{"op": "navigate", "url": url}, {"op": "wait", "seconds": 4}, js({"op": "compose", "ids": ids})], timeout=60)
            a = answers[-1] if answers else {}
            verify(acct, a.get("me"))
            if not a.get("focused") or not a.get("on_thread"):
                raise RuntimeError(f"couldn't reach the message box in {url} (landed on {a.get('url')}, focused {a.get('focused')})")
            if dry:
                return {"sent": False, "dry_run": True, "ready": True, "account": acct.name, "to": f["with"], "landed_on": a.get("url")}
            steps(acct, typing + [{"op": "wait", "seconds": 1}, {"op": "key", "keys": "Enter"}, {"op": "wait", "seconds": 3}], timeout=120)
        finally:
            # An open chat marks every new message read: never leave the tab on one.
            steps(acct, [{"op": "navigate", "url": PARK}], timeout=30)
        sent = None
        for _ in range(3):
            th = page(acct, {"op": "thread", "key": f["thread_key"], "count": 5}).get("thread") or {}
            mine = [m for m in th.get("msgs") or [] if m["by"] == "me"]
            sent = next((m for m in reversed(mine) if norm_text(m["text"]) == norm_text(text)), None)
            if sent:
                break
            time.sleep(3)
    soon(acct)  # record the conversation as it now stands
    if not sent:
        raise RuntimeError(f"typed and pressed Enter, but Instagram doesn't show the message in {f['link']}: look before trying again")
    return {"sent": True, "account": acct.name, "to": f["with"], "text": sent["text"], "at": sent["at"], "link": f["link"]}


ACCOUNT = {
    "type": "string",
    "description": "Which Instagram account (its username), when more than one is connected and the conversation doesn't say."
}

TOOLS = [
    {
        "name": "check",
        "description": "Read the Instagram inbox now (and message requests), for every account or the one named, and return each account's state and the conversations active in the last few days, newest first: the account, who, the latest message and who sent it, unread, whether they've seen the user's last message, what's unanswered, recent messages and a link. Never opens a chat.",
        "input_schema": {
            "type": "object",
            "properties": {
                "days": {
                    "type": "number",
                    "description": "How far back to list conversations (default 7)."
                },
                "account": ACCOUNT
            }
        }
    },
    {
        "name": "thread",
        "description": "One conversation's latest messages in full (default 20), without opening it, so it stays unread and they see no Seen.",
        "input_schema": {
            "type": "object",
            "properties": {
                "thread": {
                    "type": "string",
                    "description": "The other person's @username (a one-to-one chat), its instagram-thread:<id> entity, its id, or its link."
                },
                "count": {
                    "type": "integer",
                    "description": "How many messages (default 20)."
                },
                "account": ACCOUNT
            },
            "required": [
                "thread"
            ]
        }
    },
    {
        "name": "send",
        "description": "Send a DM in the user's name in an existing conversation, from the account it's in, then confirm Instagram has it. It speaks for them: run it only when they asked for exactly this message, or from an approval ask's button with the words in a draft ({{draft:<name>}}). Opening the chat to send marks it read.",
        "input_schema": {
            "type": "object",
            "properties": {
                "thread": {
                    "type": "string",
                    "description": "The @username (a one-to-one chat), its instagram-thread:<id> entity, its id, or its link."
                },
                "text": {
                    "type": "string",
                    "description": "The message, exactly as approved. Line breaks are kept."
                },
                "dry_run": {
                    "type": "boolean",
                    "description": "Open the chat and reach its message box, then stop without typing or sending (a test; it still marks the chat read)."
                },
                "account": ACCOUNT
            },
            "required": [
                "thread"
            ]
        }
    }
]
ACTIONS = {"check": check, "thread": thread, "send": send}
READ_ONLY = ['check', 'thread']
SPEAKS_FOR_PERSON = ['send']


def tool(name):
    def call(**args):
        try:
            return ACTIONS[name](args)
        except SignedOut:
            raise RuntimeError("Instagram is signed out in the browser") from None
    return call


for spec in TOOLS:
    app.tool(tool(spec["name"]), name=spec["name"], description=spec["description"], schema=spec["input_schema"],
             read_only=spec["name"] in READ_ONLY, speaks_for_person=spec["name"] in SPEAKS_FOR_PERSON)

app.background(loop)


if __name__ == "__main__":
    app.run()
