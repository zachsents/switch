"""gate: what starts work on a box so runs don't take each other's memory. box.py puts it in /opt/boxgate on each box,
and every command comes through it: box_run's (gate.py run) and those over ssh (gate.py ssh, by way of ssh.sh).

A heavy run starts only when the memory it needs is there: what the box has available, less what the runs already
going may still take, less a reserve. Otherwise it waits in line and starts by itself. Each run has a cgroup of its own
(a systemd scope under boxgate.slice) with a hard limit, so one that takes more than its share is stopped alone, whole,
and its answer says so. The need is what the caller said, else what the same kind of command in the same folder took
before, else a guess; one not said by the caller may use all the room there is until another run is let in.

  gate.py run --id ID --command FILE [--need GB] [--timeout S] [--state FILE] [--cwd DIR] SCRIPT
  gate.py ssh      ($SSH_ORIGINAL_COMMAND)
  gate.py status   (JSON)
  gate.py stop ID
"""
import argparse
import contextlib
import fcntl
import glob
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time

DIR = "/run/boxgate"
PEAKS = "/var/lib/boxgate/peaks.json"
KILLS = "/var/lib/boxgate/kills.json"
CGROUP = "/sys/fs/cgroup"
GB = 1024 ** 3
RESERVE = 1 * GB  # kept free for the box itself: sshd, the databases, the page cache
GUESS = 3 * GB  # a heavy run nobody has measured: a build, a browser
GUESS_TESTS = 6 * GB  # a test suite or a container, which take a worker per core or all they're let
SETTLED_S = 300  # a need nobody said counts in full this long, then by what the run held lately
LATELY_S = 120
LEAST = 2 * GB  # with no other heavy run going, one not measured starts in this much
LIGHT_MAX = 2 * GB  # a look (cat, free, git) starts at once, up to this much
OVERTAKE_S = 600  # a run that fits may pass one that doesn't, until that one has waited this long
LOOK_S = 2

PROGRAMS = (r"bun|bunx|npm|npx|pnpm|pnpx|yarn|node|deno|tsx|tsc|tsgo|next|vite|vitest|jest|playwright|cargo|rustc|make|"
            r"cmake|ninja|go|gcc|g\+\+|clang|python3?|uv|uvx|pip3?|pytest|docker|docker-compose|supabase|pgbench|pg_restore|"
            r"initdb|java|gradle|mvn|ruby|bash|sh|zsh|source|google-chrome|chromium|blender|ffmpeg|apt|apt-get")
START = re.compile(
    r"(?:^|[;&|(\n`]|\{\s|\$\(|\b(?:then|do|else|if|while|until|time|exec|nohup|setsid|xargs|command|sudo|env)\s)\s*"
    r"(?:(?:\w+=(?!\$\()\S*|nohup|setsid|time|exec|env|sudo|timeout(?:\s+-\S+(?:\s+\d+)?)*\s+[\d.]+[smh]?|nice(?:\s+-n\s*-?\d+|\s+-\d+)?|-\w+)\s+)*"
    r"(?:(?P<path>(?:[\w.$~{}-]*/)+)(?P<own>[\w.-]+)|(?P<prog>" + PROGRAMS + r"))(?=$|[\s;&|)}`])(?P<rest>[^\n;&|)]*)")


# ---------------------------------------------------------------------------------------------
# What a command is


def unquoted(command):
    """The command with its quoted words blanked (a grep's 'chrome|bun' starts nothing), but not what `-c` runs, nor
    here-documents' bodies."""
    command = re.sub(r"<<-?\s*(['\"]?)(\w+)\1([^\n]*)\n.*?\n\s*\2(?=\n|$)", r"\3", command, flags=re.S)
    command = re.sub(r"(\s-\w*c\s+)(['\"])(.*?)\2", r"\1\n\3\n", command, flags=re.S)
    return re.sub(r"'[^']*'|\"[^\"$`]*\"", " Q ", command, flags=re.S)


def verbs(command):
    """What heavy work a command starts, sorted: ['bun install', 'bun run build']. [] for a look."""
    out = set()
    for m in START.finditer(unquoted(command)):
        words = (m["rest"] or "").split()
        name = m["prog"] or m["own"]
        if m["own"] and not re.fullmatch(PROGRAMS, name) and re.match(r"/(usr/)?s?bin/", m["path"]):
            continue  # /usr/bin/grep
        if m["own"] and re.search(r"\.(log|txt|json|tsx?|jsx?|md|sql|css|html|png)$", name):
            continue  # a file, not a program
        if words and re.fullmatch(r"-v|-V|--version|version|--help|-h", words[0]):
            continue
        if name in ("bash", "sh", "zsh") and words and re.fullmatch(r"-\w*c", words[0]):
            continue  # what it runs is read on its own
        if name == "docker" and words and words[0] in ("ps", "logs", "inspect", "images", "stats", "stop", "rm", "kill", "port"):
            continue
        said = [w for w in words if not w.startswith("-") and "=" not in w][:2 if words[:1] == ["run"] or name in ("bunx", "npx") else 1]
        out.add(" ".join([name, *said])[:60])
    return sorted(out)


def guess(what):
    tests = any(re.search(r"\b(test|check|vitest|jest|pytest|docker|supabase)\b", v) and "playwright" not in v for v in what)
    return GUESS_TESTS if tests else GUESS


def kind(command, cwd):
    """The kind of run its memory is remembered by: its folder and what it starts."""
    m = re.search(r"/root/work/[\w.-]+(?:/[\w.-]+)?", command) if cwd in (None, "", "/root") else None
    return f"{m.group(0) if m else cwd or '/root'}: {', '.join(verbs(command))}"


# ---------------------------------------------------------------------------------------------
# The box's memory, and who holds it


def read(path, default=""):
    try:
        with open(path) as f:
            return f.read()
    except OSError:
        return default


def load(path, default=None):
    try:
        return json.loads(read(path))
    except ValueError:
        return default


def save(path, value):
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w") as f:
        json.dump(value, f)
    os.replace(tmp, path)


def gb(n):
    return round(n / GB, 1)


def meminfo(key):
    m = re.search(rf"^{key}:\s+(\d+) kB", read("/proc/meminfo"), re.M)
    return int(m.group(1)) * 1024


def used(cgroup):
    """What a cgroup holds that the kernel can't take back: its page cache doesn't count."""
    stat = dict(line.split() for line in read(f"{cgroup}/memory.stat").splitlines())
    return sum(int(stat.get(k, 0)) for k in ("anon", "shmem", "slab_unreclaimable", "kernel_stack", "pagetables"))


def scope(run):
    return f"{CGROUP}/boxgate.slice/boxgate-{run}.scope"


def populated(run):
    return "populated 1" in read(f"{scope(run)}/cgroup.events")


def born(pid):
    return read(f"/proc/{pid}/stat").rpartition(")")[2].split()[19:20]


def alive(rec):
    return bool(born(rec["pid"])) and born(rec["pid"]) == rec["born"]


def entries(what):
    """The runs or the line, oldest first; what's over is dropped."""
    out = []
    for path in glob.glob(f"{DIR}/{what}/*.json"):
        rec = load(path)
        if not rec:
            continue
        going = alive(rec) or (what == "runs" and populated(rec["id"]))
        if going:
            out.append(rec)
        else:
            for p in (path, path[:-5] + ".docker", path[:-5] + ".lately"):
                with contextlib.suppress(OSError):
                    os.remove(p)
    return sorted(out, key=lambda r: r["at"])


def share(rec):
    """What a run is held to once another is let in: its need, or a little over what it holds once it has grown past it
    (only one whose need wasn't said can)."""
    return min(rec["limit"], max(rec["need"], int(used(scope(rec["id"])) * 1.25)))


def lately(run):
    """The most a run held in the last minutes, by its meter; 0 when nothing has measured it since."""
    path = f"{DIR}/runs/{run}.lately"
    try:
        fresh = time.time() - os.path.getmtime(path) < LATELY_S * 1.5
    except OSError:
        return 0
    return max([int(n) for n in read(path).split()], default=0) if fresh else 0


class Meter:
    """Samples what a run holds: its peak, and in its .lately file the most in this stretch of LATELY_S and the last."""

    def __init__(self, run):
        self.run, self.peak, self.now, self.before, self.turned = run, 0, -1, 0, time.time()

    def look(self):
        held = used(scope(self.run))
        self.peak = max(self.peak, held)
        turned = time.time() - self.turned > LATELY_S
        if turned:
            self.before, self.now, self.turned = self.now, -1, time.time()
        if held > self.now:
            self.now = held
            with contextlib.suppress(OSError), open(f"{DIR}/runs/{self.run}.lately", "w") as f:
                f.write(f"{self.now} {self.before}")


def may_take(rec):
    """What a run may still take beyond what it holds. Its limited containers are counted on their own."""
    if rec["light"]:
        return 0
    contained = sum(int(n) for n in read(f"{DIR}/runs/{rec['id']}.docker").split()) * 1024 ** 2
    held, may = used(scope(rec["id"])), share(rec)
    if time.time() - rec["started"] > SETTLED_S and (not rec["said"] or not alive(rec)):
        # past its start, or only what it left behind (a server): what it held lately and half again, not its highest
        may = min(may, int(1.5 * max(held, lately(rec["id"]))) + GB // 4)
    return max(0, may - contained - held)


def spoken_for(runs):
    """What the runs going, and the containers with a limit, may still take beyond what they hold now."""
    left = sum(may_take(r) for r in runs)
    for d in glob.glob(f"{CGROUP}/system.slice/docker-*.scope"):
        limit = read(f"{d}/memory.max").strip()
        if limit.isdigit():
            left += max(0, int(limit) - used(d))
    return left


def room(runs):
    return meminfo("MemAvailable") - RESERVE - spoken_for(runs)


def fits(rec, runs, free):
    if rec["need"] <= free:
        return True
    return not rec["said"] and not any(not r["light"] for r in runs) and free >= LEAST


def turn(rec, line, runs, free):
    """Whether a waiting run may start now: it fits, and nobody ahead does or has waited too long to be passed."""
    if not fits(rec, runs, free):
        return False
    for other in line:
        if other["id"] == rec["id"]:
            return True
        if fits(other, runs, free) or time.time() - other["since"] > OVERTAKE_S:
            return False
    return True


@contextlib.contextmanager
def locked():
    with open(f"{DIR}/lock", "w") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        yield


def why(rec, line, runs, free):
    heavy = [r for r in runs if not r["light"]]
    ahead = [r["id"] for r in line].index(rec["id"]) if any(r["id"] == rec["id"] for r in line) else 0
    return (f"needs {gb(rec['need'])} GB, {gb(max(0, free))} GB free to give; {len(heavy)} heavy run{'' if len(heavy) == 1 else 's'} going"
            + (f", {ahead} ahead in line" if ahead else ""))


# ---------------------------------------------------------------------------------------------
# A run


def remembered(key):
    seen = (load(PEAKS) or {}).get(key)
    return max(GB, int(max(seen) * 1.25)) if seen else None


def remember(key, peak):
    with locked():
        peaks = load(PEAKS) or {}
        peaks[key] = [*peaks.get(key, []), peak][-5:]
        save(PEAKS, peaks)


def killed(rec, code):
    """What the kernel killed of a run for memory: 'limit' (it passed its own), 'box' (the whole box ran out),
    'container' (one it started), or None. A run is killed whole, so its exit is 137 then."""
    if code != 137 and not rec["docker"]:
        return None
    for wait in (0, 0.5, 1) if code == 137 else (0,):  # the journal is a moment behind the kernel
        time.sleep(wait)
        log = subprocess.run(["journalctl", "-k", "-o", "cat", "--no-pager", f"--since=@{int(rec['started'])}"],
                             capture_output=True, text=True).stdout
        lines = [x for x in log.splitlines() if x.startswith("oom-kill:")]
        mine = f"/boxgate.slice/boxgate-{rec['id']}.scope"
        for x in lines:
            if f"task_memcg={mine}" in x:
                return "limit" if f"oom_memcg={mine}" in x else "box"
        if rec["docker"] and any("oom_memcg=/system.slice/docker-" in x for x in lines):
            return "container"
    return None


def verdict(how, rec, peak):
    with locked():  # box_status shows the last ones, for a run nobody was waiting on
        save(KILLS, [*(load(KILLS) or []), {"id": rec["id"], "what": rec["key"], "at": time.strftime("%H:%M:%SZ", time.gmtime()),
                                            "limit_gb": gb(rec["limit"]), "by": how}][-10:])
    if how == "limit":
        said = "the memory_gb it was given" if rec["said"] else "all it could be given: nobody said what it needs"
        return (f"KILLED FOR MEMORY: the run reached its limit of {gb(rec['limit'])} GB ({said}). Nothing else on the box was "
                f"touched. Run it again with a memory_gb over {gb(rec['limit'])}, or make it use less (fewer test workers).")
    if how == "box":
        return (f"KILLED FOR MEMORY: the box itself ran out, with this run at {gb(peak)} GB, inside its {gb(rec['limit'])} GB: "
                "something outside the gate grew. Run it again as it is.")
    return f"KILLED FOR MEMORY: a container reached its limit ({gb(rec['need'])} GB unless docker run --memory said otherwise)."


class Report:
    """How a run stands, for whoever asked for it: a state file box.py reads, and words on an ssh command's stderr."""

    def __init__(self, path=None, aloud=False):
        self.path, self.aloud, self.facts = path, aloud, {}

    def note(self, **facts):
        self.facts.update(facts)
        if self.path:
            save(self.path, self.facts)

    def say(self, words):
        if self.aloud:
            print(f"[box] {words}", file=sys.stderr, flush=True)


def admit(ident, command, cwd, report, need=None):
    """Waits in line until the memory is there: the run's record, or None when it won't start (report says why)."""
    key = kind(command, cwd)
    what = verbs(command)
    light = need == 0 or (need is None and not what)
    want = need * GB if need else remembered(key) or guess(what)
    pid = os.getpid()
    rec = {"id": ident, "pid": pid, "born": born(pid), "at": time.time_ns(), "since": time.time(), "key": key,
           "need": 0 if light else int(want), "said": bool(need), "light": light, "docker": any(v.startswith("docker") for v in what)}
    report.note(state="queued", needs_gb=gb(rec["need"]), guessed=not need and not light)
    most = meminfo("MemTotal") - RESERVE
    if rec["said"] and rec["need"] > most:
        report.note(state="refused", refused=f"memory_gb: {need:g} is more than this box can ever give a run ({gb(most)} GB)")
        report.say(report.facts["refused"])
        return None
    parent, queued, told = os.getppid(), f"{DIR}/queue/{ident}.json", False
    with locked():
        save(queued, rec)
    try:
        # gap-filler: memory freed by what isn't gated says nothing, so the line looks again every LOOK_S
        while True:
            with locked():
                runs, line = entries("runs"), entries("queue")
                free = room(runs)
                if light or turn(rec, line, runs, free):
                    rec["limit"] = LIGHT_MAX if light else rec["need"] if rec["said"] else free
                    rec["started"] = time.time()
                    if not light:
                        hold(runs)
                    save(f"{DIR}/runs/{ident}.json", rec)
                    break
                report.note(waiting=why(rec, line, runs, free))
            if not told:
                report.say(f"queued for memory: {report.facts['waiting']}. It starts by itself.")
                told = True
            if os.getppid() != parent:
                return None  # who asked for it is gone
            time.sleep(LOOK_S)
    finally:
        with contextlib.suppress(OSError):
            os.remove(queued)
    waited = round(rec["started"] - rec["since"])
    if told:
        report.say(f"started after {waited} s in line")
    report.note(state="running", waiting=None, queued_s=waited, limit_gb=gb(rec["limit"]))
    return rec


def hold(runs):
    """Holds the runs that had all the room to their share of it, now that another is let in."""
    for r in runs:
        if r["said"] or r["light"]:
            continue
        r["limit"] = share(r)
        with contextlib.suppress(OSError), open(f"{scope(r['id'])}/memory.max", "w") as f:
            f.write(str(r["limit"]))
        save(f"{DIR}/runs/{r['id']}.json", r)


def carry(rec, argv, cwd, report):
    """Runs argv in a cgroup of its own with the run's limit: its exit code, 137 when it was killed for memory."""
    ident = rec["id"]
    # with a session bus, Chrome moves itself to a scope of its own, out of the run's limit
    env = {k: v for k, v in os.environ.items() if k not in ("DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "BOXGATE", "SSH_ORIGINAL_COMMAND")}
    if not rec["light"]:
        env.update(BOXGATE_ID=ident, BOXGATE_MB=str(min(rec["need"], rec["limit"]) // 1024 ** 2))
    p = subprocess.Popen(["systemd-run", "--scope", "--quiet", "--collect", "--slice=boxgate.slice", f"--unit=boxgate-{ident}",
                          "-p", f"MemoryMax={rec['limit']}", "-p", "MemorySwapMax=0", "-p", "OOMPolicy=kill", "--",
                          "choom", "-n", "300", "--", *argv], cwd=cwd, env=env)
    for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(s, lambda n, _: p.send_signal(n))
    meter, over = Meter(ident), threading.Event()

    def measure():
        # periodic: the kernel's own peak counts page cache, so what the run really holds is sampled
        while not over.wait(0.5):
            meter.look()

    threading.Thread(target=measure, daemon=True).start()
    code = p.wait()
    over.set()
    code = 128 - code if code < 0 else code
    rec = load(f"{DIR}/runs/{ident}.json") or rec  # another run let in may have moved its limit
    how = killed(rec, code)
    if how:
        code = 137
        words = verdict(how, rec, meter.peak)
        report.note(killed_for_memory=words)
        report.say(words)
    # one that failed may have stopped early: it counts only when it took more than was known
    if not rec["light"] and (how == "limit" or not code or meter.peak > max(GB, (remembered(rec["key"]) or 0) / 1.25)):
        remember(rec["key"], rec["limit"] if how == "limit" else meter.peak)
    going = not how and populated(ident)
    report.note(state="ended", limit_gb=gb(rec["limit"]), peak_gb=round(meter.peak / GB, 2), left_running=going)
    if going:  # it left work in the background: that's watched to its end by a process of its own
        with open(report.path and os.path.join(os.path.dirname(report.path), "left.lock") or os.devnull, "w") as lock:
            if report.path:
                fcntl.flock(lock, fcntl.LOCK_EX)
            subprocess.Popen([sys.executable, "-I", os.path.abspath(__file__), "left", json.dumps(rec), json.dumps(report.facts), report.path or ""],
                             stdin=subprocess.DEVNULL, stdout=lock, stderr=subprocess.DEVNULL, start_new_session=True)
    return code


def left(rec, facts, path):
    """Watches what a finished run left in the background until it's over, and says if it was killed for memory. Its
    stdout is the job's left.lock, held until then."""
    meter = Meter(rec["id"])
    # periodic: samples what it holds, as carry does
    while populated(rec["id"]):
        meter.look()
        time.sleep(1)
    peak = max(meter.peak, int(facts["peak_gb"] * GB))
    how = killed(rec, 137)
    if not rec["light"] and peak > (remembered(rec["key"]) or 0) / 1.25:
        remember(rec["key"], rec["limit"] if how == "limit" else peak)
    report = Report(path or None)
    report.facts = facts
    if how:
        words = "What it left running in the background was " + verdict(how, rec, peak)
        report.note(killed_for_memory=words)
        if path:
            with open(os.path.join(os.path.dirname(path), "out"), "a") as f:
                f.write(f"\n[box] {words}\n")
    report.note(left_running=False, peak_gb=round(peak / GB, 2))


def over_ssh():
    command = os.environ["SSH_ORIGINAL_COMMAND"]
    argv = ["/bin/bash", "-c", command]
    report = Report(aloud=True)
    try:
        rec = admit("ssh-" + time.strftime("%H%M%S-") + os.urandom(2).hex(), command, None, report)
    except Exception as e:  # noqa: BLE001 - trouble of the gate's own, before the run began, keeps nobody off the box
        report.say(f"the gate failed ({type(e).__name__}: {e}): running it without")
        os.execv(argv[0], argv)
    return carry(rec, argv, None, report) if rec else 75


def status():
    with locked():
        runs, line = entries("runs"), entries("queue")
        free = room(runs)
    now = time.time()
    return {"total_gb": gb(meminfo("MemTotal")), "available_gb": gb(meminfo("MemAvailable")), "free_to_give_gb": gb(max(0, free)),
            "running": [{"id": r["id"], "what": r["key"], "for_s": round(now - r["started"]), "uses_gb": gb(used(scope(r["id"]))),
                         "needs_gb": gb(r["need"]), "limit_gb": gb(r["limit"])} for r in runs if not r["light"]],
            "queued": [{"id": r["id"], "what": r["key"], "for_s": round(now - r["since"]), "needs_gb": gb(r["need"])} for r in line],
            "killed_for_memory": load(KILLS) or []}


def stop(ident):
    with locked():
        rec = next((r for r in entries("runs") + entries("queue") if r["id"] == ident), None)
    if not rec:
        return {"stopped": False, "why": "it isn't running or queued"}
    if os.path.isdir(scope(ident)):
        subprocess.run(["systemctl", "stop", f"boxgate-{ident}.scope"], capture_output=True)
    else:
        os.kill(rec["pid"], signal.SIGTERM)
    return {"stopped": True}


def main():
    for d in (f"{DIR}/runs", f"{DIR}/queue", os.path.dirname(PEAKS)):
        os.makedirs(d, exist_ok=True)
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="do", required=True)
    r = sub.add_parser("run")
    r.add_argument("--id", required=True)
    r.add_argument("--need", type=float)
    r.add_argument("--timeout", type=int, default=600)
    r.add_argument("--state")
    r.add_argument("--cwd", default="/root")
    r.add_argument("--command", required=True, help="a file with the command as the caller gave it")
    r.add_argument("script")
    sub.add_parser("ssh")
    sub.add_parser("status")
    sub.add_parser("stop").add_argument("id")
    after = sub.add_parser("left")
    for word in ("rec", "facts", "path"):
        after.add_argument(word)
    a = ap.parse_args()
    if a.do == "run":
        report = Report(a.state)
        rec = admit(a.id, read(a.command), a.cwd, report, a.need)
        argv = ["timeout", "-k", "10", str(a.timeout), "bash", "-l", a.script]
        sys.exit(carry(rec, argv, None, report) if rec else 75)
    if a.do == "left":
        return left(json.loads(a.rec), json.loads(a.facts), a.path)
    if a.do == "ssh":
        sys.exit(over_ssh())
    print(json.dumps(status() if a.do == "status" else stop(a.id)))


if __name__ == "__main__":
    main()
