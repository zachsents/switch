"""What a reorder's checkout must be before anything is pressed: that product and variant (by ASIN, whatever Amazon titles
it there), that quantity, that address and card. Runs on pages as CHECKOUT_READER answers them; no browser."""
import copy
import os
import tempfile
import unittest
from unittest import mock

os.environ.setdefault("SB_HOME", tempfile.mkdtemp())

import amazon  # noqa: E402

PRODUCT = {"asin": "B0TEST0019", "title": "Acme Mens Runner 19"}
ADDRESS, CARD = "12 Example St Apt 3", "1234"
PAGE = {
    "url": "https://www.amazon.com/checkout/p/p-1/spc", "spc": True, "asins": ["B0TEST0019"],
    "items": [{"title": "Acme Runner 19", "quantity": 1}],
    "address": "12 EXAMPLE ST APT 3, SPRINGFIELD, CA, 90000-0000, United States", "payment": "Visa 1234",
    "total": "$77.12", "subscribe": False, "card_check": False,
}


def page(**changes):
    return {**copy.deepcopy(PAGE), **changes}


def problems(p, quantity=1, ceiling=77.65):
    return amazon.verify(p, PRODUCT, quantity, ADDRESS, CARD, ceiling)


class Verify(unittest.TestCase):
    def refused(self, p, words, **asked):
        found = problems(p, **asked)
        self.assertEqual(len(found), 1, found)
        self.assertIn(words, found[0])

    def test_same_product_titled_differently(self):
        self.assertEqual(problems(page()), [])

    def test_other_variant_under_the_same_title(self):
        self.refused(page(asins=["B0TEST0020"], items=[{"title": PRODUCT["title"], "quantity": 1}]), "B0TEST0020")

    def test_product_id_unreadable(self):
        for asins in ([], [""], ["B0TEST0019", "B0TEST0020"]):
            self.refused(page(asins=asins), "can't be read")
        p = page()
        del p["asins"]
        self.refused(p, "can't be read")

    def test_second_item(self):
        self.refused(page(items=PAGE["items"] * 2, asins=["B0TEST0019", "B0TEST0020"]), "holds 2 items")

    def test_quantity(self):
        self.refused(page(items=[{"title": "Acme Runner 19", "quantity": 2}]), "quantity is 2, not 1")
        self.refused(page(), "quantity is 1, not 2", quantity=2)

    def test_address_card_and_total(self):
        self.refused(page(address="99 OTHER AVE, SPRINGFIELD, CA, 90000-0000, United States"), "ships to")
        self.refused(page(payment="Visa 9999"), "pays with")
        self.refused(page(total="$80.00"), "ceiling")


class Flow(unittest.TestCase):
    def test_address_not_saved(self):
        answer = {"error": "no address matches", "choices": ["99 OTHER AVE"]}
        with mock.patch.object(amazon, "act", return_value=answer), \
                self.assertRaisesRegex(amazon.ReorderError, "no address matches"):
            amazon.pick_address("s", "500 Unsaved")

    def press(self, p):
        """press_place on a held checkout whose page is now p, stopped at the press: whether it got that far."""
        held = {"id": "abc123", "session": "s", "asin": PRODUCT["asin"], "title": PRODUCT["title"], "quantity": 1,
                "address_words": ADDRESS, "card_last4": CARD, "url": p["url"]}

        class Pressed(Exception):
            pass

        with mock.patch.object(amazon, "checkout_now", return_value=p), \
                mock.patch.object(amazon, "orders_beside", return_value={}), \
                mock.patch.object(amazon, "update_state"), \
                mock.patch.object(amazon, "real_click", side_effect=Pressed) as click:
            try:
                amazon.press_place(held, 77.65, False, None)
            except Pressed:
                return True
            except amazon.ReorderError:
                click.assert_not_called()
                return False

    def test_place_checks_the_product_again(self):
        self.assertTrue(self.press(page()))
        self.assertFalse(self.press(page(asins=["B0TEST0020"])))
        self.assertFalse(self.press(page(asins=[])))


if __name__ == "__main__":
    unittest.main()
