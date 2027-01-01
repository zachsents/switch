//! What moves by itself or lives elsewhere: status lines, marks, timers, cameras, models, picks, players,
//! other widgets.

use std::collections::BTreeMap;

use jot_runtime::format::{format_at, formats, moment};
use jot_runtime::inline::safe;
use jot_runtime::store::row_option;
use jot_runtime::value::{Obj, num, text};
use jot_runtime::{Expr, Opt as Choice};
use serde_json::json;

use super::*;
use crate::color::{self, Rgb};
use crate::env::Look;

/// Flags that each put their mark up, in the order they stand.
const FLAGS: [&str; 9] = ["ringing", "needs", "needsYou", "running", "conflict", "stop", "warn", "alert", "done"];

/// A mark by the word for it, and what it's called aloud.
fn marked(word: &str) -> Option<(Mark, &'static str)> {
    let word: String = word.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect();
    Some(match word.as_str() {
        "running" => (Mark::Running, "running"),
        "needs" | "needsyou" => (Mark::Needs, "needs you"),
        "ringing" => (Mark::Needs, "ringing"),
        "stop" | "stopped" => (Mark::Stop, "stopped"),
        "warn" | "warning" | "alert" => (Mark::Warn, "warning"),
        "conflict" => (Mark::Warn, "conflict"),
        "done" => (Mark::Done, "done"),
        _ => return None,
    })
}

/// A time as it counts: "4:05", past an hour "1:04:05". What's begun isn't done: it's rounded down.
fn counted(ms: f64) -> String {
    jot_runtime::format::clock((ms / 1000.).floor().max(0.))
}

/// The same, to say aloud: "4 minutes 5 seconds".
fn aloud(ms: f64) -> String {
    let t = (ms / 1000.).floor().max(0.) as u64;
    let of = |n: u64, word: &str| format!("{n} {word}{}", if n == 1 { "" } else { "s" });
    let (h, m, s) = (t / 3600, t % 3600 / 60, t % 60);
    match (h, m) {
        (0, 0) => of(s, "second"),
        (0, _) if s == 0 => of(m, "minute"),
        (0, _) => format!("{} {}", of(m, "minute"), of(s, "second")),
        (_, 0) => of(h, "hour"),
        _ => format!("{} {}", of(h, "hour"), of(m, "minute")),
    }
}

/// A color's own digits, as the house writes them: "1E5AC8".
fn digits(s: &str) -> String {
    s.trim().trim_start_matches('#').to_uppercase()
}

fn hexed(s: &str) -> bool {
    s.len() == 6 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

impl Look {
    /// The colors of what's laid on a picture: white on black, whatever the theme.
    fn on_picture(&self) -> Look {
        let white = |a: u8| format!("#ffffff{a:02x}");
        Look {
            dark: true,
            bg: "#000000".into(),
            hover: "#2e2e2e".into(),
            ink: "#ffffff".into(),
            ink2: white(0xcc),
            ink3: white(0x8c),
            hair: white(0x38),
            section: white(0x73),
            strong: white(0x73),
            ..self.clone()
        }
    }
}

impl Cx<'_> {
    // ---------------------------------------------------------------- marks and status lines

    /// The marks something has: those named, then those whose flag holds; each once.
    fn marks(&mut self, n: &Node, i: &In, named: &[(Value, bool)], flags: &[&str]) -> Vec<(Mark, &'static str)> {
        let mut out: Vec<(Mark, &'static str)> = vec![];
        let mut wrong = vec![];
        for (v, written) in named {
            let each = match v {
                Value::Array(a) => a.iter().collect(),
                v => vec![v],
            };
            for word in each.into_iter().filter(|v| v.is_string()).map(text) {
                match marked(&word) {
                    Some(m) => out.push(m),
                    None if *written && !word.is_empty() => wrong.push(word.into_owned()),
                    None => {}
                }
            }
        }
        for word in wrong {
            self.fault(n, format!("\"{word}\" isn't a mark: use running, needs, ringing, stop, warn, conflict or done"));
        }
        for f in flags {
            if n.prop(f).is_some() && truthy(&self.prop(n, f, i)) {
                out.extend(marked(f));
            }
        }
        let mut seen = vec![];
        out.retain(|m| !seen.contains(m) && { seen.push(*m); true });
        out
    }

    pub fn mark(&mut self, n: &Rc<Node>, i: &In) -> Option<View> {
        let mut named: Vec<(Value, bool)> = n.options.iter().map(|o| (Value::String(o.clone()), true)).collect();
        for e in [&n.text, &n.value].into_iter().flatten() {
            named.push((self.ui.store.eval(e, &i.at).into_owned(), matches!(e, Expr::Lit(_))));
        }
        let marks = self.marks(n, i, &named, &FLAGS);
        let id = self.id(n, i);
        let size = self.sizes().mark;
        let one = |id: String, (mark, name): (Mark, &str)| {
            View::new(id, Part::Mark { mark, size }).style(|s| s.keep = true).said(|s| {
                s.role = Some(Role::Image);
                s.label = name.into();
            })
        };
        let mut v = match marks.as_slice() {
            [] => return None,
            [m] => one(id, *m),
            all => View::across(id.clone(), 4., all.iter().enumerate().map(|(k, m)| one(format!("{id}.{k}"), *m)).collect()).style(|s| s.keep = true),
        };
        self.pressable(n, i, &mut v);
        Some(self.placed(i, v))
    }

    /// A line on how something stands: its mark, its name, what's said of it, its figures, how far along
    /// it is and when it ends; cells under it. Each is its own prop, or a field of the one object it's given.
    pub fn status(&mut self, n: &Rc<Node>, i: &In) -> Option<View> {
        let given = n.value.as_ref().map(|e| self.ui.store.eval(e, &i.at).into_owned()).unwrap_or_default();
        let field = |cx: &Self, names: &[&str]| -> Value {
            if let Some(k) = names.iter().find(|k| n.prop(k).is_some()) {
                return cx.prop(n, k, i);
            }
            names.iter().filter_map(|k| given.get(k)).find(|v| !v.is_null()).cloned().unwrap_or_default()
        };
        let words = |cx: &Self, names: &[&str]| text(&field(cx, names)).trim().to_string();
        let label = match (&n.text, &given) {
            (Some(_), _) => self.label(n, i),
            (None, Value::Object(_)) => words(self, &["label", "name", "title"]),
            (None, v) if blank(v) => words(self, &["label"]),
            (None, v) => self.ui.store.shown(v, ""),
        };
        let spec = formats(&self.said(n, "fmt", i));
        let values = match field(self, &["values"]) {
            Value::Array(a) => a,
            v => vec![v],
        };
        let values: Vec<String> = values.iter().filter(|v| !blank(v)).enumerate().map(|(k, v)| self.ui.store.shown(v, format_at(&spec, k))).collect();
        let written = n.prop("mark").is_some_and(|e| matches!(e, Expr::Lit(_)));
        let mark = field(self, &["mark"]);
        // Its `alert` says the detail is what's wrong, and puts no mark up.
        let flags: Vec<&str> = FLAGS.into_iter().filter(|f| *f != "alert").collect();
        let mark = self.marks(n, i, &[(mark, written)], &flags).first().map(|m| m.0);
        // Out of what it's `max:` says; else a share, or a percentage when it's past one.
        let most = number(&field(self, &["max"])).filter(|m| *m > 0.);
        let progress = number(&field(self, &["progress"])).map(|p| match most {
            Some(m) => p / m,
            None if p > 1. => p / 100.,
            None => p,
        });
        let row = Row {
            label,
            mark,
            detail: words(self, &["detail"]),
            note: words(self, &["note"]),
            alert: n.options.iter().any(|o| o == "alert") || truthy(&field(self, &["alert"])),
            values,
            progress: progress.map(|p| (p.clamp(0., 1.) * 100.) as f32),
            ends: moment(&field(self, &["ends", "endsAt"]), &self.ui.store.zone).map(|t| t.as_millisecond() as f64),
            least: self.num(n, "min", i).map_or(72., |m| m as f32),
            href: safe(&words(self, &["href", "url"])).unwrap_or_default(),
        };
        let kids = self.kids(n, &In { flush: true, ..i.boxed() });
        let there = !row.label.is_empty() || !row.detail.is_empty() || !row.values.is_empty() || row.mark.is_some() || !kids.is_empty();
        if !there {
            return None;
        }
        let mut v = View::new(self.id(n, i), Part::Row(row));
        v.kids = kids;
        self.pressable(n, i, &mut v);
        Some(self.housed(i, v))
    }

    // ---------------------------------------------------------------- time

    /// A countdown, a stopwatch, or the hours left until a moment, as they stand now.
    pub fn timer(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let now = self.ui.now;
        let bare = self.shows(n, i);
        let running = (n.prop("running").is_none() || self.on(n, "running", i)) && !self.on(n, "paused", i);
        // A bare figure is what's left; anything else that reads as a moment is when it ends.
        let small = |v: &Value| number(v).filter(|n| v.is_number() && n.abs() < 1e11);
        let left = self.num(n, "left", i).or_else(|| small(&bare));
        let up = self.num(n, "elapsed", i);
        let ends = Some(self.prop(n, "ends", i)).filter(|v| !blank(v)).unwrap_or(bare);
        let (kind, ms) = match (left, up, moment(&ends, &self.ui.store.zone)) {
            (Some(ms), _, _) => ("left", ms),
            (_, Some(ms), _) => ("up", ms),
            (_, _, Some(t)) => ("ends", t.as_millisecond() as f64),
            _ => return None,
        };
        let id = self.id(n, i);
        let since = match moment(&self.prop(n, "asof", i), &self.ui.store.zone) {
            Some(t) => t.as_millisecond() as f64,
            None if kind == "ends" => now,
            None => self.since(&id, &format!("{kind}:{ms}:{running}")),
        };
        let gone = if running { (now - since).max(0.) } else { 0. };
        let (words, said) = match kind {
            "up" => {
                let ms = (ms + gone).max(0.);
                if running {
                    self.again(now + 1000. - ms % 1000.);
                }
                (counted(ms), format!("{} elapsed", aloud(ms)))
            }
            "left" => {
                let ms = (ms - gone).max(0.);
                if running && ms > 0. {
                    self.again(now + ms % 1000. + 1.);
                }
                (counted(ms), format!("{} left", aloud(ms)))
            }
            _ => {
                let ms = (ms - now).max(0.);
                let m = (ms / 60_000.).round();
                if m > 0. {
                    self.again(now + ms - (m - 0.5) * 60_000. + 1.);
                }
                (format!("{}:{:02}", (m / 60.).floor(), m % 60.), format!("{} left", if m < 1. { "less than a minute".into() } else { aloud(m * 60_000.) }))
            }
        };
        let s = self.sizes();
        let ink = if self.phone() { &self.look.ink3 } else { &self.look.ink2 }.clone();
        let mut v = self.lettered(id, vec![Run { t: words, ..Run::default() }], t, s.figure, Some(ink)).style(|s| s.keep = true).said(|s| s.label = said);
        if let Part::Text(t) = &mut v.part {
            t.lines = 1;
        }
        let mut v = self.inset(i, v, self.room(s.figure.line));
        self.pressable(n, i, &mut v);
        Some(v)
    }

    /// When something was first seen as it is now.
    fn since(&mut self, id: &str, key: &str) -> f64 {
        let id = format!("{id}.since");
        let h = self.ui.held(&id);
        if h.at.as_deref() == Some(key) {
            return h.n;
        }
        self.out.seen.push((id, key.into()));
        self.ui.now
    }

    // ---------------------------------------------------------------- colors and picks

    /// A color, as the dot the house shows one as.
    pub fn swatch(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let (own, written) = match (&n.value, n.options.first()) {
            // Written bare, its digits come first: `1E5AC8` is 1 and "E5AC8", `000000` is 0.
            (Some(Expr::Lit(v @ Value::Number(_))), more) => (format!("{:0>6}", format!("{}{}", text(v), more.map_or("", |m| m.as_str()))), true),
            (None, Some(word)) if n.text.is_none() => (word.clone(), true),
            (v, _) => (text(&self.shows(n, i)).trim().to_string(), matches!(v.as_ref().or(n.text.as_ref()), Some(Expr::Lit(_)))),
        };
        // `#1E5AC8` reads as a name.
        let own = if own.is_empty() { n.id.clone().filter(|id| hexed(id)).unwrap_or_default() } else { own };
        let color = color::named(&own, &self.look);
        if written && color.is_none() && !own.is_empty() {
            self.fault(n, format!("\"{own}\" isn't a color: use hex, like \"#1E5AC8\", a CSS name or a tone"));
        }
        let label = [self.said(n, "label", i), if hexed(&digits(&own)) { format!("#{}", digits(&own)) } else { own }].into_iter().find(|s| !s.is_empty()).unwrap_or_default();
        let size = t.size(self.sizes()).map_or(self.sizes().glyph - 2., |z| z.size - 1.);
        let mut v = View::new(self.id(n, i), Part::Swatch { color, size, chosen: false, square: false }).style(|s| s.keep = true).said(|s| {
            s.role = Some(Role::Image);
            s.label = if label.is_empty() { "No color".into() } else { label.clone() };
        });
        v.tip = Some(label).filter(|l| !l.is_empty());
        self.pressable(n, i, &mut v);
        Some(self.placed(i, v))
    }

    /// A cell that's a key: what it holds, and the groups of choices it opens.
    pub fn pick(&mut self, n: &Rc<Node>, i: &In) -> Option<View> {
        let id = self.id(n, i);
        let label = [self.label(n, i), text(&self.shows(&Node { text: None, ..Node::clone(n) }, i)).into_owned(), self.said(n, "label", i)].into_iter().find(|s| !s.is_empty()).unwrap_or_default();
        let current = held(&self.prop(n, "current", i));
        let mut groups: Vec<(PickGroup, Vec<Choice>)> = vec![];
        let given = if n.prop("groups").is_some() { self.given_groups(n, i) } else { self.kid_groups(n, i) };
        for (mut g, choices, own) in given {
            if (choices.is_empty() && !g.custom) || groups.iter().any(|(had, _)| had.key == g.key) {
                continue;
            }
            // What it holds now, else what its own control does, else its first.
            g.now = [current.get(&g.key), Some(&own)].into_iter().flatten().find_map(|v| takes(&g, &choices, &text(v))).or_else(|| choices.first().map(Choice::name)).unwrap_or_default();
            groups.push((g, choices));
        }
        let choices: Vec<(String, Vec<Choice>)> = groups.iter().map(|(g, c)| (g.key.clone(), c.clone())).collect();
        let swatch = color::named(&self.said(n, "swatch", i), &self.look);
        let press = self.on(n, "press", i);
        // With nothing to choose and no press of its own it's a reading.
        let reads = groups.is_empty() && !press;
        let v = View::new(id.clone(), Part::Pick(Pick {
            label,
            swatch,
            title: self.said(n, "title", i),
            strong: self.on(n, "strong", i),
            press,
            packed: false,
            groups: groups.into_iter().map(|(g, _)| g).collect(),
            busy: self.ui.pending(&id),
            error: self.ui.error(&id).to_string(),
        }));
        let (n, at) = (n.clone(), i.at.clone());
        if reads {
            return Some(self.placed(i, v));
        }
        self.hand(&id, move |ui, e| {
            if let Event::Commit { value } = e {
                // Each choice as it was given, not as its name.
                let raw = |key: &str, v: &Value| choices.iter().find(|(k, _)| k == key).and_then(|(_, c)| c.iter().find(|c| c.name() == text(v))).map_or_else(|| v.clone(), |c| c.value.clone());
                let with: Obj = value.as_object().into_iter().flatten().map(|(k, v)| (k.clone(), raw(k, v))).collect();
                ui.fire(&n, &at, Press { value: Value::Object(with.clone()), with, then: None });
            }
        });
        Some(self.placed(i, v))
    }

    /// Its groups as data gives them: `{key, choices, swatches, custom, label}` each.
    fn given_groups(&self, n: &Node, i: &In) -> Vec<(PickGroup, Vec<Choice>, Value)> {
        let all = self.prop(n, "groups", i);
        let word = |g: &Value, k: &str| g.get(k).map(|v| text(v).into_owned()).unwrap_or_default();
        let flag = |g: &Value, k: &str| g.get(k).is_some_and(truthy);
        all.as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .map(|(k, g)| {
                let choices: Vec<Choice> = ["choices", "options"].iter().find_map(|k| g.get(k)).and_then(Value::as_array).into_iter().flatten().map(row_option).collect();
                let key = [word(g, "key"), word(g, "id")].into_iter().find(|s| !s.is_empty()).unwrap_or_else(|| format!("group{k}"));
                self.pick_group(key, word(g, "label"), choices, flag(g, "swatches"), flag(g, "custom"), Value::Null)
            })
            .collect()
    }

    /// Its groups as the controls in it: each named by what it writes.
    fn kid_groups(&self, n: &Node, i: &In) -> Vec<(PickGroup, Vec<Choice>, Value)> {
        let slug = |s: &str| s.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).collect::<Vec<_>>().join("_");
        n.kids
            .iter()
            .filter(|k| self.drawn(k) && self.there(k, i))
            .enumerate()
            .map(|(at, k)| {
                let written = match &k.value {
                    Some(Expr::Field(f) | Expr::Data(f)) => f.rsplit('.').next().map(str::to_string),
                    _ => None,
                };
                let label = self.label(k, i);
                let key = [k.id.clone().unwrap_or_default(), self.said(k, "key", i), written.unwrap_or_default(), slug(&label)].into_iter().find(|s| !s.is_empty()).unwrap_or_else(|| format!("group{at}"));
                let swatches = matches!(k.kind.as_str(), "color" | "swatch") || self.on(k, "swatches", i);
                let choices: Vec<Choice> = self.ui.store.options(k, &i.at).into_iter().filter(|o| !matches!(o.name().as_str(), "swatches" | "custom")).collect();
                self.pick_group(key, label, choices, swatches, self.on(k, "custom", i), self.first(k, i))
            })
            .collect()
    }

    fn pick_group(&self, key: String, label: String, choices: Vec<Choice>, swatches: bool, custom: bool, own: Value) -> (PickGroup, Vec<Choice>, Value) {
        let shown = choices
            .iter()
            .map(|c| Opt {
                value: c.name(),
                label: if swatches && hexed(&digits(&c.label)) { format!("#{}", digits(&c.label)) } else { c.label.clone() },
                sub: c.sub.clone(),
                group: c.group.clone(),
                icon: (!c.icon.is_empty()).then(|| icon(&c.icon)),
                swatch: swatches.then(|| color::named(&c.name(), &self.look)).flatten(),
                off: c.off,
            })
            .collect();
        (PickGroup { key, label, choices: shown, swatches, custom: custom && swatches, now: String::new() }, choices, own)
    }

    // ---------------------------------------------------------------- pictures that move

    /// A live picture: a tool's frames, or a stream; its first child laid on it, the rest along its foot.
    pub fn feed(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let tool = self.said(n, "tool", i);
        let src = self.address(n, i);
        if tool.is_empty() && src.is_empty() {
            if self.unsaid(n, &["tool", "src", "url"]) {
                self.fault(n, "the feed has no picture: give it a tool that answers frames (tool:camera), or a src:\"https://…\"");
            }
            return None;
        }
        let shape = self.shaped(n, i, t).unwrap_or(16. / 9.);
        let inputs = self.on(n, "interactive", i) && self.acts(n, i) && !self.off(n, i);
        let part = Part::Feed(Feed {
            tool,
            args: self.ui.store.args(n, &i.at).map(Value::Object).unwrap_or_default(),
            src,
            kind: self.said(n, "kind", i),
            every: self.num(n, "every", i).unwrap_or(1000.).clamp(250., 86_400_000.) as u32,
            ratio: shape,
            inputs,
            label: self.name(n, i),
            error: if inputs { self.ui.error(&id).to_string() } else { String::new() },
        });
        let mut v = View::new(id.clone(), part);
        // What lies on it takes a picture's colors, not the page's.
        let lit = Rc::new(self.look.on_picture());
        let page = std::mem::replace(&mut self.look, lit);
        let plate = In { over: true, ..i.boxed() };
        // Its band runs from edge to edge, so what's in it keeps its own room from them.
        let band = In { flush: true, ..plate.clone() };
        let kids: Vec<_> = n.kids.iter().filter(|k| self.drawn(k)).collect();
        for (k, kid) in kids.into_iter().enumerate() {
            // The first is the plate's place, though there's nothing on it (a `spacer`, or nothing now).
            match self.node(kid, if k == 0 { &plate } else { &band }).filter(|_| k > 0 || kid.kind != "spacer") {
                Some(kid) => v.kids.push(kid),
                None if k == 0 => v.kids.push(View::down(format!("{id}.plate"), 0., vec![])),
                None => {}
            }
        }
        self.look = page;
        if v.kids.len() == 1 && v.kids[0].id.ends_with(".plate") {
            v.kids.clear();
        }
        if !v.kids.is_empty() {
            v.style.paint.fg = Some("#ffffff".into());
        }
        if inputs {
            let (n, at, name) = (n.clone(), i.at.clone(), id.clone());
            self.hand(&id, move |ui, e| {
                if let Event::Input { value: Value::Object(o) } = e {
                    used(ui, &n, &at, &name, o);
                }
            });
        }
        self.hears_faults(n, &id);
        Some(v)
    }

    /// A 3D model, built again as what it's built from changes when it's `live`.
    pub fn model(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let live = self.on(n, "live", i);
        if live && n.prop("args").is_some() {
            let args = Value::Object(self.ui.store.args(n, &i.at).unwrap_or_default());
            self.out.builds.push(Build { node: n.clone(), at: i.at.clone(), args });
        }
        // What its last build said, where its props are bound to nothing.
        let built = &self.ui.held(&id).value;
        let own = |k: &str| built.get(k).map(|v| text(v).into_owned()).unwrap_or_default();
        let or = |a: String, k: &str| if own(k).is_empty() { a } else { own(k) };
        let src = or(self.address(n, i), "src");
        let error = or(self.said(n, "error", i), "error");
        if src.is_empty() && error.is_empty() && !live {
            if self.unsaid(n, &["src", "url"]) {
                self.fault(n, "the model has no src: give it a file, src:\"/media/part.stl\" (STL, GLB or glTF)");
            }
            return None;
        }
        let name = Some(or(self.said(n, "name", i), "name")).filter(|s| !s.is_empty()).unwrap_or_else(|| if n.value.is_some() || n.text.is_none() || src == self.label(n, i) { String::new() } else { self.label(n, i) });
        let mut v = View::new(id.clone(), Part::Model(Model {
            src,
            name,
            material: self.said(n, "material", i),
            color: color::named(&self.said(n, "color", i), &self.look),
            layer: self.num(n, "layer", i).map(|l| l as f32),
            up: self.said(n, "up", i),
            spin: self.on(n, "autorotate", i) || self.on(n, "spin", i),
            busy: self.ui.pending(&id),
            error,
        }));
        self.hears_faults(n, &id);
        if !live {
            self.pressable(n, i, &mut v);
        }
        Some(v)
    }

    /// Pictures (or anything) side by side, edge to edge; with `slider`, one at a time and a track.
    pub fn gallery(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let mut kids = self.kids(n, &In { flush: true, ..i.boxed() });
        if kids.is_empty() {
            return None;
        }
        // Each is only its picture there: a film's words are what it's called.
        for v in &mut kids {
            if v.kids.len() == 2 && matches!(v.kids[0].part, Part::Video { .. }) {
                *v = v.kids.swap_remove(0);
            }
        }
        let id = self.id(n, i);
        // Its `#id` counts from 1.
        let at = match &n.id {
            Some(name) => {
                let v = self.ui.store.get(name).clone();
                if blank(&v) || number(&v) == Some(0.) {
                    self.out.seeds.push((name.clone(), num(1.)));
                }
                v
            }
            None => self.ui.held(&id).value.clone(),
        };
        let index = number(&at).map_or(0, |v| (v as usize).saturating_sub(1)).min(kids.len() - 1);
        let ratio = self.shaped(n, i, t);
        let mut v = View::new(id.clone(), Part::Gallery { slider: self.on(n, "slider", i), index, ratio });
        v.kids = kids;
        v.said = Said { role: Some(Role::Group), label: self.name(n, i), ..Said::default() };
        let (n, at, view) = (n.clone(), i.at.clone(), id.clone());
        self.hand(&id, move |ui, e| {
            if let Event::Change { value } = e
                && let Some(k) = number(value)
            {
                let v = num(k + 1.);
                match &n.id {
                    Some(name) => ui.set(name, v.clone()),
                    None => ui.hold(&view).value = v.clone(),
                }
                ui.fire(&n, &at, Press { value: v, ..Press::default() });
            }
        });
        Some(v)
    }

    /// A film, its words under it.
    pub fn video(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let src = self.address(n, i);
        if src.is_empty() {
            if self.unsaid(n, &["src", "url"]) {
                self.fault(n, "the video has no src: give it a file, src:\"/media/film.mp4\"");
            }
            return None;
        }
        let v = View::new(self.id(n, i), Part::Video {
            src,
            poster: self.said(n, "poster", i),
            captions: self.said(n, "captions", i),
            title: self.titled(n, i),
            autoplay: self.on(n, "autoplay", i),
            muted: self.on(n, "muted", i),
            again: self.on(n, "loop", i),
        });
        self.plays(n, i, &v.id.clone());
        let (name, sub) = (self.label(n, i), self.second(n, i));
        if name.is_empty() && sub.is_empty() {
            return Some(v);
        }
        let (s, id) = (self.sizes(), v.id.clone());
        let mut words = vec![];
        if !name.is_empty() {
            words.push(self.words(format!("{id}.t"), name, s.body.weight(500), None));
        }
        if !sub.is_empty() {
            words.push(self.words(format!("{id}.s"), sub, s.small, Some(&self.look.ink2)));
        }
        // It's called the same: they're said once.
        let words = View::down(format!("{id}.w"), 1., words).said(|s| s.hidden = true);
        let words = words.style(|st| st.pad = if i.alone() { [6., s.inset, 8., s.inset] } else { [4., 0., 0., 0.] });
        let v = v.style(|st| (st.h, st.aspect) = (t.len("h"), self.shaped(n, i, t)));
        Some(View::down(format!("{id}.all"), 0., vec![v, words]))
    }

    pub fn audio(&mut self, n: &Rc<Node>, i: &In) -> Option<View> {
        let src = self.address(n, i);
        if src.is_empty() {
            if self.unsaid(n, &["src", "url"]) {
                self.fault(n, "the audio has no src: give it a file, src:\"/media/episode.mp3\"");
            }
            return None;
        }
        let by = self.second(n, i);
        let v = View::new(self.id(n, i), Part::Audio { src, title: self.label(n, i), by });
        self.plays(n, i, &v.id.clone());
        Some(self.inset(i, v, self.sizes().gap / 2.))
    }

    /// Another widget in its place.
    pub fn widget(&mut self, n: &Rc<Node>, i: &In) -> Option<View> {
        let name = Some(self.address(n, i)).filter(|s| !s.is_empty()).unwrap_or_else(|| n.options.join("/"));
        let name = name.trim().trim_start_matches("switch://widget/").trim_matches('/').to_string();
        let (app, name) = match name.split_once('/') {
            Some((app, name)) if !app.is_empty() && !name.is_empty() => (app.to_string(), name.to_string()),
            _ => {
                if self.unsaid(n, &["src"]) || !name.is_empty() {
                    self.fault(n, "Name it as app/name, like widget src:printers/printer-p1p");
                }
                return None;
            }
        };
        let input = match n.prop("input").map(|e| self.ui.store.eval(e, &i.at).into_owned()) {
            Some(Value::Array(a)) => a.into_iter().find(Value::is_object).unwrap_or_else(|| json!({})),
            Some(v) => {
                let as_args = Node { props: BTreeMap::from([("args".to_string(), Expr::Lit(v))]), ..Node::default() };
                Value::Object(self.ui.store.args(&as_args, &i.at).unwrap_or_default())
            }
            None => json!({}),
        };
        Some(View::new(self.id(n, i), Part::Widget { app, name, input }))
    }

    // ---------------------------------------------------------------- what they share

    /// The shape it's framed in: `aspect:`, or `ratio:`.
    fn shaped(&self, n: &Node, i: &In, t: &Tokens) -> Option<f32> {
        t.get("aspect").and_then(|v| crate::look::ratio(&text(v))).or_else(|| self.num(n, "ratio", i).map(|r| r as f32)).filter(|r| *r > 0.)
    }

    /// Where something lives: its `src:` (`url:`), else its value.
    fn address(&self, n: &Node, i: &In) -> String {
        ["src", "url"].iter().map(|k| self.said(n, k, i)).find(|s| !s.trim().is_empty()).unwrap_or_else(|| n.value.as_ref().map(|e| text(&self.ui.store.eval(e, &i.at)).into_owned()).unwrap_or_default()).trim().to_string()
    }

    /// Whether the Jot leaves something out, rather than its data being empty for now.
    fn unsaid(&self, n: &Node, props: &[&str]) -> bool {
        n.value.is_none() && n.id.is_none() && props.iter().all(|k| n.prop(k).is_none_or(|e| matches!(e, Expr::Lit(_))))
    }

    /// Its words, and those under them.
    fn titled(&self, n: &Node, i: &In) -> String {
        let sub = self.second(n, i);
        [self.label(n, i), sub].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", ")
    }

    /// What a client couldn't show of it goes to whoever wrote it.
    pub fn hears_faults(&mut self, n: &Rc<Node>, id: &str) {
        let n = n.clone();
        self.hand(id, move |ui, e| {
            if let Event::Fault { message, line } = e {
                ui.fault(&n, *line, message);
            }
        });
    }

    /// `!play` as it starts, `!ended` as it ends.
    fn plays(&mut self, n: &Rc<Node>, i: &In, id: &str) {
        self.hears_faults(n, id);
        if n.events.is_empty() {
            return;
        }
        let (n, at) = (n.clone(), i.at.clone());
        self.hand(id, move |ui, e| {
            let Event::Played { on } = e else { return };
            let name = if *on { "play" } else { "ended" };
            let events: Vec<_> = n.events.iter().filter(|e| e.name == name).cloned().collect();
            if !events.is_empty() {
                ui.fire(&Rc::new(Node { events, ..Node::clone(&n) }), &at, Press::default());
            }
        });
    }
}

/// What `current:` says each group holds: an object, JSON, or `type=PLA,color=FFFFFF`.
fn held(v: &Value) -> Obj {
    match v {
        Value::Object(o) => o.clone(),
        Value::String(s) => {
            let s = s.trim().trim_start_matches('[').trim_end_matches(']');
            serde_json::from_str::<Obj>(s).unwrap_or_else(|_| s.split(',').filter_map(|p| p.split_once('=')).map(|(k, v)| (k.trim().to_string(), Value::String(v.trim().into()))).collect())
        }
        _ => Obj::new(),
    }
}

/// The choice a group's value names, however it's written; for a `custom` one, any color.
fn takes(g: &PickGroup, choices: &[Choice], now: &str) -> Option<String> {
    let now = now.trim();
    if now.is_empty() {
        return None;
    }
    let alike = |a: &str| a.eq_ignore_ascii_case(now) || (g.swatches && Rgb::of(a).zip(Rgb::of(now)).is_some_and(|(a, b)| a == b));
    choices.iter().find(|c| alike(&c.name()) || alike(&c.label)).map(Choice::name).or_else(|| {
        let own = digits(now);
        (g.custom && hexed(&own)).then_some(own)
    })
}

/// How long letters and wheel turns are gathered before they're sent, ms.
const TYPED: f64 = 120.;
const TURNED: f64 = 100.;

/// A person's hand on a feed, as its action takes it: `click`, `scroll` by `dy`, `type` some `text`, or a
/// `key`. Letters typed one after another go together, and so do the wheel's turns.
fn used(ui: &mut Ui, n: &Rc<Node>, at: &At, id: &str, given: &Obj) {
    let said = |k: &str| given.get(k).map(|v| text(v).into_owned()).unwrap_or_default();
    let figure = |k: &str| given.get(k).and_then(number).unwrap_or(0.);
    let (typed, turned) = (format!("{id}.typed"), format!("{id}.turned"));
    let mut next = given.clone();
    let mut name = |kind: &str| next.insert("kind".into(), kind.into());
    match said("kind").as_str() {
        "text" | "type" => {
            name("type");
            let h = ui.gathered(&typed);
            h.words.push_str(&said("text"));
            h.value = Value::Object(next);
            soon(ui, n, at, id, &typed, TYPED);
        }
        "wheel" | "scroll" => {
            name("scroll");
            let h = ui.gathered(&turned);
            let past = h.value.as_object().cloned().unwrap_or_default();
            for k in ["dx", "dy"] {
                next.insert(k.into(), num(figure(k) + past.get(k).and_then(number).unwrap_or(0.)));
            }
            h.value = Value::Object(next);
            soon(ui, n, at, id, &turned, TURNED);
        }
        "key" => {
            name("key");
            let mods: Vec<String> = given.get("mods").and_then(Value::as_array).into_iter().flatten().map(|m| text(m).into_owned()).collect();
            next.insert("keys".into(), Value::String([mods, vec![said("key")]].concat().join("+")));
            sent(ui, n, at, id);
            hand_over(ui, n, at, next);
        }
        _ => {
            name("click");
            sent(ui, n, at, id);
            hand_over(ui, n, at, next);
        }
    }
}

/// Sends what's gathered under a key once a moment has gone by since the first of it.
fn soon(ui: &mut Ui, n: &Rc<Node>, at: &At, id: &str, key: &str, ms: f64) {
    if !ui.waiting(key) {
        let (n, at, id) = (n.clone(), at.clone(), id.to_string());
        ui.later(key, ms, move |ui| sent(ui, &n, &at, &id));
    }
}

/// Sends what's gathered, in the order it was done as near as it matters: letters, then turns.
fn sent(ui: &mut Ui, n: &Rc<Node>, at: &At, id: &str) {
    for key in [format!("{id}.typed"), format!("{id}.turned")] {
        ui.cancel(&key);
        let h = std::mem::take(ui.gathered(&key));
        if let Value::Object(mut o) = h.value {
            if !h.words.is_empty() {
                o.insert("text".into(), Value::String(h.words));
            }
            hand_over(ui, n, at, o);
        }
    }
}

/// Each goes as it happens, whatever became of the one before.
fn hand_over(ui: &mut Ui, n: &Rc<Node>, at: &At, with: Obj) {
    ui.act(n, at, Press { value: Value::Null, with, then: None });
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::event::Effect;
    use crate::made::{Made, NOW, says};

    fn row(v: &View) -> Row {
        match &v.part {
            Part::Row(r) => r.clone(),
            p => panic!("not a row: {p:?}"),
        }
    }

    fn pick(v: &View) -> Pick {
        match &v.part {
            Part::Pick(p) => p.clone(),
            p => panic!("not a pick: {p:?}"),
        }
    }

    #[test]
    fn words_along_a_feeds_foot_keep_the_houses_room() {
        let mut m = Made::of("feed tool:camera every:8000\n  spacer\n  text \"Saturn idle\"\n");
        assert_eq!(m.at("n3").style.pad, [4., 8., 4., 8.]);
    }

    #[test]
    fn marks_by_name_and_by_flag() {
        let mut m = Made::with("row\n  mark needs:^needsYou running:^running conflict:^conflict\n  text \"a\"\nmark @m\nmark warn\n", json!({ "m": ["running", "done", "nothing"] }));
        let marks = |m: &mut Made| {
            let mut out = vec![];
            crate::made::each(&m.view(), &mut |v| if let Part::Mark { mark, .. } = &v.part { out.push((*mark, v.said.label.clone())) });
            out
        };
        assert_eq!(marks(&mut m), vec![(Mark::Running, "running".into()), (Mark::Done, "done".into()), (Mark::Warn, "warning".into())]);
        assert!(m.faults().is_empty(), "{:?}", m.faults());
        let mut m = Made::with("mark needs:@n running:@r\n", json!({ "n": true, "r": true }));
        assert_eq!(marks(&mut m), vec![(Mark::Needs, "needs you".into()), (Mark::Running, "running".into())]);
        let m = Made::of("col\n  text \"a\"\n  mark wran\n");
        assert_eq!(m.faults(), vec!["\"wran\" isn't a mark: use running, needs, ringing, stop, warn, conflict or done"]);
    }

    #[test]
    fn a_status_line_from_props_and_from_one_object() {
        let rows = json!([
            { "label": "Benchy", "mark": "running", "detail": "printing", "values": ["62%", 1200], "progress": 62, "endsAt": NOW + 60_000., "url": "https://example.com/p" },
            { "label": "Vase", "mark": "", "alert": true, "detail": "jammed", "progress": null }
        ]);
        let mut m = Made::with("col @rows\n  status ^label mark:^mark detail:^detail alert:^alert values:^values progress:^progress max:100 ends:^endsAt href:^url\n", json!({ "rows": rows }));
        let v = m.view();
        let (a, b) = (row(&v.kids[0]), row(&v.kids[1]));
        assert_eq!((a.mark, a.values.clone(), a.progress, a.ends, a.href.as_str()), (Some(Mark::Running), vec!["62%".into(), "1,200".into()], Some(62.), Some(NOW + 60_000.), "https://example.com/p"));
        assert_eq!((b.mark, b.alert, b.progress, b.ends), (None, true, None, None));
        let mut one = Made::with("status @line\n", json!({ "line": { "name": "Alpha", "mark": "needsYou", "detail": "Idle", "progress": 0.25, "values": 4 } }));
        let r = row(&one.view());
        assert_eq!((r.label.as_str(), r.mark, r.detail.as_str(), r.progress, r.values), ("Alpha", Some(Mark::Needs), "Idle", Some(25.), vec!["4".into()]));
    }

    #[test]
    fn cells_under_a_status_line() {
        let mut m = Made::with("status \"Claude\"\n  col ^charts\n    status ^label\nstatus \"Codex\" min:90\n  text \"one\"\n  text \"two\"\n", json!({}));
        let v = m.view();
        assert_eq!((v.kids[0].kids.len(), v.kids[1].kids.len(), row(&v.kids[1]).least), (0, 2, 90.));
    }

    #[test]
    fn a_countdown_goes_by_itself() {
        let mut m = Made::with("row\n  text \"tea\" grow\n  timer left:@left asof:@asOf running:@on\n", json!({ "left": 90_000, "asOf": NOW - 5_000., "on": true }));
        assert_eq!(m.words(), "tea\n1:25");
        assert_eq!(m.saying("1:25").said.label, "1 minute 25 seconds left");
        m.wait(1500.);
        assert_eq!(m.words(), "tea\n1:23");
        m.wait(3_600_000.);
        assert_eq!(m.words(), "tea\n0:00");
        assert_eq!(m.ui.wake(), None);
    }

    #[test]
    fn a_timer_with_no_start_counts_from_when_its_seen() {
        let mut m = Made::with("timer elapsed:@ms running:@on\n", json!({ "ms": 3_599_000, "on": true }));
        assert_eq!(m.words(), "59:59");
        m.wait(1000.);
        assert_eq!(m.words(), "1:00:00");
        // The same again is no new start; paused, it stands.
        m.ui.data("on", json!(false));
        m.wait(5000.);
        assert_eq!(m.words(), "59:59");
        let mut m = Made::with("timer ends:@at\n", json!({ "at": NOW + 5_400_000. }));
        assert_eq!(m.words(), "1:30");
        m.wait(31_000.);
        assert_eq!(m.words(), "1:29");
    }

    #[test]
    fn colors_however_theyre_written() {
        let mut m = Made::with("col\n  swatch 1E5AC8\n  swatch 000000\n  swatch \"#1e5ac8\"\n  swatch teal label:Sea\n  swatch @none\n", json!({ "none": "" }));
        let v = m.view();
        let of = |k: usize| match &v.kids[k].part { Part::Swatch { color, .. } => (color.clone().unwrap_or_default(), v.kids[k].tip.clone().unwrap_or_default()), p => panic!("{p:?}") };
        assert_eq!(of(0), ("#1e5ac8".into(), "#1E5AC8".into()));
        assert_eq!(of(1), ("#000000".into(), "#000000".into()));
        assert_eq!(of(2), ("#1e5ac8".into(), "#1E5AC8".into()));
        assert_eq!(of(3), ("#008080".into(), "Sea".into()));
        assert_eq!(of(4), (String::new(), String::new()));
        assert!(m.faults().is_empty(), "{:?}", m.faults());
        assert_eq!(Made::of("swatch \"nope\"\n").faults().len(), 1);
    }

    const SLOTS: &str = "wrap @cells\n  pick ^label swatch:^swatch title:^title current:^current args:^args !set\n    segmented #type PLA | PETG\n    color #color swatches custom 000000 | FFFFFF | 1E5AC8\n";

    #[test]
    fn a_pick_opens_the_controls_in_it() {
        let cells = json!([
            { "label": "PETG", "swatch": "1E5AC8", "title": "1", "current": { "type": "petg", "color": "1e5ac8" }, "args": { "slot": 1 } },
            { "label": "Empty", "swatch": "", "title": "2", "current": {}, "args": { "slot": 2 } },
            { "label": "PLA", "swatch": "12ab34", "title": "3", "current": { "type": "PLA", "color": "12ab34" }, "args": { "slot": 3 } }
        ]);
        let mut m = Made::with(SLOTS, json!({ "cells": cells }));
        let v = m.view();
        let p = pick(&v.kids[0]);
        assert_eq!((p.label.as_str(), p.swatch.as_deref(), p.title.as_str()), ("PETG", Some("#1e5ac8"), "1"));
        assert_eq!(p.groups.iter().map(|g| (g.key.as_str(), g.now.as_str(), g.swatches, g.custom)).collect::<Vec<_>>(), vec![("type", "PETG", false, false), ("color", "1E5AC8", true, true)]);
        assert_eq!((p.groups[1].choices[2].swatch.as_deref(), p.groups[1].choices[2].value.as_str()), (Some("#1e5ac8"), "1E5AC8"));
        // Nothing in it: no dot, and its first choices.
        let p = pick(&v.kids[1]);
        assert_eq!((p.swatch, p.groups[0].now.as_str(), p.groups[1].now.as_str()), (None, "PLA", "000000"));
        assert_eq!(pick(&v.kids[2]).groups[1].now, "12AB34");
        let id = v.kids[0].id.clone();
        m.commit(&id, json!({ "type": "PLA", "color": "ABCDEF" }));
        assert_eq!(m.calls(), vec![("set".into(), json!({ "slot": 1, "type": "PLA", "color": "ABCDEF" }))]);
        assert!(pick(&m.at(&id)).busy);
        m.answer(Err("Offline"));
        assert_eq!((pick(&m.at(&id)).busy, pick(&m.at(&id)).error.as_str()), (false, "Offline"));
    }

    #[test]
    fn a_pick_takes_its_groups_from_data() {
        let cell = json!([{ "label": "220", "title": "Nozzle", "action": "heat", "args": { "printer": "p1p" }, "current": { "nozzle": "220" }, "groups": [{ "key": "nozzle", "choices": ["Off", "220", { "value": 240, "label": "Hot" }] }, { "key": "none", "choices": [] }] }, { "label": "Pause", "press": true, "action": "pause", "args": {} }, { "label": "26°C", "title": "Chamber", "action": "heat", "args": { "printer": "p1p" }, "groups": [] }]);
        let mut m = Made::with("wrap @cells\n  pick ^label title:^title current:^current args:^args groups:^groups action:^action press:^press\n", json!({ "cells": cell }));
        let v = m.view();
        let p = pick(&v.kids[0]);
        assert_eq!((p.groups.len(), p.groups[0].now.as_str(), p.groups[0].choices[2].label.as_str(), p.swatch.is_none()), (1, "220", "Hot", true));
        m.commit(&v.kids[0].id, json!({ "nozzle": "240" }));
        m.commit(&v.kids[1].id, json!({}));
        // With nothing to choose it's a reading: pressed, it asks nothing.
        m.commit(&v.kids[2].id, json!({}));
        assert_eq!(m.calls(), vec![("heat".into(), json!({ "printer": "p1p", "nozzle": 240 })), ("pause".into(), json!({}))]);
        assert!(pick(&v.kids[1]).press && !pick(&v.kids[2]).press);
    }

    #[test]
    fn a_feed_and_what_lies_on_it() {
        let mut m = Made::with("feed tool:camera args:@camera every:100\n  status @line.label mark:@line.mark\n  col\n    wrap @line.cells\n      pick ^label\n", json!({ "camera": { "printer": "p1p" }, "line": { "label": "", "mark": "", "cells": [{ "label": "PLA" }] } }));
        let v = m.view();
        let Part::Feed(f) = &v.part else { panic!("{:?}", v.part) };
        assert_eq!((f.tool.as_str(), &f.args, f.every, f.inputs), ("camera", &json!({ "printer": "p1p" }), 250, false));
        assert!((f.ratio - 16. / 9.).abs() < 1e-4);
        // The plate keeps its place though it's empty, so the cells stay the band.
        assert_eq!((v.kids.len(), v.kids[0].kids.len(), v.style.paint.fg.as_deref()), (2, 0, Some("#ffffff")));
        // So does one left bare.
        let v = Made::of("feed tool:camera\n  spacer\n  text \"idle\"\n").view();
        assert_eq!((v.kids.len(), v.kids[0].kids.len(), v.kids[0].style.grow), (2, 0, 0.));
        assert_eq!(Made::of("feed every:1000\n").faults().len(), 1);
        assert!(Made::with("feed src:@src\n", json!({ "src": "" })).faults().is_empty());
    }

    #[test]
    fn cells_under_a_picture_pack_as_along_its_foot() {
        let jot = "status @line\nfeed tool:camera args:@camera ratio:@ratio when:@on\nwrap @cells\n  pick ^label\n";
        let data = json!({ "line": { "label": "One" }, "camera": { "printer": "one" }, "ratio": 1.5, "on": true, "cells": [{ "label": "PLA" }, { "label": "PETG" }] });
        for (mut m, gap, x) in [(Made::phone(jot, data.clone()), 4., 10.), (Made::with(jot, data.clone()), 0., 0.)] {
            let cells = m.at("n3");
            assert_eq!((&cells.part, cells.style.pad), (&Part::Flow { dir: Dir::Across, gap, line_gap: 0., align: Align::Center, justify: Justify::Start, wrap: true }, [0., x, 0., x]));
            assert!(cells.kids.iter().all(|k| pick(k).packed && k.style.keep));
            let feed = m.at("n2");
            assert!(feed.kids.is_empty() && matches!(&feed.part, Part::Feed(f) if f.ratio == 1.5), "{feed:?}");
        }
        // Off, there's no picture and no room for one.
        let mut m = Made::with(jot, json!({ "line": { "label": "One" }, "on": false, "cells": [{ "label": "PLA" }] }));
        assert!(!m.there("n2"));
    }

    #[test]
    fn hands_on_a_feed() {
        let mut m = Made::with("feed tool:browser_view args:@input every:2000 ratio:1.6 interactive !browser_input\n", json!({ "input": { "session": "a" } }));
        let hand = |m: &mut Made, v: Value| m.send("n1", Event::Input { value: v });
        hand(&mut m, json!({ "kind": "click", "x": 10, "y": 20, "count": 1 }));
        hand(&mut m, json!({ "kind": "text", "text": "h" }));
        hand(&mut m, json!({ "kind": "text", "text": "i" }));
        assert_eq!(m.calls().len(), 1);
        hand(&mut m, json!({ "kind": "key", "key": "Enter", "mods": ["shift"] }));
        hand(&mut m, json!({ "kind": "wheel", "x": 1, "y": 2, "dx": 0, "dy": 30 }));
        hand(&mut m, json!({ "kind": "wheel", "x": 1, "y": 2, "dx": 0, "dy": 12.5 }));
        m.wait(200.);
        let calls: Vec<Value> = m.calls().into_iter().map(|(name, v)| { assert_eq!(name, "browser_input"); v }).collect();
        assert_eq!(calls, vec![
            json!({ "session": "a", "kind": "click", "x": 10, "y": 20, "count": 1 }),
            json!({ "session": "a", "kind": "type", "text": "hi" }),
            json!({ "session": "a", "kind": "key", "key": "Enter", "mods": ["shift"], "keys": "shift+Enter" }),
            json!({ "session": "a", "kind": "scroll", "x": 1, "y": 2, "dx": 0, "dy": 42.5 }),
        ]);
        // What's typed in it can be a password: no client writes these down.
        assert!(m.asked.iter().all(|e| matches!(e, crate::Effect::Act { private: true, .. })), "{:?}", m.asked);
    }

    #[test]
    fn a_hand_on_a_feed_that_failed_is_said_though_the_next_is_out() {
        let mut m = Made::with("feed tool:view args:@input ratio:1.6 interactive !input\n", json!({ "input": { "session": "a" } }));
        let click = |m: &mut Made| m.send("n1", Event::Input { value: json!({ "kind": "click", "x": 1, "y": 1 }) });
        let error = |m: &mut Made| { let Part::Feed(f) = &m.view().part else { panic!() }; f.error.clone() };
        let call = |e: Vec<crate::Effect>| match e.into_iter().next() { Some(crate::Effect::Act { call, .. }) => call, e => panic!("{e:?}") };
        let first = call(click(&mut m));
        click(&mut m);
        m.ui.settled(&first, Err("The tab closed".into()));
        assert_eq!(error(&mut m), "The tab closed");
    }

    #[test]
    fn a_gallery_counts_from_one() {
        let mut m = Made::with("gallery @ps #at slider\n  image src:^url\ntext \"{#at} of 3\"\n", json!({ "ps": [{ "url": "https://x/1" }, { "url": "https://x/2" }, { "url": "https://x/3" }] }));
        assert_eq!(m.words(), "1 of 3");
        let id = m.view().kids[0].id.clone();
        m.change(&id, json!(2));
        assert_eq!((m.words().as_str(), m.get("at")), ("3 of 3", json!(3)));
        assert!(matches!(m.at(&id).part, Part::Gallery { slider: true, index: 2, .. }));
        assert!(Made::with("gallery @ps\n  image src:^url\n", json!({ "ps": [] })).ui.empty());
    }

    #[test]
    fn a_films_shape_is_its_own() {
        let mut m = Made::of("col\n  video \"Launch\" src:\"https://x/y.mp4\" aspect:[4/3] w:[240px]\n  gallery\n    video \"One\" src:\"https://x/1.mp4\"\n    image src:\"https://x/2.png\"\n");
        let (whole, film) = (m.at("n2.all").style, m.at("n2").style);
        assert_eq!((whole.w, whole.aspect, film.aspect), (Some(Len::Pt(240.)), None, Some(4. / 3.)));
        let kinds: Vec<bool> = m.at("n3").kids.iter().map(|k| matches!(k.part, Part::Video { .. })).collect();
        assert_eq!(kinds, [true, false], "a gallery's is only its picture");
    }

    #[test]
    fn a_gallery_keeps_the_shape_it_says() {
        let ps = json!({ "ps": [{ "url": "https://x/1" }] });
        for said in ["aspect:4/3", "ratio:1.3333334"] {
            let mut m = Made::with(&format!("gallery @ps slider {said}\n  image src:^url\n"), ps.clone());
            let v = m.at("n1");
            assert!(matches!(v.part, Part::Gallery { ratio: Some(r), .. } if (r - 4. / 3.).abs() < 0.001), "{:?}", v.part);
            assert_eq!(v.style.aspect, None, "the frame's, not the whole with what's under it");
        }
        assert!(matches!(Made::with("gallery @ps slider\n  image src:^url\n", ps).at("n1").part, Part::Gallery { ratio: None, .. }));
    }

    #[test]
    fn a_swatch_is_as_big_as_the_words_it_goes_with() {
        let size = |source: &str| if let Part::Swatch { size, .. } = Made::of(source).at("n1").part { size } else { panic!() };
        assert!(size("swatch teal size:lg\n") > size("swatch teal\n"));
    }

    #[test]
    fn a_model_a_video_and_a_widget() {
        let mut m = Made::of("col\n  model src:\"/media/a.stl\" autorotate color:\"1E5AC8\" material:silk\n  video \"Launch\" \"By us\" src:\"https://x/y.mp4\" autoplay loop !play !ended\n  widget src:printers/printer-p1p\n  widget src:browser/preview input:[{\"url\":\"https://example.com\"}]\n  widget src:brain/abc input:@none\n");
        let v = m.view();
        let Part::Model(it) = &v.kids[0].part else { panic!() };
        assert_eq!((it.src.as_str(), it.color.as_deref(), it.material.as_str(), it.spin), ("/media/a.stl", Some("#1e5ac8"), "silk", true));
        let film = &v.kids[1].kids[0];
        assert!(matches!(&film.part, Part::Video { title, again: true, autoplay: true, muted: false, .. } if title == "Launch, By us"));
        let id = film.id.clone();
        assert_eq!((says(&m.at(&format!("{id}.t"))), says(&m.at(&format!("{id}.s")))), ("Launch".into(), "By us".into()), "its words are under it");
        m.send(&id, Event::Played { on: true });
        m.answer(Ok(json!({})));
        m.send(&id, Event::Played { on: false });
        assert_eq!(m.calls().into_iter().map(|c| c.0).collect::<Vec<_>>(), vec!["play", "ended"]);
        let named = |k: usize| match &v.kids[k].part { Part::Widget { app, name, input } => format!("{app} {name} {input}"), p => panic!("{p:?}") };
        assert_eq!((named(2), named(3), named(4)), ("printers printer-p1p {}".into(), "browser preview {\"url\":\"https://example.com\"}".into(), "brain abc {}".into()));
        assert!(m.faults().is_empty(), "{:?}", m.faults());
        m.send(&id, Event::Fault { message: "It didn't load".into(), line: None });
        m.send(&id, Event::Fault { message: "It didn't load".into(), line: None });
        assert_eq!(m.faults(), vec!["It didn't load"]);
        assert!(m.asked.iter().any(|e| matches!(e, Effect::Fault { block, .. } if block == "video")));
        assert_eq!(Made::of("col\n  text \"a\"\n  widget printers\n  model autorotate\n").faults().len(), 2);
    }
}
