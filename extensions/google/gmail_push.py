"""Gmail's push: each mailbox watched (users.watch) into a Pub/Sub topic, and a pull subscription on it read here, so a
change reaches the sense within seconds and nothing needs a public address.

Gmail publishes {emailAddress, historyId} to the topic on every change to a watched mailbox; this process holds one
pull open on the subscription at a time (Pub/Sub answers as soon as something's there), marks that account changed and
wakes mail.py's loop, which follows its history as before, then acknowledges. A watch lasts 7 days: each is renewed
once a day. Which topic and subscription is data, in its home (push.json), set by gmail_push with a project: it makes
the topic (Gmail's publisher allowed on it) and the subscription itself, as a connected account that may (the one that
owns the project), which then reads it. While push isn't set up or its pull keeps failing, mail.py looks every minute
instead and the heartbeat says why; while it works, every 15 minutes, only for a lost notification.
"""

import base64
import json
import os
import threading
import time
import urllib.error

import mail
from mail import PUBSUB_SCOPE, HttpError, app, log

PUBSUB = "https://pubsub.googleapis.com/v1"
GMAIL_PUBLISHER = "serviceAccount:gmail-api-push@system.gserviceaccount.com"
CONFIG = os.path.join(mail.HOME, "push.json")
RENEW_S = 24 * 3600
"""How long a watch goes before it's made again: Google asks for once a day, and it lapses after 7."""
PULL_S = 90
"""How long one pull may wait for a notification before it's opened again."""

lock = threading.RLock()
changed = threading.Event()
"""Set when push.json changes (set up again), so the pull opens on the new subscription."""
state = {"failing": None, "pulled_at": None, "last": None, "failures": 0}
"""How the pull is: why it's failing now (None when it isn't), when one last answered, and the last notification."""


def config():
    try:
        with open(CONFIG) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def save(cfg):
    with lock:
        fd = os.open(CONFIG + ".new", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(cfg, f, indent=1)
        os.replace(CONFIG + ".new", CONFIG)


def live():
    """Push is set up and its pull isn't failing: the mailboxes are followed by it."""
    cfg = config()
    return bool(cfg.get("subscription") and cfg.get("topic")) and not state["failing"]


def status():
    cfg = config()
    now = time.time()
    failing = state["failing"] or (None if cfg.get("subscription") else "not set up (gmail_push with a project)")
    return {
        "live": live(), "failing": failing, "topic": cfg.get("topic"), "subscription": cfg.get("subscription"),
        "reader": cfg.get("reader"), "pulled_at": state["pulled_at"], "last": state["last"],
        "watches": {a: {"expires": w.get("expiration"), "renewed_hours_ago": round((now - w.get("at", 0)) / 3600, 1),
                        **({"error": w["error"]} if w.get("error") else {})}
                    for a, w in sorted((cfg.get("watches") or {}).items())},
    }


# The reader


def readers():
    """The connected accounts that may read Pub/Sub, the one that worked last first."""
    cfg = config()
    found = [a for a in mail.accounts.values() if a.connected and a.can(PUBSUB_SCOPE)]
    return sorted(found, key=lambda a: a.address != cfg.get("reader"))


def as_reader(fn):
    """fn(account) as the first account it works for; one that's refused (403) or lacks the scope is passed over."""
    tried = []
    for acct in readers():
        try:
            out = fn(acct)
        except HttpError as e:
            if e.status in (401, 403):
                tried.append(f"{acct.address}: HTTP {e.status} {mail.redact(e.body)[:160]}")
                continue
            raise
        cfg = config()
        if cfg.get("reader") != acct.address:
            cfg["reader"] = acct.address
            save(cfg)
        return out
    raise RuntimeError("no connected account may use Pub/Sub here" + (f" ({'; '.join(tried)})" if tried else
                       " (none has granted the pubsub scope yet: connect them again)"))


def pubsub(acct, method, path, body=None, timeout=30):
    return acct.call(method, f"{PUBSUB}/{path}", body=body, timeout=timeout)


# Setting it up


def setup(project, topic="gmail", subscription="gmail-switch"):
    """The topic (Gmail's publisher allowed on it) and a pull subscription on it, made if they aren't there, as an
    account that may; then every mailbox watched into it."""
    topic_path, sub_path = f"projects/{project}/topics/{topic}", f"projects/{project}/subscriptions/{subscription}"

    def ensure(acct, path, body):
        """Made only when it isn't there: looked for first, since a PUT on one already there is a 409, which would be
        recorded as a failure though it's the answer wanted (a 404 is not recorded)."""
        try:
            pubsub(acct, "GET", path)
        except HttpError as e:
            if e.status != 404:
                raise
            pubsub(acct, "PUT", path, body)

    def make(acct):
        ensure(acct, topic_path, {})
        policy = pubsub(acct, "GET", f"{topic_path}:getIamPolicy")  # Pub/Sub reads a policy with GET
        bindings = policy.setdefault("bindings", [])
        publisher = next((b for b in bindings if b.get("role") == "roles/pubsub.publisher"), None)
        if publisher is None:
            bindings.append({"role": "roles/pubsub.publisher", "members": [GMAIL_PUBLISHER]})
        elif GMAIL_PUBLISHER not in publisher.get("members", []):
            publisher.setdefault("members", []).append(GMAIL_PUBLISHER)
        pubsub(acct, "POST", f"{topic_path}:setIamPolicy", {"policy": policy})
        # Kept as long as it's in use (no expiry), each notification for up to a day, a minute to acknowledge one.
        ensure(acct, sub_path, {"topic": topic_path, "ackDeadlineSeconds": 60, "messageRetentionDuration": "86400s",
                                "expirationPolicy": {}})
        return acct.address

    try:
        by = as_reader(make)
    except HttpError as e:
        if e.status == 403 and "SERVICE_DISABLED" in e.body:
            raise ValueError(f"the Pub/Sub API is off in {project}: turn it on (console.cloud.google.com/apis/library/"
                             f"pubsub.googleapis.com?project={project}) and run this again") from None
        raise
    cfg = {**config(), "project": project, "topic": topic_path, "subscription": sub_path, "reader": by, "watches": {}}
    save(cfg)
    state["failing"] = None
    changed.set()
    renew([a for a in mail.accounts.values() if a.connected], force=True)
    mail.wake.set()
    return status()


def stop():
    """Push off: every mailbox's watch stopped and the setup forgotten; the sense looks every minute again."""
    cfg = config()
    for address in cfg.get("watches") or {}:
        try:
            mail.find_account(address).post("stop", {})
        except (HttpError, ValueError, mail.TokenError, mail.Disconnected) as e:
            log(f"{address}: couldn't stop its watch: {e}")
    save({})
    changed.set()
    mail.wake.set()
    return status()


# Watches


def renew(accounts, force=False):
    """Watches each account into the topic when it has no watch, or its last was made a day ago (Google lapses it after
    7). Cheap when none is due: it only reads push.json."""
    cfg = config()
    if not cfg.get("topic"):
        return
    watches = cfg.setdefault("watches", {})
    now = time.time()
    due = [a for a in accounts if force or now - watches.get(a.address, {}).get("at", 0) > RENEW_S
           or (watches[a.address].get("error") and now - watches[a.address].get("tried", 0) > 3600)]
    if not due:
        return
    for acct in due:
        try:
            res = acct.post("watch", {"topicName": cfg["topic"]})  # every change: new mail, labels, deletions
            watches[acct.address] = {"at": now, "history_id": res.get("historyId"), "expiration": int(res.get("expiration", 0))}
            log(f"{acct.address}: watched into {cfg['topic']} until {time.strftime('%Y-%m-%d %H:%M', time.localtime(int(res.get('expiration', 0)) / 1000))}")
        except (HttpError, mail.TokenError, mail.Disconnected, urllib.error.URLError, OSError) as e:
            # Tried again in an hour; the failure itself is recorded by http().
            watches[acct.address] = {**watches.get(acct.address, {}), "error": mail.redact(str(e))[:200], "tried": now}
            log(f"{acct.address}: couldn't watch: {e}")
    save({**config(), "watches": watches})


# The pull


def notified(received):
    """Marks each mailbox a notification names as changed and wakes the loop."""
    now = time.time()
    for r in received:
        m = r.get("message", {})
        try:
            data = json.loads(base64.b64decode(m.get("data", "")) or b"{}")
        except ValueError:
            continue
        address = (data.get("emailAddress") or "").lower()
        published = m.get("publishTime")
        with mail.state_lock:
            mail.pushed.setdefault(address, now)
        state["last"] = {"account": address, "history_id": data.get("historyId"), "published": published,
                         "received_at": int(now * 1000)}
        log(f"push: {address} changed (history {data.get('historyId')}, published {published})")
    mail.wake.set()


def pull_once():
    cfg = config()

    def pull(acct):
        return pubsub(acct, "POST", f"{cfg['subscription']}:pull", {"maxMessages": 100}, timeout=PULL_S)

    try:
        res = as_reader(pull)
    except TimeoutError:
        res = {}
    state["pulled_at"] = int(time.time() * 1000)
    received = res.get("receivedMessages") or []
    if received:
        notified(received)
        as_reader(lambda acct: pubsub(acct, "POST", f"{cfg['subscription']}:acknowledge",
                                      {"ackIds": [r["ackId"] for r in received]}))
    return received


def reader():
    """Holds a pull open on the subscription, one after another, while push is set up. A failure waits longer each
    time (5 s up to 5 minutes) before the next; after three in a row, the heartbeat says push is failing and the loop
    looks every minute until a pull works again."""
    app._ready.wait()
    mail.accounts_ready.wait()  # no account is taken up yet at start: a pull before then can only fail
    # gap-filler: not a clock: each pull is held open until Pub/Sub has a notification; the waits are a failure's
    # backoff, or for push to be set up (changed)
    while True:
        if not config().get("subscription"):
            changed.wait()
            changed.clear()
            continue
        try:
            pull_once()
            if state["failing"]:
                log("push: pulling again")
                mail.wake.set()
            state["failing"], state["failures"] = None, 0
        except (HttpError, RuntimeError, mail.TokenError, mail.Disconnected, urllib.error.URLError, OSError) as e:
            state["failures"] += 1
            if state["failures"] >= 3 and not state["failing"]:
                state["failing"] = mail.redact(str(e))[:200]
                mail.wake.set()
            log(f"push: pull failed ({state['failures']}): {e}")
            changed.wait(min(300, 5 * 2 ** min(state["failures"], 6)))
            changed.clear()


if not mail.IDLE:
    app.background(reader)
