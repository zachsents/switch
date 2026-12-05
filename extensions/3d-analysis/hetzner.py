"""Hetzner Cloud: the one place fea and cfd reach it (api()), with the user's Hetzner key (a connection).

Every box carries labels temp=true, made_by=fea|cfd, study=<the study's id> and delete_by=<YYYYMMDDTHHMMZ> (UTC),
so anything left behind says whose it is and when it goes.
"""

import datetime
import json
import math
import urllib.error
import urllib.request

from server import key

API = "https://api.hetzner.cloud/v1"


class HetznerError(RuntimeError):
    def __init__(self, status, code, message):
        super().__init__(f"Hetzner {status} {code}: {message}")
        self.status, self.code, self.message = status, code, message


def token():
    """The user's Hetzner Cloud API token (a key connection), or None."""
    return key("hetzner")


def api(method, path, body=None, timeout=30):
    """One call to Hetzner's API: its JSON answer. Raises HetznerError with what Hetzner said."""
    tok = token()
    if not tok:
        raise HetznerError(0, "no_token", "no Hetzner key: connect Hetzner Cloud in Switch's connections")
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(API + path, data=data, method=method,
                                 headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        try:
            err = json.loads(e.read()).get("error") or {}
        except ValueError:
            err = {}
        raise HetznerError(e.code, err.get("code", "http_error"), err.get("message", str(e)))
    except urllib.error.URLError as e:
        raise HetznerError(0, "unreachable", str(e.reason))


def label_time(ms):
    """A time as a label value, in UTC: 20261119T1100Z (Hetzner label values allow only [A-Za-z0-9._-], no '+')."""
    return datetime.datetime.fromtimestamp(ms / 1000, datetime.timezone.utc).strftime("%Y%m%dT%H%MZ")


def parse_label_time(text):
    """A delete_by label back to ms since 1970, or None. Reads 20261119T1100Z and the older 20261119T1100+0000."""
    if not isinstance(text, str):
        return None
    t = text.strip()
    if t.endswith("Z"):
        t = t[:-1] + "+0000"
    try:
        return int(datetime.datetime.strptime(t, "%Y%m%dT%H%M%z").timestamp() * 1000)
    except ValueError:
        return None


def price(server_type, location):
    """(hourly price with VAT, currency) for a type in a location, from Hetzner's pricing, or (None, None)."""
    try:
        p = api("GET", "/pricing")["pricing"]
    except (HetznerError, KeyError):
        return None, None
    for st in p.get("server_types") or []:
        if st.get("name") == server_type:
            for pr in st.get("prices") or []:
                if pr.get("location") == location:
                    return float(pr["price_hourly"]["gross"]), p.get("currency")
    return None, p.get("currency")


def cost(created_ms, ended_ms, hourly):
    """What a box cost: Hetzner bills each started hour."""
    if hourly is None:
        return None, None
    hours = max(1, math.ceil((ended_ms - created_ms) / 3_600_000))
    return round(hours * hourly, 3), hours


def inventory():
    """Everything in the project that costs money while it exists: servers (with their labels), primary and
    floating IPs, volumes, snapshots and backups."""
    out = {}
    for key, path in (("servers", "/servers"), ("primary_ips", "/primary_ips"), ("floating_ips", "/floating_ips"),
                      ("volumes", "/volumes"), ("images", "/images?type=snapshot&type=backup")):
        items = api("GET", path).get(key) or []
        if key == "servers":
            out[key] = [{"id": s["id"], "name": s["name"], "status": s.get("status"), "type": (s.get("server_type") or {}).get("name"),
                         "created": s.get("created"), "labels": s.get("labels") or {},
                         "ip": ((s.get("public_net") or {}).get("ipv4") or {}).get("ip")} for s in items]
        else:
            out[key] = [{"id": i["id"], "name": i.get("name") or i.get("description"), "labels": i.get("labels") or {}}
                        for i in items]
    return out


# ---------------------------------------------------------------------------------------------
# Capacity: the account's core limits (shared and dedicated, each its own) aren't in Hetzner's API; a rent over one is
# refused with resource_limit_exceeded. fea and cfd then wait for capacity instead of failing.

QUEUE_RETRY_S = 60
"""How often a study waiting for capacity asks Hetzner again."""


def over_limit(e):
    """Whether Hetzner refused a rent for the account's core (or server) limit: capacity, not the study."""
    return isinstance(e, HetznerError) and (e.code == "resource_limit_exceeded" or "limit exceeded" in (e.message or "").lower())


def type_info(name):
    """A server type's {name, cores, memory, cpu_type, ...} or None."""
    try:
        types = api("GET", f"/server_types?name={name}").get("server_types") or []
    except HetznerError:
        return None
    return types[0] if types else None


def alternates(server_type, location):
    """Types the same rent could fall back to when its own pool (shared or dedicated) is full: the other pool, the same
    cores and at least the memory, offered in the location, cheapest first. The study's slots and memory hold on them."""
    want = type_info(server_type)
    if not want:
        return []
    try:
        types = api("GET", "/server_types?per_page=50").get("server_types") or []
        prices = api("GET", "/pricing")["pricing"].get("server_types") or []
    except (HetznerError, KeyError):
        return []
    hourly = {}
    for st in prices:
        for pr in st.get("prices") or []:
            if pr.get("location") == location:
                hourly[st.get("name")] = float(pr["price_hourly"]["gross"])
    out = []
    for t in types:
        if (t.get("cpu_type") != want.get("cpu_type") and t.get("cores") == want.get("cores")
                and (t.get("memory") or 0) >= (want.get("memory") or 0) and t.get("architecture") == want.get("architecture")
                and not t.get("deprecated") and t.get("name") in hourly):
            out.append((hourly[t["name"]], t["name"]))
    return [n for _, n in sorted(out)]


def rent(body):
    """POST /servers with the body's type, then, refused for a core limit, each alternate type: (server, type used).
    Raises the first refusal's HetznerError when none fits."""
    try:
        return api("POST", "/servers", body)["server"], body["server_type"]
    except HetznerError as e:
        if not over_limit(e):
            raise
        first = e
    for alt in alternates(body["server_type"], body.get("location")):
        try:
            return api("POST", "/servers", dict(body, server_type=alt))["server"], alt
        except HetznerError:
            continue  # full too, or not offered there now: the next, else the first refusal stands
    raise first


def cores_in_use():
    """The project's cores in use now, by pool: {"shared": n, "dedicated": n, "servers": [name (type, cores)]}."""
    out = {"shared": 0, "dedicated": 0, "servers": []}
    try:
        servers = api("GET", "/servers?per_page=50").get("servers") or []
    except HetznerError:
        return out
    for s in servers:
        t = s.get("server_type") or {}
        out["dedicated" if t.get("cpu_type") == "dedicated" else "shared"] += t.get("cores") or 0
        out["servers"].append(f"{s.get('name')} ({t.get('name')}, {t.get('cores')} cores)")
    return out
