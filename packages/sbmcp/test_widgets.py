"""A widget's resource is its source in Jot, listed with its descriptor."""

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

    def test_its_resource_is_its_jot(self):
        self.app.widget("kilns", "Kilns", tool="kilns", jot=JOT)
        self.assertEqual(self.read("kilns"), {sbmcp.JOT_MIME_TYPE: JOT})
        listed = self.listed()["kilns"]
        self.assertEqual(listed["mimeType"], sbmcp.JOT_MIME_TYPE)
        self.assertEqual(listed["_meta"], {sbmcp.WIDGET: {
            "name": "kilns", "title": "Kilns", "surfaces": ["space"], "resource": "ui://kiln/kilns", "tool": "kilns"}})

    def test_untitled_is_named_by_its_name(self):
        self.app.widget("new", jot=lambda: JOT, tool="kilns")
        self.assertEqual(self.read("new"), {sbmcp.JOT_MIME_TYPE: JOT})
        self.assertEqual(self.listed()["new"]["_meta"][sbmcp.WIDGET]["title"], "new")

    def test_it_must_have_jot(self):
        with self.assertRaises(TypeError):
            self.app.widget("none", "None")


if __name__ == "__main__":
    unittest.main()
