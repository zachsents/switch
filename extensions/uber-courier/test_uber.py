"""The confirm path against a page that acts as Uber's does (no browser, nothing booked): python3 -m unittest test_uber."""
import atexit
import json
import os
import shutil
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ["SB_HOME"] = tempfile.mkdtemp(prefix="uber-courier-test-")
atexit.register(shutil.rmtree, os.environ["SB_HOME"], True)
with open(os.path.join(os.environ["SB_HOME"], "config.json"), "w") as f:
    json.dump({"uber": {"pickup": {"address": "1 Main St, Springfield, CO 80000", "phone": "555-555-0100"}}}, f)

import uber  # noqa: E402

FARE_DIALOG = ("Confirm updated fare $38.35\n\nYour previous fare has expired due to the elapsed time.\n\nCancel\nConfirm and request")
KEY = "kf-test"


class Page:
    """Uber's Confirm delivery step: a staged form, Confirm delivery, and the dialog for an expired fare."""

    def __init__(self, fare=38.18, tip=7.5, dialog=None, expired_to=None, quote=None):
        self.fare, self.tip, self.dialog, self.expired_to, self.quote = fare, tip, dialog, expired_to, quote
        self.trip, self.clicks = None, []

    def js(self, code):
        if "new RegExp(" in code:  # dialog_button
            pattern = json.loads(code.split("new RegExp(")[1].split("); ")[0])
            label = next((b for b in ("Cancel", "Confirm and request", "Ok") if self.dialog and b in self.dialog
                          and __import__("re").search(pattern, b)), None)
            if not label:
                return False
            self.clicks.append(label)
            if label == "Confirm and request":
                self.trip = "trip-uuid"
            self.dialog = None
            return True
        if "request_trip_button" in code:  # review
            return {"lines": ["Review", "Courier", "7:29 PM dropoff"], "button": f"Confirm delivery ${self.fare:.2f} (+ ${self.tip:.2f})",
                    "disabled": False, "path": uber.CONFIRMATION, "card": "Visa", "drop": json.dumps({"id": "place"}), "dialog": self.dialog}
        if "phones:" in code:  # readback
            return {"apt": [""], "phones": ["5555550100", "3025550199"], "recipient": ["Danielle"], "note": [""], "pressed": ["Leave at door"]}
        if "trip_uuid" in code:  # a look after a press
            return {"path": uber.CONFIRMATION, "trip": self.trip, "text": "Review"}
        if "role=dialog" in code:  # DIALOG, or waiting for it to go
            return (not self.dialog) if code.startswith("return !") else self.dialog
        raise AssertionError(f"unexpected js: {code[:80]}")

    def click(self, match):
        if self.dialog:  # the dialog covers the form, as Uber's does
            raise uber.CourierError("The browser: click: No element's line matches " + match)
        self.clicks.append("Confirm delivery")
        if self.expired_to is not None:
            self.dialog = FARE_DIALOG.replace("38.35", f"{self.expired_to:.2f}")
        else:
            self.trip = "trip-uuid"


def fake_tab(page):
    class FakeTab(uber.Tab):
        def __init__(self, session):
            self.session = session

        def js(self, code, timeout=30):
            return page.js(code)

        def op(self, timeout=45, **args):
            assert args.get("op") == "click", args
            return page.click(args["match"])
    return FakeTab


def stage(**extra):
    st = uber.load_state()
    st["deliveries"][KEY] = dict({"delivery": KEY, "status": "staged", "customer": "Danielle", "dropoff": "6300 Chesebro Rd",
                                  "place_id": "place", "phone": "3025550199", "recipient_phone": True, "product": "Courier",
                                  "product_id": "1", "fare": 38.18, "tip": 7.5, "total": 45.68, "ceiling": 50.25,
                                  "session": "uber-courier-uber-" + KEY, "staged_at": uber.now_ms(), "drop_lat": 34.1, "drop_lng": -118.7},
                                 **extra)
    uber.save_state(st)


class FareDialog(unittest.TestCase):
    def setUp(self):
        self.patches = [mock.patch("time.sleep"), mock.patch.object(uber, "live_trip_to", lambda key: None),
                        mock.patch.object(uber, "survey", mock.Mock(side_effect=uber.CourierError("offline")))]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()

    def run_confirm(self, page, max_total=None):
        with mock.patch.object(uber, "Tab", fake_tab(page)):
            return uber._confirm(KEY, max_total, False)

    def test_reads_the_new_fare(self):
        self.assertEqual(uber.updated_fare(FARE_DIALOG), 38.35)
        self.assertEqual(uber.updated_fare(FARE_DIALOG.replace("\n", " | ")), 38.35)
        self.assertIsNone(uber.updated_fare("Vehicle no longer available\nOk"))
        self.assertIsNone(uber.updated_fare(None))

    def test_books_a_new_fare_within_the_cap(self):
        stage()
        page = Page(expired_to=38.35)
        out = self.run_confirm(page, 50.25)
        self.assertEqual(page.clicks, ["Confirm delivery", "Confirm and request"])
        self.assertTrue(out["booked"])
        self.assertEqual((out["fare"], out["total"]), (38.35, 45.85))
        c = uber.load_state()["deliveries"][KEY]
        self.assertEqual((c["status"], c["trip"], c["total"]), ("booked", "trip-uuid", 45.85))

    def test_stops_on_a_new_fare_over_the_cap(self):
        stage()
        page = Page(expired_to=45.00)
        with self.assertRaises(uber.CourierError) as e:
            self.run_confirm(page, 50.25)
        self.assertEqual(page.clicks, ["Confirm delivery", "Cancel"])
        self.assertIn("$45.00 + $7.50 tip = $52.50", str(e.exception))
        self.assertIn('"max_total": 57.75', str(e.exception))  # the new card's approval
        c = uber.load_state()["deliveries"][KEY]
        self.assertEqual((c["status"], c["total"], c["pressed_at"]), ("staged", 52.5, None))
        self.assertIsNone(page.trip)

    def test_takes_a_leftover_dialog_away_before_pressing(self):
        stage()
        page = Page(fare=38.35, dialog=FARE_DIALOG)  # as Dec 3's third send found it
        out = self.run_confirm(page, 50.25)
        self.assertEqual(page.clicks, ["Cancel", "Confirm delivery"])
        self.assertTrue(out["booked"])

    def test_quotes_again_when_the_staged_fare_is_old(self):
        stage(staged_at=uber.now_ms() - 10 * 60000)
        page = Page()
        with mock.patch.object(uber, "pickup_place", lambda tab: {"latitude": 34.0, "longitude": -118.3}), \
             mock.patch.object(uber, "gql", lambda tab, calls: [{"tiers": [{"products": [
                 {"id": "1", "displayName": "Courier", "isAvailable": True, "fares": [{"fareAmountE5": 4500000}]}]}]}]):
            with self.assertRaises(uber.CourierError) as e:
                self.run_confirm(page, 50.25)
        self.assertEqual(page.clicks, [])  # never pressed
        self.assertIn("quoted again", str(e.exception))

    def test_waits_for_the_priced_step(self):
        stage()
        page = Page()
        looks = iter([None] * 3)  # the button not priced yet: the page's own condition answers null
        real = page.js
        page.js = lambda code: next(looks, None) or real(code) if "request_trip_button" in code else real(code)
        out = self.run_confirm(page, 50.25)
        self.assertTrue(out["booked"])

    def test_page_code_parses(self):
        """Every bit of page code the confirm path sends is JavaScript that parses (node, when it's there)."""
        import shutil
        import subprocess
        node = shutil.which("node") or shutil.which("bun")
        if not node:
            self.skipTest("no node")
        sent = []
        tab = fake_tab(Page())("s")
        tab.js = lambda code, timeout=30: sent.append(code) or None
        tab.until = lambda code, *a, **k: sent.append(code) or {"lines": [], "button": None, "path": "", "drop": None}
        uber.review(tab)
        uber.dialog_button(tab, uber.ACCEPT_FARE)
        sent += [uber.SHOWS, uber.DIALOG, f"return !(() => {{ {uber.DIALOG} }})()"]
        for code in sent:
            wrapped = f"JSON.stringify((() => {{ {code} }})())"
            r = subprocess.run([node, "-e", f"new Function({json.dumps(wrapped)})"], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, f"{code[:120]}: {r.stderr[-300:]}")


class CarriedOrders(unittest.TestCase):
    def test_codes_from_a_list_or_words(self):
        self.assertEqual(uber.order_codes(["KF-3MAW", "kf-b5ra", "KF-3MAW"]), ["KF-3MAW", "KF-B5RA"])
        self.assertEqual(uber.order_codes("KF-3MAW, kf-b5ra"), ["KF-3MAW", "KF-B5RA"])
        self.assertIsNone(uber.order_codes(None))
        self.assertIsNone(uber.order_codes([]))

    def test_refuses_what_is_not_a_code(self):
        with self.assertRaises(uber.CourierError):
            uber.order_codes(["KF-3MAW", "the other one"])

    def test_the_courier_record_carries_the_list(self):
        stage()
        with mock.patch.object(uber.app, "emit") as emit:
            uber.update(KEY, orders=["KF-3MAW", "KF-B5RA"])
        facts = emit.call_args.args[1]["facts"]
        self.assertEqual(facts["orders"], ["KF-3MAW", "KF-B5RA"])


BOARD = {  # the shop's board as its related tool answers it: each order's other open orders of the same customer
    "KF-ZJE8": [{"code": "KF-AAAA", "customer": "Sri R", "status": "paid", "why": "same contact"}],
    "KF-AAAA": [{"code": "KF-ZJE8", "customer": "Sri", "status": "paid", "why": "same contact"}],
    "KF-B5RA": [],
}


class CarriedOrders(unittest.TestCase):
    """One courier carries the customer's other open orders without anyone remembering to say so."""

    def test_a_customer_with_two_open_orders_gets_both(self):
        codes, added, warnings = uber.carried_orders("kf-zje8", "12 Oak St, Springfield", None, None, BOARD.get)
        self.assertEqual(codes, ["KF-ZJE8", "KF-AAAA"])
        self.assertEqual([a["code"] for a in added], ["KF-AAAA"])
        self.assertEqual((added[0]["why"], warnings), ("same contact", []))

    def test_another_customers_order_is_not_included(self):
        codes, added, warnings = uber.carried_orders("kf-b5ra", "9 Pine Ave", None, None, BOARD.get)
        self.assertIsNone(codes)
        self.assertEqual((added, warnings), ([], []))
        self.assertNotIn("KF-B5RA", [a["code"] for a in uber.carried_orders("kf-zje8", "x", None, None, BOARD.get)[1]])

    def test_the_caller_can_leave_one_off(self):
        codes, added, _ = uber.carried_orders("kf-zje8", "x", None, ["kf-aaaa"], BOARD.get)
        self.assertEqual((codes, added), (None, []))

    def test_named_orders_still_ride_and_a_board_that_cant_say_is_a_heads_up(self):
        codes, added, warnings = uber.carried_orders("kf-zje8", "x", ["KF-B5RA"], None, lambda c: None)
        self.assertEqual((codes, added), (["KF-ZJE8", "KF-B5RA"], []))
        self.assertEqual(len(warnings), 2)

    def test_a_ref_that_names_no_order_adds_nothing(self):
        self.assertEqual(uber.carried_orders("moms birthday", "x", None, None, BOARD.get), (None, [], []))

    def test_the_approval_shows_each_code_and_which_were_added(self):
        c = {"delivery": "kf-zje8", "customer": "Sri", "dropoff": "12 Oak St", "product": "Courier", "fare": 10.0, "tip": 2.0,
             "total": 12.0, "ceiling": 13.0, "orders": ["KF-ZJE8", "KF-AAAA"],
             "orders_added": [{"code": "KF-AAAA", "customer": "Sri R", "why": "same contact"}]}
        text = uber.approval_for(c)["text"]
        self.assertIn("Carries: KF-ZJE8, KF-AAAA (Sri R, same contact, added automatically)", text)


if __name__ == "__main__":
    unittest.main()
