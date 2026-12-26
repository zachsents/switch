//! An agent's own blocks: canvas, shader, HTML. Their code runs in `code.rs`; what goes wrong in one is said in
//! its place, quietly while the agent mends it.

use super::*;
use crate::look::ratio;

/// How tall each is when its line doesn't say, points.
const CANVAS: f32 = 240.;
const SHADER: f32 = 220.;

impl Cx<'_> {
    pub fn canvas(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        if n.fence.is_none() {
            self.fault(n, "the canvas has no script: put a ```js block under it");
            return None;
        }
        self.out.drawn.push(Drawn { id: id.clone(), node: n.clone(), shader: None });
        let (seq, wrong, drew) = self.ui.canvas_now(&id);
        let wrong = wrong.to_string();
        let v = self.block(n, i, t, View::new(id, Part::Canvas { seq }), CANVAS);
        Some(self.mending(n, i, v, &wrong, drew))
    }

    pub fn shader(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        if n.fence.is_none() {
            self.fault(n, "the shader has no code: put a ```wgsl block under it");
            return None;
        }
        match self.ui.shade(n).as_ref() {
            Ok(s) => {
                self.out.drawn.push(Drawn { id: id.clone(), node: n.clone(), shader: Some(s.clone()) });
                self.hears_faults(n, &id);
                Some(self.block(n, i, t, View::new(id, Part::Shader { wgsl: s.wgsl.clone(), msl: s.msl.clone() }), SHADER))
            }
            Err(f) => {
                self.fault_at(n, f.line, f.message.clone());
                Some(self.mending(n, i, View::new(id, Part::Canvas { seq: 0 }), &f.to_string(), false))
            }
        }
    }

    /// HTML an agent wrote, with its widget's values in it, its `css` blocks and the house's colors by Jot's names.
    pub fn html(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let source = n.fence.as_ref().map(|f| f.source.clone()).filter(|s| !s.trim().is_empty())?;
        let mut css = self.page_css();
        if let Some(root) = &self.ui.tree.root {
            root.each(&mut |n| {
                if n.kind == "style" && let Some(f) = &n.fence {
                    css += &f.source.replace("</", "<\\/");
                }
            });
        }
        let html = format!("<style>{css}</style>{}", self.ui.store.fill(&source, &i.at, true));
        let id = self.id(n, i);
        self.hears_faults(n, &id);
        let v = View::new(id, Part::Html { html });
        Some(self.inset(i, v, self.sizes().gap / 2.))
    }

    /// The house's colors and faces by the names a page of Jot's has for them.
    fn page_css(&self) -> String {
        let l = &self.look;
        let mut css = String::from(":root{");
        for (name, c) in [("fg", &l.ink), ("fg-2", &l.ink2), ("fg-3", &l.ink3), ("bg", &l.bg), ("surface", &l.bg), ("surface-2", &l.hover), ("surface-3", &l.hover), ("line", &l.hair), ("line-strong", &l.section)] {
            css += &format!("--{name}:{c};");
        }
        for (name, t) in Tone::ALL {
            css += &format!("--c-{name}:{};--c-{name}-soft:{};--c-{name}-ink:{};--c-{name}-line:{};", t.lamp(l), t.soft(l), t.ink(l), t.line(l));
        }
        let size = self.sizes().body.size;
        let scheme = if l.dark { "dark" } else { "light" };
        css + &format!("--sans:-apple-system,BlinkMacSystemFont,\"Segoe UI\",Roboto,sans-serif;--mono:ui-monospace,Menlo,Consolas,monospace;color-scheme:{scheme}}}body{{margin:0;background:transparent;color:var(--fg);font:{size}px/1.35 var(--sans);overflow-wrap:break-word}}img,svg,video{{max-width:100%}}a{{color:inherit}}")
    }

    /// A block's box: as tall as it says, or as its shape makes it at the width it has.
    fn block(&mut self, n: &Rc<Node>, i: &In, t: &Tokens, v: View, tall: f32) -> View {
        let shape = self.num(n, "ratio", i).map(|r| r as f32).filter(|r| *r > 0.).or_else(|| ratio(&self.said(n, "ratio", i))).or_else(|| t.get("aspect").and_then(|v| ratio(&text(v))));
        let id = v.id.clone();
        self.hand(&id, {
            let id = id.clone();
            move |ui, e| {
                if let Event::Pointer { kind, x, y } = e {
                    ui.pointed(&id, kind, *x, *y);
                }
            }
        });
        let label = self.said(n, "label", i);
        let mut v = v.said(|s| {
            s.role = Some(Role::Image);
            s.label = if label.is_empty() { n.id.clone().unwrap_or_else(|| "drawing".into()) } else { label };
        });
        v.style.aspect = shape;
        if shape.is_none() {
            v.style.h = Some(Len::Pt(tall));
        }
        self.pressable(n, i, &mut v);
        v
    }

    /// A block that failed, in its own place: what's wrong with it, or that it's being mended.
    fn mending(&mut self, n: &Rc<Node>, i: &In, v: View, wrong: &str, drew: bool) -> View {
        if wrong.is_empty() {
            return v;
        }
        let (s, l) = (self.sizes(), self.look());
        let id = v.id.clone();
        let words = if self.ui.is_fixing(&n.key) {
            let mark = View::new(format!("{id}.mark"), Part::Mark { mark: Mark::Spin, size: s.glyph }).style(|s| s.keep = true).said(|s| s.hidden = true);
            View::across(format!("{id}.wrong"), 6., vec![mark, self.words(format!("{id}.said"), "Fixing…", s.small, Some(&l.ink2))])
        } else {
            self.wrong(&id, wrong, &i.boxed())
        };
        let (x, y) = if i.alone() { (s.inset, s.gap / 2.) } else { (0., 0.) };
        if !drew {
            return View::down(id, 0., vec![words]).style(|s| s.pad = [y, x, y, x]);
        }
        let style = v.style.clone();
        let words = words.style(|s| {
            s.place = Some(Place { left: Some(Len::Pt(0.)), right: Some(Len::Pt(0.)), bottom: Some(Len::Pt(0.)), top: None });
            s.pad = [y, x, y, x];
            s.paint.bg = Some(l.bg.clone());
        });
        // It keeps its id: what it drew is asked for by it.
        let mut under = v;
        under.style = Style::default();
        let mut whole = View::new(format!("{id}.broken"), Part::Over);
        whole.style = style;
        whole.kids = vec![under, words];
        whole
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::event::Effect;
    use crate::made::{Made, find, messages};

    fn frame() -> Frame {
        Frame { t: 0., w: 200., h: 100., scale: 2. }
    }

    #[test]
    fn a_block_with_no_code_says_so() {
        let m = Made::of("col\n  text \"a\"\n  canvas\n  shader\n");
        assert_eq!(m.faults(), vec!["the canvas has no script: put a ```js block under it", "the shader has no code: put a ```wgsl block under it"]);
    }

    #[test]
    fn as_tall_as_it_says_or_as_its_shape() {
        let canvas = |line: &str| Made::of(&format!("canvas {line}\n  ```js\n  frame(() => {{}})\n  ```\n")).at("n1").style;
        assert_eq!(canvas("").h, Some(Len::Pt(240.)));
        assert_eq!(canvas("h:[90px]").h, Some(Len::Pt(90.)));
        let s = canvas("ratio:16/9");
        assert!(s.h.is_none() && s.aspect.is_some_and(|a| (a - 16. / 9.).abs() < 1e-4), "{s:?}");
        // With both, what it says is the most it takes.
        let s = canvas("ratio:2 h:[90px]");
        assert_eq!((s.h, s.max_w, s.align), (None, Some(Len::Pt(180.)), Some(Align::Center)));
    }

    #[test]
    fn a_script_that_breaks_is_said_in_its_place_then_mended() {
        let mut m = Made::of("col\n  text \"a\"\n  canvas\n    ```js\n    frame(() => {\n      nothing()\n    })\n    ```\n");
        m.ui.canvas("n3", frame());
        let after = m.wait(0.);
        assert!(after.iter().any(|e| matches!(e, Effect::Fault { block, line: Some(2), .. } if block == "canvas")), "{after:?}");
        assert!(m.words().contains("'nothing' is not defined"), "{}", m.words());
        m.ui.fixing("n3", true);
        assert!(m.words().ends_with("Fixing…"), "{}", m.words());
    }

    /// A canvas under a word.
    fn canvas(script: &str) -> String {
        format!("col\n  text \"a\"\n  canvas\n    ```js\n    {script}\n    ```\n")
    }

    /// The canvas as a client has it: the view to ask the drawing of, and what moves when it's to ask again.
    fn asked(m: &mut Made) -> (String, u32) {
        let v = m.view();
        match find(&v, &|v| matches!(v.part, Part::Canvas { .. })).map(|v| (v.id.clone(), &v.part)) {
            Some((id, Part::Canvas { seq })) => (id, *seq),
            _ => panic!("no canvas\n{}", m.outline()),
        }
    }

    #[test]
    fn a_canvass_next_script_is_asked_for() {
        let mut m = Made::of(&canvas("still(() => circle(50, 50, 4, \"fg\"))"));
        let (id, was) = asked(&mut m);
        let before = m.ui.canvas(&id, frame());
        m.ui.load(&messages(&canvas("still(() => circle(50, 50, 8, \"fg\"))"), &json!({})));
        let (id, now) = asked(&mut m);
        assert_ne!(now, was);
        assert_ne!(m.ui.canvas(&id, frame()).ops, before.ops);
    }

    #[test]
    fn a_mended_canvas_takes_the_place_of_what_went_wrong() {
        let mut m = Made::of(&canvas("nothing()"));
        m.ui.canvas("n3", frame());
        m.wait(0.);
        assert!(m.words().contains("'nothing' is not defined"), "{}", m.words());
        m.ui.load(&messages(&canvas("still(() => circle(50, 50, 8, \"fg\"))"), &json!({})));
        assert_eq!(m.words(), "a");
        let (id, _) = asked(&mut m);
        assert_eq!(m.ui.canvas(&id, frame()).ops.len(), 1);
    }

    #[test]
    fn what_a_canvas_drew_stays_under_what_went_wrong_since() {
        let mut m = Made::of(&canvas("let n = 0; frame(() => { if (n++) nothing(); clear(); circle(50, 50, 4, \"fg\") })"));
        let drew = m.ui.canvas("n3", frame());
        assert!(!drew.ops.is_empty());
        m.ui.canvas("n3", frame());
        m.wait(0.);
        assert!(m.words().contains("'nothing' is not defined"), "{}", m.words());
        let (id, _) = asked(&mut m);
        assert_eq!(m.ui.canvas(&id, frame()).ops, drew.ops);
    }

    /// A person's words, kept and called with: what the core is told of them.
    fn told(jot: &str) -> (Vec<Value>, Vec<(Value, bool)>) {
        let mut m = Made::of(jot);
        m.change("n2", json!("hunter2"));
        m.press("n3");
        m.wait(6000.);
        let states = m.asked.iter().filter_map(|e| match e { Effect::State { values } => Some(values.clone()), _ => None }).collect();
        let calls = m.asked.iter().filter_map(|e| match e { Effect::Act { state, private, .. } => Some((state.clone(), *private)), _ => None }).collect();
        (states, calls)
    }

    #[test]
    fn whats_private_stays_where_its_typed() {
        let col = "col\n  textarea #text\n  button \"Send\" args:[{\"text\":1}] !send\n";
        assert_eq!(told(col), (vec![json!({ "text": "hunter2" })], vec![(json!({ "text": "hunter2" }), false)]));
        let (states, calls) = told(&format!("{col}meta private\n"));
        assert_eq!((states, calls), (vec![], vec![(json!({}), true)]));
    }

    #[test]
    fn a_script_hears_what_its_tool_answered() {
        let mut m = Made::of("col\n  button \"Go\" args:[] !go\n  text \"{#said}\"\n```js\non(\"go.done\", ({ value }) => set(\"said\", value.words))\non(\"go.failed\", ({ value }) => set(\"said\", value))\n```\n");
        m.press("n2");
        // Whole, as the core posts a tool's result back, and bare, as an agent's view is answered.
        m.answer(Ok(json!({ "content": [{ "type": "text", "text": "x" }], "structuredContent": { "words": "hello" } })));
        assert!(m.words().contains("hello"), "{} {:?}", m.words(), m.faults());
        m.press("n2");
        m.answer(Ok(json!({ "words": "there" })));
        assert!(m.words().contains("there"), "{}", m.words());
        m.press("n2");
        m.answer(Err("No such tool"));
        assert!(m.words().contains("No such tool"), "{}", m.words());
    }

    #[test]
    fn a_shader_is_made_for_both_apps() {
        let wgsl = "fn frag(uv: vec2f) -> vec4f { return vec4f(uv, abs(sin(u.time)), 1.0); }";
        let mut m = Made::of(&format!("shader h:[80px]\n  ```wgsl\n  {wgsl}\n  ```\n"));
        let v = m.at("n1");
        let Part::Shader { wgsl, msl } = &v.part else { panic!("{:?} {:?}", v.part, m.faults()) };
        assert!(wgsl.contains("sh_vs") && wgsl.contains("sh_fs") && msl.contains("sh_vs") && msl.contains("sh_fs"));
        assert!(!m.ui.shader("n1", frame()).is_empty());
        let mut m = Made::of("col\n  text \"a\"\n  shader\n    ```wgsl\n    fn frag(uv: vec2f) -> vec4f { return vec4f(uv, nope, 1.0); }\n    ```\n");
        assert_eq!(m.faults().len(), 1);
        assert!(m.words().contains("nope"), "{}", m.words());
    }

    #[test]
    fn html_holds_the_widgets_values_and_colors() {
        let mut m = Made::with("html\n  ```html\n  <p>{@who} has {@n}</p>\n  ```\nstyle\n  ```css\n  p { color: red }\n  ```\n", json!({ "who": "<b>Ada</b>", "n": 3 }));
        let v = m.view();
        let Some(Part::Html { html }) = find(&v, &|v| matches!(v.part, Part::Html { .. })).map(|v| &v.part) else { panic!("{}", m.outline()) };
        assert!(html.contains("<p>&#60;b&#62;Ada&#60;/b&#62; has 3</p>"), "{html}");
        assert!(html.contains("p { color: red }") && html.contains("--fg:"));
    }
}
