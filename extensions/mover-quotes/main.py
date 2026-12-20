"""mover-quotes: live GoShare and Lugg prices for a pickup and drop-off, side by side, in one call.

quote takes the pickup and drop-off (addresses or place names, with stairs or an elevator at either), the date and
time (GoShare prices by both; Lugg is the same any day), what's being moved (GoShare's catalog names like "Boxes" or
"Sofa Bed", or anything else with its weight) and whether a GoShare helper rides along, and answers every vehicle's
price from both, cheapest first. Nothing is booked, no account is used and no contact details go anywhere: both
sites price guests.

- Lugg (lugg.py): its own GraphQL API, as its estimate page asks it, with the guest token its web app ships. Its
  price is at a set labor time (labor_minutes), else Lugg's own low estimate, with the range most customers pay.
- GoShare (goshare.py, goshare_page.js): its booking page's own pricing, run in a background tab of the user's
  browser (switch-ext-browser's tools), so the price is the one its checkout shows for that date and time, driver
  only and with a helper, for every vehicle it offers for the load (pickup truck to box truck).

Once a day it prices a known route on both, so a change on either site shows as `failing` in its heartbeat.
"""
import datetime
import json
import os
import re
import threading
import time
import traceback

import goshare
import lugg
import sbmcp
from browser import Browser, BrowserError

NAME = "mover-quotes"
HEARTBEAT_S = 1800
CHECK_S = 24 * 3600
CHECK_DELAY_S = 300
# A route of public places for the daily check, unless config.json in its home names another ({"check": {...}}).
CHECK = {"pickup": "200 N Spring St, Los Angeles, CA 90012", "dropoff": "200 Santa Monica Pier, Santa Monica, CA 90401",
         "items": [{"name": "Boxes", "quantity": 4}], "time": "16:00"}

app = sbmcp.Server(NAME, version="1", instructions=(
    "Live GoShare and Lugg mover prices for a pickup and drop-off, side by side, in one call (quote): every vehicle's "
    "price from both, cheapest first, from a pickup truck to a box truck: Lugg's estimate at the labor minutes given "
    "(else its own low estimate) with the range most customers pay (the same any day), and GoShare's upfront price for that date and time, driver "
    "only and with a helper. Nothing is booked and no account or contact details are used. status: how it is."),
    reaches={"calls": ["browser_act"]})

app.event("heartbeat", "How it is itself", stream=f"vitals/{NAME}", kind="observation", retention="signal")
app.event("error", "A service's prices failing the daily check: the site changed or is down", stream=f"vitals/{NAME}",
          kind="observation")

LUGG = lugg.Lugg()
goshare_lock = threading.Lock()
health = {"started_at": int(time.time() * 1000), "calls": 0, "failed": 0, "service_failures": {}, "last_error": None,
          "last_quote": None, "check": {}}

PLACE = {
    "anyOf": [
        {"type": "string", "description": "A street address, or a place's name and city."},
        {"type": "object", "properties": {
            "address": {"type": "string", "description": "A street address, or a place's name and city."},
            "stairs": {"type": "integer", "minimum": 0, "description": "Flights of stairs to carry things up or down there."},
            "elevator": {"type": "boolean", "description": "An elevator there."}},
         "required": ["address"]},
    ]
}
QUOTE_SCHEMA = {
    "type": "object",
    "properties": {
        "pickup": {**PLACE, "description": "Where things are picked up."},
        "dropoff": {**PLACE, "description": "Where they go."},
        "date": {"type": "string", "description": "The day, YYYY-MM-DD (GoShare prices by it; Lugg doesn't)."},
        "time": {"type": "string", "description": "The start time there, like 09:00 or 4:30 PM."},
        "items": {"type": "array", "minItems": 1, "description": (
            "What's moved: GoShare catalog names (Boxes, Sofa, Queen Mattress, Refrigerator, ...) priced as GoShare "
            "knows them, or anything else with weight_lb (and its dimensions if known)."),
            "items": {"type": "object", "properties": {
                "name": {"type": "string"}, "quantity": {"type": "integer", "minimum": 1},
                "weight_lb": {"type": "number", "description": "Each one's weight in pounds."},
                "length_in": {"type": "number"}, "width_in": {"type": "number"}, "height_in": {"type": "number"}},
                "required": ["name"]}},
        "helper": {"type": "string", "enum": ["both", "yes", "no"],
                   "description": "GoShare with a helper, without one, or both (default)."},
        "labor_minutes": {"type": "number", "minimum": 1,
                          "description": "Lugg's price at this much loading and unloading time; without it, Lugg's own low estimate for each vehicle."},
        "services": {"type": "array", "items": {"type": "string", "enum": ["lugg", "goshare"]},
                     "description": "Which to ask (default both)."},
    },
    "required": ["pickup", "dropoff", "date", "time", "items"],
}


def place(value, which):
    if isinstance(value, str):
        value = {"address": value}
    if not isinstance(value, dict) or not str(value.get("address") or "").strip():
        raise ValueError(f"{which} needs an address")
    return {"address": str(value["address"]).strip(), "stairs": max(0, int(value.get("stairs") or 0)),
            "elevator": bool(value.get("elevator"))}


def clock(value):
    """A time of day as HH:MM, from 09:00, 9:30, 9 AM or 4:30 pm."""
    m = re.fullmatch(r"\s*(\d{1,2})(?::(\d{2}))?\s*([AaPp]\.?[Mm]\.?)?\s*", str(value))
    if not m:
        raise ValueError(f"time {value!r}: say it like 09:00 or 4:30 PM")
    h, mins, half = int(m[1]), int(m[2] or 0), (m[3] or "").lower()[:1]
    if half:
        if not 1 <= h <= 12:
            raise ValueError(f"time {value!r}: the hour is 1 to 12 with AM or PM")
        h = h % 12 + (12 if half == "p" else 0)
    if h > 23 or mins > 59:
        raise ValueError(f"time {value!r} isn't a time of day")
    return f"{h:02d}:{mins:02d}"


def day(value):
    try:
        return datetime.date.fromisoformat(str(value).strip()).isoformat()
    except ValueError:
        raise ValueError(f"date {value!r}: say it as YYYY-MM-DD") from None


def items_of(values):
    out = []
    for v in values or []:
        if isinstance(v, str):
            v = {"name": v}
        if not str(v.get("name") or "").strip():
            raise ValueError("each item needs a name")
        item = {"name": str(v["name"]).strip(), "quantity": max(1, int(v.get("quantity") or 1))}
        for key in ("weight_lb", "length_in", "width_in", "height_in"):
            if v.get(key) is not None:
                item[key] = float(v[key])
        out.append(item)
    if not out:
        raise ValueError("items: say what's moved (GoShare prices by the load)")
    return out


def goshare_browser():
    return Browser(app, session=f"{NAME}-goshare")


def ask_goshare(request):
    with goshare_lock:
        b = goshare_browser()
        try:
            return goshare.price(b, request)
        finally:
            try:
                b.tool("act", wait=30, op="release")
            except BrowserError:
                pass


def money(v):
    return f"${v:,.2f}"


def summary(rows, req, details):
    if not rows:
        return "No prices: " + "; ".join(f"{k}: {v}" for k, v in details.get("errors", {}).items())
    cheapest = []
    seen = set()
    for r in rows:
        key = (r["service"], r["helper"])
        if key in seen:
            continue
        seen.add(key)
        crew = ("2 movers" if r["crew"] > 1 else "1 mover") if r["service"] == "Lugg" else (
            "driver + helper" if r["helper"] else "driver only")
        extra = f" (most pay {money(r['low'])}–{money(r['high'])})" if r["service"] == "Lugg" else ""
        cheapest.append(f"{r['service']} {r['vehicle']}, {crew}: {money(r['price'])}{extra}")
    text = "Cheapest of each: " + "; ".join(cheapest) + "."
    g, lg = details.get("goshare"), details.get("lugg")
    if g:
        text += f" GoShare is upfront for {g['when'][:16]} ({g['miles']} mi)"
        text += f", surge ×{g['surge']:g}." if g.get("surge") and g["surge"] != 1 else "."
    if lg:
        at = f"at {req['labor_minutes']:g} min of labor" if req.get("labor_minutes") else "at its own low estimate"
        text += f" Lugg is the same any day, priced {at} ({lg['miles']} mi)."
    for k, v in details.get("errors", {}).items():
        text += f" {k} failed: {v}"
    return text


def run_quote(req, services):
    results, errors = {}, {}

    def do_lugg():
        try:
            answer = LUGG.quotes(req["pickup"], req["dropoff"])
            results["lugg"] = (answer, lugg.rows(answer, req["labor_minutes"], req["date"]))
        except Exception as e:  # noqa: BLE001 - one service failing still answers the other's prices
            errors["Lugg"] = str(e) or type(e).__name__
            app.log(f"lugg: {traceback.format_exc()}")

    def do_goshare():
        try:
            answer = ask_goshare({"pickup": req["pickup"], "dropoff": req["dropoff"], "date": req["date"],
                                  "time": req["time"], "items": req["items"], "helper": req["helper"]})
            results["goshare"] = (answer, *goshare.rows(answer))
        except Exception as e:  # noqa: BLE001 - one service failing still answers the other's prices
            errors["GoShare"] = str(e) or type(e).__name__
            app.log(f"goshare: {traceback.format_exc()}")

    threads = [threading.Thread(target=f, daemon=True) for s, f in (("lugg", do_lugg), ("goshare", do_goshare)) if s in services]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    rows, details = [], {}
    if "lugg" in results:
        answer, lrows = results["lugg"]
        rows += lrows
        details["lugg"] = {"pickup": answer["pickup"]["name"], "dropoff": answer["dropoff"]["name"], "any_day": True,
                           "miles": lrows[0]["miles"] if lrows else None}
    if "goshare" in results:
        answer, grows, unpriced = results["goshare"]
        rows += grows
        details["goshare"] = {"pickup": answer["pickup"], "dropoff": answer["dropoff"], "when": answer["when"],
                              "time_zone": answer["time_zone"], "miles": round(answer["route"]["miles"] or 0, 1),
                              "drive_minutes": round(answer["route"]["minutes"] or 0), "surge": answer.get("multiplier"),
                              "items": answer.get("items"), "not_priced": unpriced}
    if errors:
        details["errors"] = errors
    rows.sort(key=lambda r: r["price"])
    return rows, details


@app.tool(schema=QUOTE_SCHEMA, read_only=True, open_world=True)
def quote(pickup, dropoff, date, time, items, helper="both", labor_minutes=None, services=None, ctx=None):
    """Live GoShare and Lugg prices for moving things from pickup to dropoff, cheapest first: every Lugg vehicle's
    estimate (at labor_minutes, else Lugg's own low estimate, with the range most customers pay; the same any day)
    and GoShare's upfront price for each vehicle it offers for the load at that date and time, driver only and with
    a helper. Nothing is booked. One service failing still answers the other's prices, with errors saying why."""
    health["calls"] += 1
    try:
        req = {"pickup": place(pickup, "pickup"), "dropoff": place(dropoff, "dropoff"), "date": day(date),
               "time": clock(time), "items": items_of(items), "helper": helper if helper in ("both", "yes", "no") else "both",
               "labor_minutes": float(labor_minutes) if labor_minutes else None}
        wanted = [s.lower() for s in (services or ["lugg", "goshare"])]
    except (ValueError, TypeError) as e:
        health["failed"] += 1
        raise ValueError(str(e)) from None
    if ctx:
        ctx.progress("asking " + " and ".join(s.capitalize() if s == "lugg" else "GoShare" for s in wanted))
    rows, details = run_quote(req, wanted)
    for service in details.get("errors", {}):
        health["service_failures"][service] = health["service_failures"].get(service, 0) + 1
    if not rows:
        health["failed"] += 1
        health["last_error"] = details.get("errors")
        raise RuntimeError(summary(rows, req, details))
    text = summary(rows, req, details)
    health["last_quote"] = {"at": int(time_ms()), "summary": text[:300]}
    return {"summary": text, "when": f"{req['date']} {req['time']}", "prices": rows, **details}


def time_ms():
    return time.time() * 1000


@app.tool(read_only=True)
def status():
    """How it is itself: its calls and failures, its last error and last answer, and its daily check of both sites."""
    return health


def check_route():
    try:
        with open(os.path.join(sbmcp.home(), "config.json")) as f:
            return {**CHECK, **(json.load(f).get("check") or {})}
    except (OSError, ValueError):
        return dict(CHECK)


def self_check():
    """Prices the check route on both, next Thursday: a failure says which site changed."""
    c = check_route()
    today = datetime.date.today()
    thursday = today + datetime.timedelta(days=(3 - today.weekday()) % 7 or 7)
    req = {"pickup": place(c["pickup"], "pickup"), "dropoff": place(c["dropoff"], "dropoff"), "date": thursday.isoformat(),
           "time": clock(c["time"]), "items": items_of(c["items"]), "helper": "no", "labor_minutes": None}
    rows, details = run_quote(req, ["lugg", "goshare"])
    found = {r["service"] for r in rows}
    failing = {}
    for service in ("Lugg", "GoShare"):
        if service not in found:
            failing[service] = (details.get("errors") or {}).get(service) or "no prices"
    health["check"] = {"at": int(time_ms()), "failing": failing or None,
                       "cheapest": {s: min((r["price"] for r in rows if r["service"] == s), default=None) for s in ("Lugg", "GoShare")}}
    for service, why in failing.items():
        app.emit("error", {"entity": f"sense:{NAME}", "summary": f"{service}: {why}",
                           "facts": {"message": f"{service} check failed: {why}", "surface": f"extension:{NAME}"}})


def heartbeat():
    failing = (health.get("check") or {}).get("failing")
    text = "; ".join(f"{k}: {v}" for k, v in failing.items()) if failing else None
    facts = json.loads(json.dumps({k: v for k, v in health.items() if k != "last_quote"}, default=str))
    facts["failing"] = text
    app.emit("heartbeat", {"entity": f"sense:{NAME}", "summary": f"Failing: {text}" if text else "Ready", "facts": facts})


@app.background
def beat():
    # periodic: the heartbeat is on a clock by design (the manifest's heartbeat promise), the check once a day.
    app._ready.wait()
    next_beat, next_check = 0.0, time.time() + CHECK_DELAY_S
    while True:
        if time.time() >= next_check:
            try:
                self_check()
            except Exception as e:  # noqa: BLE001 - the check failing is what it reports
                health["check"] = {"at": int(time_ms()), "failing": {"check": f"{type(e).__name__}: {e}"}}
            next_check, next_beat = time.time() + CHECK_S, 0.0
        if time.time() >= next_beat:
            heartbeat()
            next_beat = time.time() + HEARTBEAT_S
        time.sleep(30)


if __name__ == "__main__":
    app.run()
