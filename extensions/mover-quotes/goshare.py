"""GoShare's prices, from its booking page's own pricing in a background tab of the user's browser.

GoShare prices by date and time (its upfront price follows traffic, demand and the hour), and its estimate needs
the route Google draws in its page, so goshare_page.js runs inside https://goshare.co/trucks/order and drives the
page's own store: Google's place for each stop, its time zone, date and time, the items, the route, the surge
multiplier, the vehicles it offers for that load, then one estimate per vehicle, driver only and with a helper.
What it reads is what the checkout would show. Nothing is clicked, typed, signed in or booked.
"""
import json
import os

from browser import BrowserError
from sbmcp import Refused

ORDER = "https://goshare.co/trucks/order"
HERE = os.path.dirname(os.path.abspath(__file__))
PAGE_JS = open(os.path.join(HERE, "goshare_page.js")).read()


class GoShareError(Exception):
    pass


def page_code(request):
    return PAGE_JS.replace("__ARGS__", json.dumps(request))


def price(browser, request):
    """GoShare's page's answer for one request (see goshare_page.js), from a fresh load of its order page.
    Refused when it's the request GoShare won't price, GoShareError when the page or its answer is at fault."""
    try:
        browser.tool("act", wait=60, op="navigate", url=ORDER)
        browser.tool("act", wait=30, op="wait", seconds=3)
        out = browser.js(page_code(request), timeout=120)
    except BrowserError as e:
        raise GoShareError(f"GoShare's page in the browser: {e}") from None
    if isinstance(out, str):
        try:
            out = json.loads(out)
        except ValueError:
            raise GoShareError(f"GoShare's page answered something else: {out[:200]}") from None
    if not isinstance(out, dict):
        raise GoShareError("GoShare's page answered nothing")
    if out.get("refused"):
        raise Refused(out["error"])
    if out.get("error"):
        raise GoShareError(out["error"])
    return out


def rows(answer):
    """GoShare's answer as one row per vehicle and crew, in dollars."""
    names = {t["id"]: t for t in answer.get("vehicle_types") or []}
    out, unpriced = [], []
    for q in answer.get("quotes") or []:
        t = names.get(q["vehicle_id"], {})
        label = t.get("name") or f"vehicle {q['vehicle_id']}"
        e = q.get("estimate") or {}
        upfront = e.get("upfront_price")
        discounted = (e.get("discounted_upfront_prices") or {}).get("upfront_price")
        if not q.get("ok") or not (upfront or discounted):
            unpriced.append(f"{label} {'with helper' if q['helper'] else 'driver only'}: {q.get('error') or 'no upfront price'}")
            continue
        dur = e.get("upfront_estimated_duration") or {}
        row = {
            "service": "GoShare", "vehicle": label, "vehicle_id": q["vehicle_id"], "helper": bool(q["helper"]),
            "crew": 2 if q["helper"] else 1, "price": round(float(discounted or upfront), 2),
            "basis": f"upfront, for {dur.get('min')}–{dur.get('max')} min of work" if dur else "upfront",
            "description": t.get("description"),
        }
        if discounted and upfront and float(discounted) < float(upfront):
            row["before_discount"] = round(float(upfront), 2)
        out.append(row)
    return out, unpriced
