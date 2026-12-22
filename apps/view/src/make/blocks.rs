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
        let mut under = v;
        under.id = format!("{id}.drawn");
        under.style = Style::default();
        let mut whole = View::new(id, Part::Over);
        whole.style = style;
        whole.kids = vec![under, words];
        whole
    }
}
