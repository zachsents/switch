"""box: one plain, temporary Hetzner box (Ubuntu 24.04) for work too heavy for this machine: a build, a lint, a test run.

It rents through hetzner.py with cfd's ssh key (cfd.keypair, cfd.hetzner_key, cfd.ssh_argv), labels the box temp=true,
made_by=box and delete_by=<YYYYMMDDTHHMMZ>, and its own loop deletes any box of its past that delete-by. box_start
reuses a live box of its own rather than renting a second; box_delete takes it down and checks Hetzner holds nothing
of it. Renting a short-lived box is the agent's call (the user, Nov 17): its delete-by holds the spend.

The box is shared by every task, so each command on it, box_run's or one over plain ssh, goes through box_gate/gate.py
there (install_gate puts it in): a heavy one starts once the memory it needs is there and waits in line until then, and
one killed for memory says so. A box_run can also send the folder first, install its packages and bring files back; one
that outlives its call ends as a box_run event.
"""

import datetime
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
import threading
import time

import cfd
import hetzner
import sbmcp
from server import app, part_home

NAME = "box"
HOME = part_home(NAME)
MAX_HOURS = 24
DEFAULT_HOURS = 4
TYPES = ("cpx41", "cpx42", "cpx51", "cpx52")  # ~8 shared vCPU and 16 GB first; the next one Hetzner offers there
WAIT_S = 540  # a call answers before ten minutes, with how far it got
RUN_MAX_S = 1200
REAP_S = float(os.environ.get("BOX_REAP_S") or 600)
OUT_HEAD, OUT_TAIL = 6000, 14000
EXCLUDE = [".git", "node_modules", ".DS_Store"]
# what setup steps and jobs start with: cloud-init runs the setup with no HOME, and an installer's bin (bun's, pip's) is found
ENV = ("export HOME=/root USER=root LANG=C.UTF-8 PATH=/root/.bun/bin:/root/.local/bin:/root/.cargo/bin:"
       "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")

GATE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "box_gate")
GATE_FILES = {"gate.py": "/opt/boxgate/gate.py", "ssh.sh": "/opt/boxgate/ssh", "docker.sh": "/usr/local/bin/docker"}
# what a checkout's build leaves there, kept when the folder is sent again
BUILT = ["node_modules", ".next", ".turbo", "dist", "build", "out", "target", "test-results", "playwright-report", ".venv",
         "*.tsbuildinfo"]
LOCKFILES = (("bun.lock", "bun install --frozen-lockfile"), ("bun.lockb", "bun install --frozen-lockfile"),
             ("pnpm-lock.yaml", "pnpm install --frozen-lockfile"), ("yarn.lock", "yarn install --frozen-lockfile"),
             ("package-lock.json", "npm ci"))

app.event("box_run", "A box run that outlived the call that started it: how it ended", stream="box/runs", kind="observation")

state = {"calls": 0, "failed": 0, "last_error": None, "rented": 0, "reused": 0, "deleted": 0, "last_reap": None}
renting = threading.Lock()


def now_ms():
    return int(time.time() * 1000)


def iso_ms(text):
    try:
        return int(datetime.datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp() * 1000)
    except (AttributeError, ValueError):
        return None


# ---------------------------------------------------------------------------------------------
# What it keeps: boxes.json, by server id (what Hetzner doesn't say: its price, the setup it ran)


def records():
    try:
        with open(os.path.join(HOME, "boxes.json")) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def keep(rec):
    recs = records()
    recs[str(rec["id"])] = rec
    cut = now_ms() - 7 * 86_400_000
    recs = {k: v for k, v in recs.items() if not v.get("deleted_at") or v["deleted_at"] > cut}
    tmp = os.path.join(HOME, "boxes.json.tmp")
    with open(tmp, "w") as f:
        json.dump(recs, f, indent=1)
    os.replace(tmp, os.path.join(HOME, "boxes.json"))


def record(srv):
    """A server as this part keeps it: Hetzner's facts merged into what it kept."""
    rec = records().get(str(srv["id"])) or {}
    labels = srv.get("labels") or {}
    rec.update({"id": srv["id"], "name": srv["name"], "status": srv.get("status"),
                "ip": ((srv.get("public_net") or {}).get("ipv4") or {}).get("ip"),
                "type": (srv.get("server_type") or {}).get("name"), "cores": (srv.get("server_type") or {}).get("cores"),
                "location": ((srv.get("datacenter") or {}).get("location") or {}).get("name") or rec.get("location"),
                "created": iso_ms(srv.get("created")) or rec.get("created"),
                "delete_by": hetzner.parse_label_time(labels.get("delete_by", "")), "purpose": labels.get("purpose")})
    rec.setdefault("setup", [])
    return rec


def mine():
    """Its boxes Hetzner holds now, oldest first."""
    servers = hetzner.api("GET", "/servers?label_selector=made_by%3Dbox&per_page=50").get("servers") or []
    return sorted((record(s) for s in servers), key=lambda r: r.get("created") or 0)


def live(boxes):
    t = now_ms()
    return [b for b in boxes if b["status"] not in ("deleting", "off", "stopping") and (b.get("delete_by") or 0) > t + 60_000]


def find(box=None):
    """A live box of its own by id or name, or the one there is."""
    boxes = live(mine())
    if box:
        hits = [b for b in boxes if str(box) in (str(b["id"]), b["name"])]
        if not hits:
            raise sbmcp.Refused(f"no live box {box!r}: box_status lists them")
        return hits[0]
    if not boxes:
        raise sbmcp.Refused("no live box: box_start rents one")
    return boxes[-1]


# ---------------------------------------------------------------------------------------------
# The box over ssh


def ssh(b):
    return cfd.ssh_argv({"id": NAME, "box": {"ip": b["ip"]}}, known_hosts=os.path.join(HOME, f"known_hosts-{b['id']}"))


def remote(b, command, stdin=None, timeout=60):
    """(exit code, stdout, stderr) of a command on the box."""
    try:
        # BOXGATE=off: this part's own small calls don't go through the gate (box_gate/ssh.sh); runs do, by gate.py run
        done = subprocess.run(ssh(b) + ["BOXGATE=off", "bash", "-lc", shlex.quote(command)], input=stdin, capture_output=True,
                              timeout=timeout)
    except subprocess.TimeoutExpired:
        return 124, b"", f"timed out after {timeout} s".encode()
    return done.returncode, done.stdout, done.stderr


def text(b):
    return b.decode("utf-8", "replace") if isinstance(b, bytes) else (b or "")


def setup_state(b, timeout=20):
    """ready, failed: <why>, setting up, or unreachable (ssh doesn't answer yet)."""
    code, out, _ = remote(b, "if [ -e /root/box-failed ]; then echo failed: $(cat /root/box-failed); "
                             "elif [ -e /root/box-ready ]; then echo ready; else echo setting up; fi", timeout=timeout)
    return text(out).strip() if code == 0 else "unreachable"


def wait_ready(b, until):
    """Waits for ssh and the first boot's setup, at most until `until` (epoch s): its last state."""
    got = "unreachable"
    while time.time() < until:
        got = setup_state(b)
        if got == "ready" or got.startswith("failed"):
            return got
        time.sleep(5)
    return got


gated = {}  # server id: the gate's version there, as this process put it


def install_gate(b):
    """Puts the gate on a box that hasn't this version of it: its files, and the key's command= in authorized_keys, so
    what comes over plain ssh goes through it too. Sessions already open go on as they are."""
    files = {}
    for name in GATE_FILES:
        with open(os.path.join(GATE, name)) as f:
            files[name] = f.read()
    version = hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()[:16]
    if gated.get(b["id"]) == version:
        return
    key = cfd.keypair()[1].split()[1]
    lines = ["set -e", f"[ \"$(cat /opt/boxgate/version 2>/dev/null)\" != {version} ] || exit 0", "mkdir -p /opt/boxgate"]
    for name, there in GATE_FILES.items():
        lines += [f"cat > {there}.new <<'BOXGATE_END'", files[name].rstrip("\n"), "BOXGATE_END",
                  f"chmod 755 {there}.new", f"mv -f {there}.new {there}"]
    lines += ["got=0; SSH_ORIGINAL_COMMAND='exit 7' /opt/boxgate/ssh < /dev/null || got=$?",
              "[ $got = 7 ] || { echo 'a command through it answered' $got; exit 1; }",  # before anything goes through it
              "k=/root/.ssh/authorized_keys",
              f"awk -v key={shlex.quote(key)} 'index($0, key) && $1 == \"ssh-ed25519\" "
              "{ print \"command=\\\"/opt/boxgate/ssh\\\" \" $0; next } { print }' $k > $k.new",
              "chmod 600 $k.new", "mv -f $k.new $k", f"echo {version} > /opt/boxgate/version"]
    code, out, err = remote(b, "bash -s", stdin="\n".join(lines).encode() + b"\n", timeout=60)
    if code != 0:
        raise RuntimeError(f"{b['name']} didn't take the memory gate (exit {code}): {(text(err) or text(out)).strip()[-500:]}")
    gated[b["id"]] = version


def gate(b, *words, timeout=30):
    """What the box's gate answers (status, stop): its JSON."""
    code, out, err = remote(b, "python3 -I /opt/boxgate/gate.py " + " ".join(shlex.quote(w) for w in words), timeout=timeout)
    if code != 0:
        raise RuntimeError(f"{b['name']}'s gate said (exit {code}): {text(err).strip()[-300:]}")
    return json.loads(text(out))


def cloud_init(pubkey, setup=()):
    """First boot: cfd's key for root, a few tools, the setup commands in turn, then /root/box-ready (or /root/box-failed
    with the step that failed; /root/box-setup.log has their output)."""
    script = [ENV, "cd /root", "set -o pipefail"]
    for i, s in enumerate(setup):
        script.append(f"( {s} ) || {{ echo 'setup step {i + 1} failed' > /root/box-failed; exit 1; }}")
    script.append("touch /root/box-ready")
    lines = ["#cloud-config", "ssh_authorized_keys:", f"  - {pubkey.strip()}", "package_update: true",
             "packages: [rsync, git, curl, unzip, build-essential]", "write_files:",
             "  - path: /root/box-setup.sh", "    permissions: '0700'", "    content: |", "      #!/bin/bash"]
    lines += [f"      {line}" for line in script]
    lines += ["runcmd:", "  - [bash, -lc, '/root/box-setup.sh > /root/box-setup.log 2>&1']"]
    return "\n".join(lines) + "\n"


def run_setup(b, setup, until):
    """Setup steps a reused box hasn't run yet, over ssh: the first failure, or None."""
    for s in setup:
        if s in b["setup"]:
            continue
        code, out, err = remote(b, s, timeout=max(30, int(until - time.time())))
        if code != 0:
            return f"setup {s!r} (exit {code}): {(text(err) or text(out)).strip()[-800:]}"
        b["setup"].append(s)
        keep(b)
    return None


# ---------------------------------------------------------------------------------------------
# Money: the type, its price and the project's cores


def pick_type(server_type, location):
    for t in [server_type] if server_type else TYPES:
        hourly, currency = hetzner.price(t, location)
        if hourly is not None:
            return t, hourly, currency
    raise ValueError(f"Hetzner offers none of {', '.join([server_type] if server_type else TYPES)} in {location}")


def cores_in_use():
    """The project's servers' cores (Hetzner's API doesn't say the account's limit; a rent over it is refused)."""
    servers = hetzner.api("GET", "/servers?per_page=50").get("servers") or []
    return sum((s.get("server_type") or {}).get("cores") or 0 for s in servers), len(servers)


def view(b):
    t = now_ms()
    spent, hours = hetzner.cost(b["created"], b.get("deleted_at") or t, b.get("price_hourly")) if b.get("created") else (None, None)
    return {"id": b["id"], "name": b["name"], "ip": b.get("ip"), "status": b.get("status"), "type": b.get("type"),
            "cores": b.get("cores"), "location": b.get("location"), "purpose": b.get("purpose"),
            "created": cfd.pt(b.get("created")), "delete_by": cfd.pt(b.get("delete_by")),
            "price": f"{b['price_hourly']:.4f} {b.get('currency')}/h" if b.get("price_hourly") else None,
            "cost_so_far": f"{spent} {b.get('currency')} ({hours} h started)" if spent is not None else None,
            "setup": b.get("setup") or [], "ssh": " ".join(shlex.quote(a) for a in ssh(b)) if b.get("ip") else None}


# ---------------------------------------------------------------------------------------------
# Tools


@app.tool(name="box_start", schema={
    "type": "object",
    "properties": {
        "hours": {"type": "number", "description": "Its delete-by, in hours from now (default 4, at most 24 after it was made): the box is deleted then, whatever it's doing. A reused box's delete-by only moves later."},
        "setup": {"type": "array", "items": {"type": "string"}, "description": "Shell commands run once, as root, in turn (e.g. 'curl -fsSL https://bun.sh/install | bash'). A reused box runs the ones it hasn't yet."},
        "server_type": {"type": "string", "description": "Hetzner server type (default cpx41, 8 shared vCPU and 16 GB, or the next Hetzner offers there)."},
        "location": {"type": "string", "description": "Hetzner location (default hil, Hillsboro)."},
        "purpose": {"type": "string", "description": "What it's for, in a few words, kept on its label."},
    },
})
def start(hours=DEFAULT_HOURS, setup=None, server_type=None, location="hil", purpose=None):
    "Rents one plain Ubuntu 24.04 Hetzner box (the user's money, until its delete-by at most), or reuses the live one it rented already, and answers once ssh answers and its setup ran: its id, IP and delete-by. box_run runs commands on it, box_send sends a folder, box_delete deletes it."
    state["calls"] += 1
    try:
        if not hetzner.token():
            raise sbmcp.Refused("no Hetzner key: connect Hetzner Cloud in Switch's connections")
        hours = float(hours)
        if not 0 < hours <= MAX_HOURS:
            raise sbmcp.Refused(f"hours: its delete-by is at most {MAX_HOURS} h out")
        setup = [s for s in (setup or []) if s and s.strip()]
        until = time.time() + WAIT_S
        with renting:
            boxes = live(mine())
            if boxes:
                b = boxes[-1]
                want = min(now_ms() + int(hours * 3_600_000), b["created"] + MAX_HOURS * 3_600_000)
                if want > b["delete_by"] + 60_000:
                    label = cfd.relabel(b["id"], want)
                    b["delete_by"] = hetzner.parse_label_time(label)
                keep(b)
                state["reused"] += 1
                reused = True
            else:
                used, count = cores_in_use()
                server_type, hourly, currency = pick_type(server_type, location)
                created = now_ms()
                labels = {"temp": "true", "made_by": NAME, "delete_by": hetzner.label_time(created + int(hours * 3_600_000))}
                if purpose:
                    labels["purpose"] = re.sub(r"[^a-z0-9]+", "-", purpose.lower()).strip("-")[:63].strip("-") or "box"
                _, pubkey = cfd.keypair()
                body = {"name": f"temp-box-{time.strftime('%m%d-%H%M')}", "server_type": server_type, "location": location,
                        "image": "ubuntu-24.04", "labels": labels, "start_after_create": True, "ssh_keys": [cfd.hetzner_key()],
                        "user_data": cloud_init(pubkey, setup), "public_net": {"enable_ipv4": True, "enable_ipv6": True}}
                try:
                    made = hetzner.api("POST", "/servers", body)["server"]
                except hetzner.HetznerError as e:
                    hint = (f" The project already runs {count} servers with {used} cores: delete one, or ask for a smaller type."
                            if e.code == "resource_limit_exceeded" else "")
                    raise ValueError(f"Hetzner wouldn't rent the box: {e.message}.{hint}")
                b = record(made)
                b.update(location=b["location"] or location, price_hourly=hourly, currency=currency, setup=list(setup), cores_before=used)
                keep(b)
                state["rented"] += 1
                reused = False
        got = wait_ready(b, until)
        if reused and got == "ready" and setup:
            failed = run_setup(b, setup, until)
            got = f"failed: {failed}" if failed else got
        if got == "ready":
            install_gate(b)
        out = dict(view(b), reused=reused, setup_state=got)
        if not reused:
            out["project_cores_before"] = b.get("cores_before")
        if got != "ready":
            out["next"] = ("box_status says when it's ready; /root/box-setup.log on it has the setup's output"
                           if not got.startswith("failed") else "box_run 'tail -50 /root/box-setup.log' says why")
        return out
    except Exception as e:
        state["failed"] += 1
        state["last_error"] = f"start: {e}"
        raise


class Died(RuntimeError):
    """A job gone without an exit."""


def job_result(b, job, wait_until):
    """Waits for a job on the box until `wait_until` (epoch s): its exit and output (head and tail), or how far it got."""
    d = f"/root/jobs/{job}"
    code = None
    # gap-filler: only for a job started before the lock, which says nothing as it ends; a locked one answers at once
    while True:
        # the job holds {d}/lock while it runs: flock answers the moment it ends, in one call (a job started before
        # the lock, with no lock file, is looked at every 5 s instead)
        left = max(1, int(wait_until - time.time()))
        c, out, _ = remote(b, f"if [ -e {d}/lock ]; then timeout {left} flock -s {d}/lock true; else sleep 5; fi; "
                              f"cat {d}/exit 2>/dev/null || {{ [ -e {d}/lock ] && flock -n -s {d}/lock true && "
                              f"{{ sleep 1; cat {d}/exit 2>/dev/null || echo died; }}; }}", timeout=left + 30)
        if text(out).strip() == "died":  # nothing holds it and it wrote no exit: killed from outside, or the box restarted
            raise Died(f"job {job} on {b['name']} was killed from outside before it could say how it ended")
        if text(out).strip().lstrip("-").isdigit():
            code = int(text(out).strip())
            break
        if time.time() >= wait_until:
            break
        if c not in (0, 1):
            time.sleep(5)  # ssh didn't get through: try again while there's time
    c, out, err = remote(b, f"test -d {d} || exit 3; cat {d}/state.json 2>/dev/null; echo; n=$(wc -c < {d}/out); echo $n; "
                            f"if [ $n -le {OUT_HEAD + OUT_TAIL} ]; then cat {d}/out; else head -c {OUT_HEAD} {d}/out; "
                            f"printf '\\n<<1>>\\n'; tail -c {OUT_TAIL} {d}/out; fi", timeout=60)
    if c == 3:
        raise sbmcp.Refused(f"no job {job} on {b['name']}")
    told, _, body = text(out).partition("\n")
    size, _, body = body.partition("\n")
    try:
        facts = json.loads(told)
    except ValueError:
        facts = {}  # a job from before the gate
    size = int(size.strip() or 0)
    cut = size > OUT_HEAD + OUT_TAIL
    if cut:
        body = body.replace("\n<<1>>\n", f"\n... [{size - OUT_HEAD - OUT_TAIL} bytes cut] ...\n", 1)
    res = {"box": b["name"], "job": job, "output": body, "bytes": size, "cut": cut}
    if facts:
        res["memory"] = {k: facts.get(k) for k in ("needs_gb", "guessed", "limit_gb", "peak_gb", "queued_s") if facts.get(k) is not None}
    if facts.get("refused"):
        raise sbmcp.Refused(facts["refused"])
    if code is None:
        tell_end(job)
        waits = facts.get("state") == "queued"
        res.update({"queued": facts.get("waiting") or "for memory"} if waits else {"running": True},
                   next=f"it {'starts by itself, then ' if waits else ''}ends as an analysis.box_run event with payload.data.facts.job "
                        f"{job!r}: expect that and end your turn, or box_run with job {job!r} waits again")
        return res
    if facts.get("killed_for_memory"):
        res["killed_for_memory"] = facts["killed_for_memory"]
    res.update(exit=code, timed_out=code == 124)
    if facts.get("left_running"):
        tell_end(job)
        res.update(left_running=True, next="what it left in the background still counts toward its memory and is stopped past it; "
                                           f"an analysis.box_run event with payload.data.facts.job {job!r} says when it's over. Run it in the foreground "
                                           "instead: a long run answers its job id and ends the same way")
    brought = bring(b, job)
    if brought:
        res["fetched"] = brought
    return res


# ---------------------------------------------------------------------------------------------
# Runs that outlive their call: jobs.json has what's left to do for each once it ends (files to bring back, an event)

jobs_lock = threading.RLock()
bringing = threading.Lock()


def jobs():
    try:
        with open(os.path.join(HOME, "jobs.json")) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def keep_job(job, **facts):
    """Changes what's kept of a run, or drops it (gone=True)."""
    with jobs_lock:
        kept = jobs()
        if facts.get("gone"):
            kept.pop(job, None)
        else:
            kept[job] = {**kept.get(job, {}), **facts}
        tmp = os.path.join(HOME, "jobs.json.tmp")
        with open(tmp, "w") as f:
            json.dump(kept, f, indent=1)
        os.replace(tmp, os.path.join(HOME, "jobs.json"))


def bring(b, job):
    """Brings back what a finished run's caller asked for, once: {there: here, or what went wrong}."""
    with bringing:
        rec = jobs().get(job) or {}
        if "fetched" in rec or not rec.get("fetch"):
            return rec.get("fetched")
        got = {}
        for there, here in rec["fetch"].items():
            try:
                code, out, _ = remote(b, f"if [ -d {shlex.quote(there)} ]; then echo dir; elif [ -e {shlex.quote(there)} ]; then echo file; fi")
                sort = text(out).strip()
                if code != 0 or not sort:
                    got[there] = "not on the box"
                    continue
                os.makedirs(here if sort == "dir" else os.path.dirname(here), exist_ok=True)
                fetch(b, there, here, folder=sort == "dir")
                got[there] = here
            except (OSError, RuntimeError) as e:
                got[there] = f"not fetched: {e}"
        keep_job(job, fetched=got)
        return got


watching = set()


def tell_end(job):
    """Watches a run a call left going, for its box_run event."""
    with jobs_lock:
        if job in watching or job not in jobs():
            return
        watching.add(job)
        keep_job(job, tell=True)
    threading.Thread(target=watch, args=(job,), daemon=True).start()


def watch(job):
    rec = jobs()[job]
    facts = {"job": job, "box": rec["box"], "command": rec["command"][:200]}
    try:
        while True:
            try:
                b = find(rec["box"])
                res = job_result(b, job, time.time() + WAIT_S)
            except (sbmcp.Refused, Died) as e:
                facts.update(state="lost", error=str(e))
                break
            except Exception as e:  # noqa: BLE001 - Hetzner or ssh didn't answer: the run goes on, so does this
                state["last_error"] = f"watching {job}: {type(e).__name__}: {e}"
                time.sleep(30)
                continue
            if res.get("left_running"):
                remote(b, f"timeout {WAIT_S} flock -s /root/jobs/{job}/left.lock true", timeout=WAIT_S + 30)
                continue
            if "exit" in res:
                facts.update(state="ended", exit=res["exit"], timed_out=res["timed_out"], tail=res["output"][-1500:],
                             **{k: res[k] for k in ("killed_for_memory", "fetched", "memory") if k in res})
                break
        how = ("killed for memory" if facts.get("killed_for_memory") else "lost" if facts["state"] == "lost" else f"exit {facts['exit']}")
        app.emit("box_run", {"entity": f"box-run:{job}", "summary": f"Box run {job}: {how}", "facts": facts})
        keep_job(job, tell=False)
    finally:
        watching.discard(job)


def resume():
    """After a restart: the runs still to be told about, and what's a day old forgotten."""
    for job, rec in jobs().items():
        if rec.get("tell"):
            with jobs_lock:
                if job in watching:
                    continue
                watching.add(job)
            threading.Thread(target=watch, args=(job,), daemon=True).start()
        elif now_ms() - rec["at"] > 86_400_000:
            keep_job(job, gone=True)


@app.tool(name="box_run", schema={
    "type": "object",
    "properties": {
        "command": {"type": "string", "description": "A shell command, run as root in a login bash on the box (stdout and stderr together)."},
        "folder": {"type": "string", "description": "A folder here (a worktree) to send first, and run in: less .git and what git ignores, node_modules and build output there kept. A path here gets its own folder on the box, so no two tasks share one."},
        "install": {"type": "boolean", "description": "Install the folder's packages first, by its lockfile (default true with folder, when it has one)."},
        "fetch": {"type": "object", "additionalProperties": {"type": "string"}, "description": "Files or folders to bring back once it ends, whatever its exit: {path on the box (from where it runs): path here}."},
        "env": {"type": "object", "additionalProperties": {"type": "string"}, "description": "Environment for it (no secrets)."},
        "memory_gb": {"type": "number", "description": "What it needs at its most, all its processes together: it starts once that's free and is killed past it. Leave it out when you don't know: what the same kind of run took in that folder before is used, else a guess (6 for a test suite or a container, 3 for the rest). 0 for a look that should never wait."},
        "cwd": {"type": "string", "description": "Where it runs (default the folder sent, else /root; a folder box_send sent is under /root/work)."},
        "timeout_s": {"type": "integer", "description": "How long it may run before it's killed, its wait for memory not counted (default 600, at most 1200)."},
        "job": {"type": "string", "description": "A job a call answered queued or still running: waits for it again (no command)."},
        "stop": {"type": "boolean", "description": "With job: stop it, or take it out of the line."},
        "box": {"type": "string", "description": "The box's id or name (default the live one)."},
    },
})
def run(command=None, cwd=None, timeout_s=600, job=None, box=None, folder=None, install=None, fetch=None, env=None,
        memory_gb=None, stop=False):
    "Runs a shell command on the box, shared by every task, and answers its exit code and output (its head and tail when long). With folder it does the whole of send, install, build or test, and fetch in one call: no wrapper script needed. A heavy command (a build, a test run, a browser, a container) starts once the box has the memory for it, else it waits in line and starts by itself: never check free memory, sleep or retry for room. killed_for_memory says when that's what ended it. A command queued or running at about nine minutes answers its job id and ends as an analysis.box_run event; box_run with that job waits again."
    state["calls"] += 1
    b = find(box)
    if job:
        if not re.fullmatch(r"[0-9a-z-]+", job):
            raise sbmcp.Refused(f"job: {job!r} isn't one box_run answered")
        if stop:
            return dict(gate(b, "stop", job, timeout=120), box=b["name"], job=job)
        return job_result(b, job, time.time() + WAIT_S)
    if not command or not command.strip():
        raise sbmcp.Refused("command: what to run, or job: one to wait for")
    if memory_gb is not None and not 0 <= float(memory_gb) < 1000:
        raise sbmcp.Refused("memory_gb: gigabytes it needs, or 0")
    for name in env or {}:
        if not re.fullmatch(r"[A-Za-z_]\w*", name):
            raise sbmcp.Refused(f"env: {name!r} isn't a variable's name")
    until = time.time() + WAIT_S
    timeout_s = max(5, min(int(timeout_s), RUN_MAX_S))
    install_gate(b)
    sent = None
    if folder:
        src = os.path.realpath(os.path.expanduser(folder))
        sent = send_checkout(b, src)
        cwd = os.path.join(sent["to"], cwd) if cwd else sent["to"]
        step = next((how for name, how in LOCKFILES if os.path.exists(os.path.join(src, name))), None)
        if install and not step:
            raise sbmcp.Refused(f"install: {src} has no lockfile ({', '.join(n for n, _ in LOCKFILES)})")
        if step and install is not False:
            # quiet when it works: its output would bury the command's
            command = (f"( cd {shlex.quote(sent['to'])} && {step} ) > /tmp/install-$$.log 2>&1 || {{ code=$?; echo 'install failed:'; tail -60 /tmp/install-$$.log; "
                       f"rm -f /tmp/install-$$.log; exit $code; }}\nrm -f /tmp/install-$$.log\n{command}")
    cwd = cwd or "/root"
    job = time.strftime("%m%d-%H%M%S-") + os.urandom(2).hex()
    d = f"/root/jobs/{job}"
    keep_job(job, at=now_ms(), box=str(b["id"]), command=command,
             fetch={os.path.join(cwd, there): os.path.abspath(os.path.expanduser(here)) for there, here in (fetch or {}).items()})
    sets = "".join(f"export {k}={shlex.quote(str(v))}\n" for k, v in (env or {}).items())
    script = f"{ENV}\n{sets}cd {shlex.quote(cwd)} || exit 97\n{command}\n"
    need = "" if memory_gb is None else f"--need {float(memory_gb)} "
    # one call writes the job and starts it apart from this ssh session (setsid -f, every fd off it), so the call
    # returns at once whatever the job does and however loaded the box is
    # the lock is taken before the job forks and held by it (fd 9, not passed on to the command) until its exit is written
    gated_run = (f"python3 -I /opt/boxgate/gate.py run --id {job} --command {d}/cmd.sh --state {d}/state.json "
                 f"--cwd {shlex.quote(cwd)} --timeout {timeout_s} {need}{d}/cmd.sh 9>&- > {d}/out 2>&1; echo $? > {d}/exit")
    launch = (f"mkdir -p {d} && cat > {d}/cmd.sh && : > {d}/out && exec 9> {d}/lock && flock 9 && "
              f"setsid -f bash -c {shlex.quote(gated_run)} < /dev/null > /dev/null 2>&1")
    code, out, err = remote(b, launch, stdin=script.encode(), timeout=60)
    if code != 0:
        why = (text(err) or text(out)).strip()[-500:]
        seen, _, _ = remote(b, f"test -e {d}/lock", timeout=60)
        if seen == 1:
            keep_job(job, gone=True)
            raise RuntimeError(f"{b['name']} didn't start the job (exit {code}): {why}")
        if seen != 0:  # can't tell: the job may be running, so its id comes back to wait on
            return {"box": b["name"], "job": job, "running": None, "start_error": f"exit {code}: {why}",
                    "next": f"box_run with job {job!r} waits for it (or says it's not there)"}
    res = job_result(b, job, until)
    if sent:
        res["sent"] = {k: sent[k] for k in ("to", "seconds")}
    return res


def rsync_to(b, src, to, options):
    """Sends a folder's contents with rsync: how long it took."""
    rsync = shutil.which("rsync") or "/usr/bin/rsync"
    code, out, err = remote(b, f"command -v rsync >/dev/null && mkdir -p {shlex.quote(to)}", timeout=30)
    if code != 0:
        raise RuntimeError(f"{b['name']} isn't ready for rsync (exit {code}): {(text(err) or text(out)).strip()[-300:]}")
    argv = [rsync, "-az", "-e", " ".join(shlex.quote(a) for a in ssh(b)[:-1]), *options, src + "/", f"{ssh(b)[-1]}:{to}/"]
    t = time.time()
    try:
        done = subprocess.run(argv, capture_output=True, timeout=WAIT_S, env=dict(os.environ, COPYFILE_DISABLE="1"))
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"rsync took over {WAIT_S} s: send a smaller folder, or exclude more")
    if done.returncode != 0:
        raise RuntimeError(f"rsync said (exit {done.returncode}): {(text(done.stderr) or text(done.stdout)).strip()[-800:]}")
    return round(time.time() - t, 1)


def send_checkout(b, src):
    """Sends a worktree as git sees it: tracked and new files, less what it ignores; what was built or installed there
    stays. Its folder there is the path's own (two worktrees of one name don't write over each other)."""
    if not os.path.isdir(src):
        raise sbmcp.Refused(f"folder: {src} isn't a folder here")
    to = f"/root/work/{os.path.basename(src)}-{hashlib.sha256(src.encode()).hexdigest()[:6]}"
    ignored = subprocess.run(["git", "-C", src, "ls-files", "-z", "-o", "-i", "--exclude-standard", "--directory"],
                             capture_output=True)
    names = [n for n in text(ignored.stdout).split("\0") if n] if ignored.returncode == 0 else []
    options = ["--delete", "--exclude", "/.git", "--exclude", ".DS_Store", "--exclude", "node_modules"]
    for name in names:
        options += ["--exclude", "/" + re.sub(r"([*?\[\\])", r"\\\1", name)]
    for name in BUILT:
        options += ["--filter", f"P {name}"]
    return {"to": to, "seconds": rsync_to(b, src, to, options)}


@app.tool(name="box_send", schema={
    "type": "object",
    "properties": {
        "folder": {"type": "string", "description": "A folder here."},
        "to": {"type": "string", "description": "Where on the box (default /root/work/<the folder's name>)."},
        "exclude": {"type": "array", "items": {"type": "string"}, "description": "rsync patterns left out (default .git, node_modules, .DS_Store; [] sends everything)."},
        "delete": {"type": "boolean", "description": "Delete files there that aren't here (default true), so the copy matches."},
        "box": {"type": "string", "description": "The box's id or name (default the live one)."},
    },
    "required": ["folder"],
})
def send(folder, to=None, exclude=None, delete=True, box=None):
    "Sends a folder here to the box with rsync (box_run's folder sends a worktree and runs in it, in one call) (only what changed after the first time), and answers where it is there and its size. rsync keeps the files' times: fine for bun and tsc, but a build cache judged by mtime (cargo) wants the sources touched there first."
    state["calls"] += 1
    b = find(box)
    src = os.path.abspath(os.path.expanduser(folder))
    if not os.path.isdir(src):
        raise sbmcp.Refused(f"folder: {src} isn't a folder here")
    to = (to or f"/root/work/{os.path.basename(src.rstrip('/'))}").rstrip("/")
    options = ["--delete"] if delete else []
    for pat in EXCLUDE if exclude is None else exclude:
        options += ["--exclude", pat]
    seconds = rsync_to(b, src, to, options)
    code, out, _ = remote(b, f"du -sh {shlex.quote(to)} | cut -f1; find {shlex.quote(to)} -type f | wc -l", timeout=60)
    size, _, files = text(out).strip().partition("\n")
    return {"box": b["name"], "to": to, "size": size or None, "files": int(files) if files.strip().isdigit() else None,
            "seconds": seconds}


def fetch(b, there, here, timeout=WAIT_S, folder=True):
    """Brings a folder on the box back here with rsync (what changed only), there's files into here; or one file."""
    rsync = shutil.which("rsync") or "/usr/bin/rsync"
    argv = [rsync, "-az", "-e", " ".join(shlex.quote(a) for a in ssh(b)[:-1]), 
            f"{ssh(b)[-1]}:{there.rstrip('/')}" + ("/" if folder else ""), here.rstrip("/") + ("/" if folder else "")]
    try:
        done = subprocess.run(argv, capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"rsync back from {b['name']} took over {timeout} s")
    if done.returncode != 0:
        raise RuntimeError(f"rsync back from {b['name']} said (exit {done.returncode}): "
                           f"{(text(done.stderr) or text(done.stdout)).strip()[-800:]}")


@app.tool(name="box_status", read_only=True)
def status():
    "Its boxes Hetzner holds now (id, IP, type, delete-by, cost so far), each one's memory with the runs going and waiting in line, the project's cores in use, and boxes deleted in the last day with what they cost."
    boxes = mine()
    used, count = cores_in_use()
    held = {str(b["id"]) for b in boxes}
    gone = [dict(view(r), deleted=cfd.pt(r["deleted_at"]), verified_clean=r.get("verified_clean"), left=r.get("left"))
            for k, r in records().items() if k not in held and r.get("deleted_at") and now_ms() - r["deleted_at"] < 86_400_000]
    shown = []
    for b in boxes:
        shown.append(view(b))
        if live([b]) and b.get("ip"):
            try:
                shown[-1]["memory"] = gate(b, "status", timeout=15)
            except (RuntimeError, ValueError) as e:
                shown[-1]["memory"] = {"error": str(e)}
    return {"boxes": shown, "project": {"servers": count, "cores_in_use": used},
            "deleted": [{k: v for k, v in g.items() if k not in ("ssh", "status")} for g in gone],
            "last_reap": state["last_reap"]}


CLEAN_WAIT_S = 180  # how long a delete waits for Hetzner to drop the server and its IPs before it says what's left
CLEAN_POLL_S = 5
RECHECK_MS = 2 * 86_400_000  # a box deleted with something left is checked again each reap for this long


def holdings(b):
    """What Hetzner still holds of a deleted box: [] when nothing, None while the server is still going. A primary IP
    of its own left unassigned (auto_delete off, or kept apart) would bill on: it's deleted here."""
    left = cfd.leftovers(b["id"])
    if left is None or not b.get("ip"):
        return left
    for ip in hetzner.api("GET", "/primary_ips?per_page=50").get("primary_ips") or []:
        if ip.get("ip") != b["ip"] or ip.get("assignee_id") == b["id"]:
            continue  # someone else's, or counted by leftovers already
        if ip.get("assignee_id") is None:
            try:
                hetzner.api("DELETE", f"/primary_ips/{ip['id']}")
                continue
            except hetzner.HetznerError as e:
                if e.status == 404:
                    continue
        left.append(f"primary IP {ip['ip']}")
    return left


def settle(b, wait_s=CLEAN_WAIT_S):
    """Asks Hetzner each CLEAN_POLL_S, for at most wait_s, until it holds nothing of the box; what's left then."""
    end = time.time() + wait_s
    # gap-filler: Hetzner says nothing as it finishes deleting a server and its auto_delete IPs
    while True:
        left = holdings(b)
        if left == [] or time.time() >= end:
            return left
        time.sleep(CLEAN_POLL_S)


def delete_now(b, wait_s=CLEAN_WAIT_S):
    """Deletes a box and checks Hetzner holds nothing of it (the server, its primary IPs, volumes, images)."""
    try:
        hetzner.api("DELETE", f"/servers/{b['id']}")
    except hetzner.HetznerError as e:
        if e.status != 404:
            raise
    left = settle(b, wait_s)
    b["deleted_at"] = now_ms()
    b["status"] = "deleted"
    b["verified_clean"] = left == []
    b["left"] = left if left is not None else ["the server (still deleting)"]
    keep(b)
    state["deleted"] += 1
    return b


def recheck():
    """Checks again each box deleted lately with something left, so its record says what Hetzner holds now."""
    for r in list(records().values()):
        if r.get("deleted_at") and r.get("verified_clean") is False and now_ms() - r["deleted_at"] < RECHECK_MS:
            left = holdings(r)
            if left is not None and left != r.get("left"):
                r["verified_clean"], r["left"] = left == [], left
                keep(r)


@app.tool(name="box_delete", schema={
    "type": "object",
    "properties": {"box": {"type": "string", "description": "The box's id or name (default every box of its own)."}},
})
def delete(box=None):
    "Deletes the box now (default every box it rented) and checks Hetzner holds nothing of it: no server, no primary IP, no volume or image. Answers what each cost."
    state["calls"] += 1
    boxes = mine()
    if box:
        boxes = [b for b in boxes if str(box) in (str(b["id"]), b["name"])]
        if not boxes:
            raise sbmcp.Refused(f"no box {box!r} on Hetzner: box_status lists them")
    out = []
    for b in boxes:
        b = delete_now(b)
        spent, hours = hetzner.cost(b["created"], b["deleted_at"], b.get("price_hourly"))
        out.append({"id": b["id"], "name": b["name"], "verified_clean": b["verified_clean"], "left": b["left"],
                    "cost": f"{spent} {b.get('currency')} ({hours} h started)" if spent is not None else None})
    return {"deleted": out}


def reap():
    """Deletes any box of its own past its delete-by (or a day old, when its label went missing)."""
    try:
        boxes = mine()
    except hetzner.HetznerError as e:
        state["last_error"] = f"reaping: {e}"
        return []
    gone = []
    for b in boxes:
        due = b.get("delete_by") or ((b.get("created") or now_ms()) + MAX_HOURS * 3_600_000)
        if now_ms() > due:
            try:
                delete_now(b)
                gone.append(b["name"])
            except hetzner.HetznerError as e:
                state["last_error"] = f"reaping {b['name']}: {e}"
    try:
        recheck()
    except hetzner.HetznerError as e:
        state["last_error"] = f"rechecking deleted boxes: {e}"
    state["last_reap"] = {"at": cfd.pt(now_ms()), "deleted": gone}
    return gone


def health():
    "How box is: its token, its boxes, its last reap and error."
    return dict(state, token=bool(hetzner.token()), boxes=[r["name"] for r in records().values() if not r.get("deleted_at")])


@app.background
def loop():
    # periodic: a TTL sweep, deleting boxes past their delete-by
    while True:
        try:
            resume()
            if hetzner.token():
                reap()
        except Exception as e:  # noqa: BLE001
            state["last_error"] = f"reaping: {type(e).__name__}: {e}"
        time.sleep(REAP_S)
