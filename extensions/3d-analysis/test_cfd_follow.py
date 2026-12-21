"""python3 test_cfd_follow.py (in bun run check): deleting a study's box ends its follower's wait on it first, and that
isn't a failure; a connection lost to a box that should be up is one, until the box answers again.

The regression it holds: Dec 21, a finished study's box was deleted on purpose, its follower's ssh dropped minutes
later, and the heartbeat said failing from then on. ssh and Hetzner here are stand-ins: a shell script and a dict.
"""
import os
import shutil
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
TMP = tempfile.mkdtemp(prefix="cfd-follow-")
os.environ["SB_HOME"] = os.path.join(TMP, "home")

import cfd  # noqa: E402
import hetzner  # noqa: E402

LOST = "Read from remote host 192.0.2.7: Operation timed out"
# A follower's wait drops once <study>.drop is there and answers once <study>.answer is; anything else answers at once.
SSH = """case "$*" in
*"runner.py wait"*)
  touch "$0.waiting"
  while :; do
    [ -e "$0.drop" ] && { rm -f "$0.waiting"; echo "$LOST" >&2; exit 255; }
    [ -e "$0.answer" ] && { rm "$0.answer"; break; }
    sleep 0.05
  done ;;
esac
echo '{"state": "running", "round": 1, "updated": 1, "cases": []}'"""
servers, beats, waiting_at_delete = {}, [], []


def at(sid, what):
    return os.path.join(TMP, f"{sid}.{what}")


def touch(sid, what):
    open(at(sid, what), "w").close()


def api(method, path, body=None):
    if path.startswith("/servers?"):
        return {"servers": list(servers.values())}
    if path.startswith("/servers/"):
        n = int(path.rsplit("/", 1)[1])
        if n not in servers:
            raise hetzner.HetznerError(404, "not_found", "server not found")
        if method == "DELETE":
            sid = servers.pop(n)["labels"]["study"]
            p = cfd.waits.get(sid) if hasattr(cfd, "waits") else None
            waiting_at_delete.append(not hasattr(cfd, "waits") or bool(p and p.poll() is None and not killed(p)))
        return {}
    return {}


def killed(p):
    try:
        return p.wait(timeout=5) is not None
    except Exception:  # noqa: BLE001
        return False


def eventually(what, ok, seconds=10):
    end = time.time() + seconds
    while not ok():
        assert time.time() < end, f"never happened: {what}; last_error {cfd.state['last_error']!r}"
        time.sleep(0.02)


def beat():
    cfd.heartbeat()
    return beats[-1]["facts"]["last_error"]


def followed(sid, n, **over):
    """A running study whose follower is waiting on its box."""
    t = cfd.now_ms()
    servers[n] = {"id": n, "name": sid, "labels": {"study": sid, "delete_by": hetzner.label_time(t + 3_600_000)}}
    cfd.save({"id": sid, "name": sid, "state": "running", "round": 1, "fetched_round": 1, "created": t,
              "delete_by": t + 3_600_000, "keep_minutes": 60, "cases": {}, "results": TMP,
              "box": {"id": n, "ip": "192.0.2.7"}, **over})
    eventually(f"{sid}'s follower waits", lambda: os.path.exists(at(sid, "waiting")))


cfd.api, cfd.SSH_RETRY_S, cfd.DELETE_WAIT_S = api, 0.1, 0.05
cfd.ssh_argv = lambda st, known_hosts=None: ["env", f"LOST={LOST}", "sh", "-c", SSH, os.path.join(TMP, st["id"])]
cfd.app.emit = lambda name, data, **kw: beats.append(data) if name == "heartbeat" else None
hetzner.token = lambda: "test-key"
cfd.serving.set()


def by_call(sid):
    assert cfd.delete(sid)["verified_clean"] is True


def by_reap(sid):
    with cfd.holding(sid) as st:
        st["delete_by"] = cfd.now_ms() - 1
    servers[cfd.load(sid)["box"]["id"]]["labels"]["delete_by"] = "20200101T0000Z"
    cfd.reap()


try:
    # The box deleted by a call, by reap: the follower's wait is over before Hetzner is asked, and nothing is wrong.
    for n, (sid, delete) in enumerate({"called": by_call, "reaped": by_reap}.items(), 1):
        followed(sid, n)
        delete(sid)
        touch(sid, "drop")  # the connection to a box that's gone drops, if anything still holds it
        eventually(f"{sid}'s follower ends", lambda: sid not in cfd.followers)
        assert cfd.load(sid)["state"] == "deleted" and n not in servers, cfd.load(sid)
        assert beat() is None, f"{sid}: a deleted box's follower ending is no failure: {beats[-1]}"
        assert waiting_at_delete.pop() is False, f"{sid}: its wait ends before its box does"

    # By its own delete-by: the follower deletes the box itself, then ends.
    followed("deadline", 3, delete_by=cfd.now_ms() + 1500)
    touch("deadline", "answer")
    with cfd.holding("deadline") as st:
        st["delete_by"] = cfd.now_ms() - 1
    eventually("the deadline's follower ends", lambda: "deadline" not in cfd.followers)
    assert cfd.load("deadline")["state"] == "deleted" and 3 not in servers and beat() is None, beats[-1]

    # A connection lost to a box that should be up is an error, for as long as it's so.
    followed("alive", 4)
    touch("alive", "drop")
    eventually("the lost connection is an error", lambda: LOST in (beat() or ""))
    assert "alive: following" in beat() and "last failed" in beats[-1]["summary"], beats[-1]
    os.remove(at("alive", "drop"))
    eventually("the follower waits again", lambda: os.path.exists(at("alive", "waiting")))
    touch("alive", "answer")
    eventually("last_error clears once the box answers", lambda: beat() is None)

    # An error standing when its study ends goes with it.
    touch("alive", "drop")
    eventually("the lost connection is an error", lambda: LOST in (beat() or ""))
    cfd.delete("alive")
    eventually("the follower ends", lambda: "alive" not in cfd.followers)
    assert beat() is None, beats[-1]

    # Reaping that fails is an error until it works; a failed call is one for one beat.
    def down(method, path, body=None):
        raise hetzner.HetznerError(503, "unavailable", "Hetzner is down")

    cfd.api = down
    cfd.reap()
    assert "reaping" in beat() and "reaping" in beat(), beats[-1]
    cfd.api = api
    cfd.reap()
    assert beat() is None, beats[-1]
    cfd.failing("call", "start: no")
    assert beat() == "start: no" and beat() is None, beats[-1]
finally:
    for sid in ("called", "reaped", "deadline", "alive"):
        touch(sid, "drop")
    shutil.rmtree(TMP, ignore_errors=True)

print("cfd follow: a deleted box ends its follower's wait, no failure; a live box's lost connection is one until it answers")
