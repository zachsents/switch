"""A widget's resource carries its A2UI messages, its Jot source, or both, each a content of its own mime type,
so a core that knows only A2UI reads what it always did."""

import json
import unittest

import sbmcp

JOT = 'meta title:"Kilns" refresh:kiln.firing\ncol @kilns\n  status ^name\n'


class WidgetsTest(unittest.TestCase):
    def setUp(self):
        self.app = sbmcp.Server("kiln")

        @self.app.tool(read_only=True)
        def kilns():
            "Every kiln."
            return {"kilns": []}

    def read(self, name):
        contents = self.app._answer("resources/read", {"uri": f"ui://kiln/{name}"})["contents"]
        return {c["mimeType"]: c["text"] for c in contents}

    def listed(self):
        return {r["_meta"][sbmcp.WIDGET]["name"]: r for r in self.app._answer("resources/list", {})["resources"]}

    def test_both(self):
        messages = sbmcp.surface("kilns", [{"id": "root", "component": "Title", "text": "Kilns"}])
        self.app.widget("kilns", "Kilns", lambda: messages, tool="kilns", jot=JOT)
        self.assertEqual(self.read("kilns"), {sbmcp.A2UI_MIME_TYPE: json.dumps(messages), sbmcp.JOT_MIME_TYPE: JOT})
        self.assertIs(self.listed()["kilns"]["_meta"][sbmcp.JOT], True)

    def test_a2ui_alone_is_as_it_was(self):
        self.app.widget("old", "Old", lambda: [])
        self.assertEqual(self.read("old"), {sbmcp.A2UI_MIME_TYPE: "[]"})
        self.assertEqual(list(self.listed()["old"]["_meta"]), [sbmcp.WIDGET])

    def test_jot_alone_is_named_by_its_name(self):
        self.app.widget("new", jot=lambda: JOT, tool="kilns")
        self.assertEqual(self.read("new"), {sbmcp.JOT_MIME_TYPE: JOT})
        self.assertEqual(self.listed()["new"]["_meta"][sbmcp.WIDGET]["title"], "new")

    def test_neither(self):
        with self.assertRaises(ValueError):
            self.app.widget("none", "None")


if __name__ == "__main__":
    unittest.main()
