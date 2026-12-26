//! A widget's own code as it runs: its logic (a ` ```js ` block by itself), its canvases' scripts, its shaders,
//! and what's made elsewhere from its values (a `live` model, a chart only Vega draws). Each hears what changed
//! before it hears what was done, and what it writes is drawn at once.

use std::collections::{BTreeSet, HashMap};
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::thread;

use jot_blocks::canvas::{Canvas, Colors, Pointer, PointerKind};
use jot_blocks::script::{Logic, Out as Said};
use jot_blocks::shader::Shader;
use jot_blocks::{Clock, Fault};
use jot_runtime::store::clean;
use jot_runtime::tree::Kind;
use jot_runtime::value::{Obj, text, truthy};
use jot_runtime::{At, Expr, Node};
use serde_json::{Value, json};

use crate::color::Tone;
use crate::env::Look;
use crate::event::Effect;
use crate::make::{Build, Drawn, Picture};
use crate::ui::{Drawing, Frame, Op, Press, Then, Ui};
use crate::view::Chart;

/// The name the widget's logic goes by among its scripts; a canvas's is its view's.
pub(crate) const LOGIC: &str = "";

enum Run {
    Logic(Box<Logic>),
    Canvas(Box<Canvas>),
}

impl Run {
    fn state(&mut self, changed: &Value) -> Vec<Said> {
        match self {
            Run::Logic(l) => l.state(changed),
            Run::Canvas(c) => c.state(changed),
        }
    }

    fn action(&mut self, name: &str, event: &Value) -> Vec<Said> {
        match self {
            Run::Logic(l) => l.action(name, event),
            Run::Canvas(c) => c.action(name, event),
        }
    }

    fn hears(&mut self, name: &str) -> bool {
        match self {
            Run::Logic(l) => l.hears(name),
            Run::Canvas(c) => c.hears(name),
        }
    }
}

/// A canvas's script started, what it said, and its first drawing: what for, and in which colors.
struct Begun {
    run: Canvas,
    said: Vec<Said>,
    drawing: Drawing,
    frame: Frame,
    colors: Colors,
}

pub(crate) struct Script {
    /// None while a canvas has no box to draw in yet, and while it's `soon`.
    run: Option<Run>,
    /// A canvas that's being started on a thread of its own.
    soon: Option<Receiver<Begun>>,
    /// What a canvas last drew.
    shown: Vec<Op>,
    source: String,
    /// The blocks it's made of, and the line of it each starts on.
    blocks: Vec<(Rc<Node>, u32)>,
    /// What changed since it last heard.
    news: BTreeSet<String>,
    /// Timers it set while it answered someone: what they write is told to the core, as that person's.
    ours: BTreeSet<i32>,
    /// Moves when a canvas is to be drawn again.
    seq: u32,
    /// The pointer is held down on it.
    down: bool,
    drew: bool,
    wrong: String,
}

impl Script {
    fn new(source: String, blocks: Vec<(Rc<Node>, u32)>, run: Option<Run>) -> Script {
        Script {
            run,
            soon: None,
            shown: vec![],
            source,
            blocks,
            news: BTreeSet::new(),
            ours: BTreeSet::new(),
            seq: 0,
            down: false,
            drew: false,
            wrong: String::new(),
        }
    }
}

/// A shader that's drawn: where the pointer was on it, and the box it was last drawn in.
pub(crate) struct Shade {
    pub shader: Rc<Shader>,
    mouse: (f32, f32),
    size: (f32, f32),
}

/// A `live` model: the values it's made of now, those last sent, and the model each set made.
#[derive(Default)]
pub(crate) struct Live {
    node: Rc<Node>,
    at: At,
    seen: Option<String>,
    sent: Option<String>,
    calling: bool,
    had: HashMap<String, (Value, Value)>,
}

/// A chart Vega draws: what it was last asked for, and the last it drew.
#[derive(Default)]
pub(crate) struct Plot {
    asked: String,
    pub chart: Option<Chart>,
    pub wrong: String,
}

/// How long changed values rest before a `live` model is made of them, and a rough one before it's asked for
/// again, ms.
const REST: f64 = 80.;
const DRAFT: f64 = 300.;
/// How often a widget's scripts may answer one another before the rest waits for the next event.
pub(crate) const ROUNDS: usize = 8;

/// The house's colors by the names a script has for them.
fn colors(l: &Look) -> Colors {
    let plain = [("fg", &l.ink), ("fg-2", &l.ink2), ("fg-3", &l.ink3), ("bg", &l.bg), ("surface", &l.bg), ("surface-2", &l.hover), ("line", &l.hair)];
    let tones = Tone::ALL.into_iter().flat_map(|(name, t)| [(name.to_string(), t.lamp(l)), (format!("{name}-soft"), t.soft(l))]);
    tones.chain(plain.into_iter().map(|(name, c)| (name.to_string(), c.clone()))).collect()
}

fn code(n: &Node) -> String {
    n.fence.as_ref().map(|f| f.source.clone()).unwrap_or_default()
}

/// What went wrong, with its line, as it's read.
fn worded(f: &Fault) -> String {
    f.to_string()
}

impl Ui {
    // ---------------------------------------------------------------- scripts

    /// Its logic as its tree has it: started, or started again once it says something else.
    pub(crate) fn logic(&mut self) {
        let (mut source, mut blocks, mut line) = (String::new(), vec![], 1);
        if let Some(root) = &self.tree.root {
            root.each(&mut |n| {
                if n.kind == "logic" && n.fence.is_some() {
                    if !blocks.is_empty() {
                        source += "\n;\n";
                    }
                    blocks.push((n.clone(), line));
                    let own = code(n);
                    line += own.split('\n').count() as u32 + 1;
                    source += &own;
                }
            });
        }
        if let Some(s) = self.scripts.get_mut(LOGIC).filter(|s| s.source == source) {
            s.blocks = blocks;
            return;
        }
        self.hush(LOGIC);
        self.scripts.remove(LOGIC);
        if source.trim().is_empty() {
            return;
        }
        let (run, said) = Logic::start(&source, &self.whole(), self.own_clock());
        self.scripts.insert(LOGIC.into(), Script::new(source, blocks, Some(Run::Logic(Box::new(run)))));
        self.said(LOGIC, said, false);
    }

    /// The canvases and shaders it draws now: new ones wait for their box, those gone stop.
    pub(crate) fn drawn(&mut self, drawn: Vec<Drawn>) {
        let views: BTreeSet<String> = drawn.iter().map(|d| d.id.clone()).collect();
        self.scripts.retain(|who, _| who == LOGIC || views.contains(who));
        self.shades.retain(|id, _| views.contains(id));
        for d in drawn {
            match d.shader {
                Some(shader) => match self.shades.get_mut(&d.id) {
                    Some(s) => s.shader = shader,
                    None => {
                        self.shades.insert(d.id, Shade { shader, mouse: (0.5, 0.5), size: (0., 0.) });
                    }
                },
                None => {
                    let (source, blocks) = (code(&d.node), vec![(d.node, 1)]);
                    match self.scripts.get_mut(&d.id) {
                        Some(s) if s.source == source => s.blocks = blocks,
                        // Another script is drawn at once. What the one before it drew stays till it has.
                        Some(s) => {
                            *s = Script { seq: s.seq.wrapping_add(1), shown: std::mem::take(&mut s.shown), ..Script::new(source, blocks, None) };
                            self.touch();
                        }
                        None => {
                            self.scripts.insert(d.id, Script::new(source, blocks, None));
                        }
                    }
                }
            }
        }
    }

    /// Every value it holds, as a script reads them.
    fn whole(&self) -> Value {
        Value::Object(self.store.values.iter().map(|(k, v)| (k.clone(), clean(v))).collect())
    }

    /// The time as its scripts read it: this machine's, or the moment it's held at.
    fn own_clock(&self) -> Clock {
        let zone = self.store.zone.clone();
        if !self.still {
            return Clock::local(zone);
        }
        let time = self.time.clone();
        Clock { now: Arc::new(move || f64::from_bits(time.load(Ordering::Relaxed))), zone }
    }

    /// Forgets the timers a script set.
    fn hush(&mut self, who: &str) {
        self.cancel_all(&format!("script {who} "));
    }

    /// A value changed: every script is to hear of it but the one that wrote it.
    pub(crate) fn news(&mut self, id: &str, by: Option<&str>) {
        let top = if self.store.values.contains_key(id) { id } else { id.split('.').next().unwrap_or(id) };
        for (_, s) in self.scripts.iter_mut().filter(|(who, _)| by != Some(who.as_str())) {
            s.news.insert(top.into());
        }
    }

    /// Its scripts hear what changed.
    pub(crate) fn tell_scripts(&mut self) {
        let all: Vec<String> = self.scripts.keys().cloned().collect();
        all.iter().for_each(|who| self.catch_up(who));
    }

    /// A script hears what changed since it last did: one that's still being started, once it has been.
    fn catch_up(&mut self, who: &str) {
        let Some(s) = self.scripts.get_mut(who).filter(|s| s.soon.is_none()) else { return };
        let news = std::mem::take(&mut s.news);
        let Some(run) = s.run.as_mut().filter(|_| !news.is_empty()) else { return };
        // What follows from someone's change here is theirs too.
        let ours = news.iter().any(|id| self.unsent.contains(id));
        let changed: Obj = news.into_iter().map(|id| (id.clone(), clean(self.store.get(&id)))).collect();
        let said = run.state(&Value::Object(changed));
        self.said(who, said, ours);
    }

    /// An action goes to every script with a handler for it, once each has heard what changed before it.
    /// Whether one had.
    pub(crate) fn hear(&mut self, action: &str, value: &Value, item: &Value, node: &str) -> bool {
        let all: Vec<String> = self.scripts.keys().cloned().collect();
        let mut event = json!({ "action": action, "node": node });
        for (k, v) in [("value", value), ("item", item)] {
            if !v.is_null() {
                event[k] = clean(v);
            }
        }
        let mut heard = false;
        for who in &all {
            // One that's still being started may have a handler for it.
            if let Some(begun) = self.scripts.get_mut(who).and_then(|s| s.soon.take()).and_then(|soon| soon.recv().ok()) {
                let frame = begun.frame.clone();
                self.begun(who, begun, &frame);
            }
            self.catch_up(who);
            let Some(run) = self.scripts.get_mut(who).and_then(|s| s.run.as_mut()) else { continue };
            if run.hears(action) {
                heard = true;
                let said = run.action(action, &event);
                self.said(who, said, true);
            }
        }
        heard
    }

    /// A timer a script set is due.
    fn rang(&mut self, who: &str, id: i32) {
        self.catch_up(who);
        let Some(s) = self.scripts.get_mut(who) else { return };
        let ours = s.ours.remove(&id);
        if let Some(Run::Logic(l)) = &mut s.run {
            let said = l.timer(id);
            self.said(who, said, ours);
        }
    }

    /// Does what a script said. What it does for someone (`ours`) is told to the core as what they did; what it
    /// does by itself, every copy of the widget does for itself.
    fn said(&mut self, who: &str, said: Vec<Said>, ours: bool) {
        for s in said {
            match s {
                Said::Set { id, value } => {
                    let now = self.store.read(&id);
                    if *now == value || clean(&now) == value {
                        continue;
                    }
                    self.store.write(&id, value);
                    self.news(&id, Some(who));
                    if ours {
                        self.share(&id);
                    }
                    self.touch();
                }
                Said::Timer { id, ms } => {
                    if ours && let Some(s) = self.scripts.get_mut(who) {
                        s.ours.insert(id);
                    }
                    let name = who.to_string();
                    self.later(&format!("script {who} {id}"), ms, move |ui| ui.rang(&name, id));
                }
                Said::Log(_) => {}
                Said::Draw => {
                    if let Some(s) = self.scripts.get_mut(who) {
                        s.seq = s.seq.wrapping_add(1);
                    }
                    self.touch();
                }
                Said::Fault(f) => self.broke(who, &f),
            }
        }
    }

    /// A script threw: whoever wrote the block it's in hears of it, at its line there.
    fn broke(&mut self, who: &str, f: &Fault) {
        let Some(s) = self.scripts.get_mut(who) else { return };
        s.wrong = worded(f);
        let at = f.line.unwrap_or(0);
        let Some((node, from)) = s.blocks.iter().rev().find(|(_, from)| *from <= at).or(s.blocks.first()).cloned() else { return };
        self.fault(&node, f.line.map(|l| l.saturating_sub(from) + 1), &f.message);
        self.touch();
    }

    // ---------------------------------------------------------------- canvases and shaders

    /// How many times a canvas asked to be drawn again, what went wrong in it, and whether it's drawn anything.
    pub(crate) fn canvas_now(&self, view: &str) -> (u32, &str, bool) {
        self.scripts.get(view).map_or((0, "", false), |s| (s.seq, &s.wrong, s.drew))
    }

    /// A canvas's frame, its script started with the first box it's given.
    pub(crate) fn frame(&mut self, view: &str, f: &Frame) -> Drawing {
        if f.w <= 0. || f.h <= 0. || !self.scripts.contains_key(view) {
            return Drawing::default();
        }
        if self.scripts[view].run.is_none() {
            return self.first(view, f);
        }
        self.catch_up(view);
        let Some(s) = self.scripts.get_mut(view) else { return Drawing::default() };
        let Some(Run::Canvas(c)) = &mut s.run else { return Drawing::default() };
        let (drawing, said) = c.frame(f);
        s.drew |= !drawing.ops.is_empty();
        s.shown.clone_from(&drawing.ops);
        self.said(view, said, false);
        drawing
    }

    /// A canvas's first frame. Starting its script and drawing it takes a phone some 30 ms, so a live widget's
    /// is made on a thread of its own: till it's there, the box keeps what it showed and asks at every frame.
    fn first(&mut self, view: &str, f: &Frame) -> Drawing {
        let begun = match self.scripts.get_mut(view).and_then(|s| s.soon.take()) {
            Some(soon) => match soon.try_recv() {
                Ok(begun) => begun,
                Err(TryRecvError::Empty) => return self.starting(view, soon),
                // There was no thread to be had.
                Err(TryRecvError::Disconnected) => self.start(view, f)(),
            },
            None if self.still => self.start(view, f)(),
            None => {
                let (start, (tell, soon)) = (self.start(view, f), mpsc::channel());
                let _ = thread::Builder::new().name("canvas".into()).spawn(move || {
                    let _ = tell.send(start());
                });
                return self.starting(view, soon);
            }
        };
        self.begun(view, begun, f)
    }

    /// Starts a canvas's script with things as they are now, and draws it once: on any thread.
    fn start(&mut self, view: &str, f: &Frame) -> impl FnOnce() -> Begun + Send + use<> {
        let (state, colors, clock, frame) = (self.whole(), colors(&self.env.look), self.own_clock(), f.clone());
        let source = self.scripts.get_mut(view).map(|s| {
            s.news.clear();
            s.source.clone()
        });
        move || {
            let (mut run, mut said) = Canvas::start(&source.unwrap_or_default(), &state, colors.clone(), clock, frame.w, frame.h);
            let (drawing, more) = run.frame(&frame);
            said.extend(more);
            Begun { run, said, drawing, frame, colors }
        }
    }

    fn starting(&mut self, view: &str, soon: Receiver<Begun>) -> Drawing {
        let Some(s) = self.scripts.get_mut(view) else { return Drawing::default() };
        s.soon = Some(soon);
        Drawing { ops: s.shown.clone(), again: Some(0.) }
    }

    /// A canvas that's been started: what it said is done, and it's drawn again if anything's another by now.
    fn begun(&mut self, view: &str, b: Begun, f: &Frame) -> Drawing {
        let recolored = b.colors != colors(&self.env.look);
        let Some(s) = self.scripts.get_mut(view) else { return Drawing::default() };
        let same = !recolored && s.news.is_empty() && (b.frame.w, b.frame.h, b.frame.scale) == (f.w, f.h, f.scale);
        s.run = Some(Run::Canvas(Box::new(b.run)));
        s.drew |= !b.drawing.ops.is_empty();
        s.shown.clone_from(&b.drawing.ops);
        self.said(view, b.said, false);
        if same {
            return b.drawing;
        }
        self.catch_up(view);
        if recolored {
            self.recolor(view);
        }
        self.frame(view, f)
    }

    /// The pointer on a canvas or a shader, in its box.
    pub(crate) fn pointed(&mut self, view: &str, kind: &str, x: f32, y: f32) {
        if let Some(s) = self.shades.get_mut(view) {
            let (w, h) = s.size;
            if w > 0. && h > 0. && kind != "leave" {
                s.mouse = (x / w, 1. - y / h);
            }
            return;
        }
        self.catch_up(view);
        let Some(s) = self.scripts.get_mut(view) else { return };
        let Some(Run::Canvas(c)) = &mut s.run else { return };
        let kind = match kind {
            "down" => PointerKind::Down,
            "up" => PointerKind::Up,
            "leave" => PointerKind::Leave,
            _ => PointerKind::Move,
        };
        s.down = kind == PointerKind::Down || (s.down && kind == PointerKind::Move);
        let said = c.pointer(&Pointer { kind, x: x.into(), y: y.into(), pressure: if s.down { 0.5 } else { 0. }, buttons: s.down.into() });
        self.said(view, said, true);
    }

    /// The theme changed: its canvases are drawn in the new colors.
    pub(crate) fn recolor_all(&mut self) {
        let all: Vec<String> = self.scripts.keys().cloned().collect();
        all.iter().for_each(|who| self.recolor(who));
    }

    fn recolor(&mut self, who: &str) {
        let colors = colors(&self.env.look);
        let Some(Run::Canvas(c)) = self.scripts.get_mut(who).and_then(|s| s.run.as_mut()) else { return };
        let said = c.colors(colors);
        self.said(who, said, false);
    }

    /// A shader's block, checked and put in Metal's words too, once for what it says.
    pub(crate) fn shade(&self, n: &Node) -> Rc<Result<Rc<Shader>, Fault>> {
        let source = code(n);
        if let Some((_, had)) = self.shaders.borrow().get(&n.key).filter(|(of, _)| *of == source) {
            return had.clone();
        }
        let ids = self.store.ids.iter().filter(|(_, k)| matches!(k, Kind::Number | Kind::Boolean)).map(|(id, _)| id.as_str());
        let made = Rc::new(Shader::build(&source, ids).map(Rc::new));
        self.shaders.borrow_mut().insert(n.key.clone(), (source, made.clone()));
        made
    }

    pub(crate) fn uniforms(&mut self, view: &str, f: &Frame) -> Option<Vec<f32>> {
        let s = self.shades.get_mut(view)?;
        s.size = (f.w, f.h);
        let state = s.shader.fields.iter().map(|id| (id.clone(), self.store.get(id).clone())).collect();
        Some(s.shader.uniforms(f, s.mouse, &Value::Object(state)))
    }

    // ---------------------------------------------------------------- live models

    /// A `live` model as it's drawn now. The first values it's seen with are what its data was made from; others
    /// are sent to its tool once they've rested, one call at a time, the newest next.
    pub(crate) fn live(&mut self, b: Build) {
        let id = b.at.name(&b.node.key);
        let key = b.args.to_string();
        let now = |k: &str| self.store.prop(&b.node, k, &b.at).into_owned();
        let made = (now("src"), now("name"));
        let l = self.lives.entry(id.clone()).or_default();
        (l.node, l.at) = (b.node, b.at);
        if l.seen.is_none() {
            (l.seen, l.sent) = (Some(key.clone()), Some(key.clone()));
            l.had.insert(key, made);
            return;
        }
        if l.seen.as_ref() == Some(&key) {
            return;
        }
        // Made before: shown at once. The tool still hears of it.
        let had = l.had.get(&key).cloned();
        l.seen = Some(key);
        if let Some((src, name)) = had {
            self.make_known(&id, "src", src);
            self.make_known(&id, "name", name);
        }
        let timer = format!("live {id}");
        if !self.waiting(&timer) {
            self.later(&timer, REST, move |ui| ui.make_next(&id));
        }
    }

    /// Writes what a model's tool made where its line reads it: a value of the widget's, its row's, or by its view
    /// when it's bound to neither.
    fn make_known(&mut self, id: &str, prop: &str, v: Value) {
        let Some(l) = self.lives.get(id) else { return };
        let (n, at) = (l.node.clone(), l.at.clone());
        match n.prop(prop) {
            Some(Expr::Data(name)) => self.set(name, v),
            Some(e @ Expr::Field(_)) => {
                let row = Node { value: Some(e.clone()), ..Node::default() };
                if *self.store.held(&row, &at) != v {
                    self.put(&row, &at, v);
                }
            }
            _ => {
                let held = &mut self.hold(id).value;
                if !held.is_object() {
                    *held = json!({});
                }
                held[prop] = v;
            }
        }
    }

    fn make_next(&mut self, id: &str) {
        let Some(l) = self.lives.get_mut(id) else { return };
        let Some(key) = l.seen.clone().filter(|k| !l.calling && l.sent.as_ref() != Some(k)) else { return };
        (l.calling, l.sent) = (true, Some(key.clone()));
        let (n, at, id) = (l.node.clone(), l.at.clone(), id.to_string());
        let then: Then = Rc::new(move |ui, got| ui.made(&id, &key, got));
        self.act(&n, &at, Press { then: Some(then), ..Press::default() });
    }

    /// What a model's tool made of a set of values, or what went wrong.
    fn made(&mut self, id: &str, key: &str, got: Result<&Value, &str>) {
        let Some(l) = self.lives.get_mut(id) else { return };
        l.calling = false;
        let newest = l.seen.as_deref() == Some(key);
        let made = got.ok().map(|v| v.get("structuredContent").filter(|s| s.is_object()).unwrap_or(v)).and_then(Value::as_object).cloned();
        if got.is_ok_and(Value::is_null) {
            // It has nothing to call.
            return;
        }
        let holds = |k: &str| made.as_ref().and_then(|m| m.get(k)).is_some_and(truthy);
        let src = made.as_ref().and_then(|m| m.get("src")).filter(|s| s.as_str().is_some_and(|s| !s.is_empty())).cloned();
        let rough = holds("draft");
        if let Some(m) = &made {
            let name = m.get("name").cloned().unwrap_or_default();
            if let Some(src) = src.clone().filter(|_| !rough) {
                l.had.insert(key.into(), (src, name));
            }
            if newest {
                for k in ["src", "name"] {
                    if let Some(v) = m.get(k) {
                        self.make_known(id, k, v.clone());
                    }
                }
                // A stale answer (values the tool has moved past) says nothing of these.
                if !holds("stale") && (m.contains_key("error") || src.is_some()) {
                    self.make_known(id, "error", m.get("error").map_or_else(|| Value::String(String::new()), |e| Value::String(text(e).into_owned())));
                }
            }
        } else if let (Err(why), true) = (got, newest) {
            self.make_known(id, "error", Value::String(if why.trim().is_empty() { "Build failed".into() } else { why.into() }));
        }
        if rough && newest && src.is_some() {
            // Asked for again, made exactly, once the values have rested; newer ones go first.
            if let Some(l) = self.lives.get_mut(id) {
                l.sent = None;
            }
            let (timer, id) = (format!("live {id}"), id.to_string());
            if !self.waiting(&timer) {
                self.later(&timer, DRAFT, move |ui| ui.make_next(&id));
            }
        } else {
            self.make_next(id);
        }
    }

    // ---------------------------------------------------------------- charts Vega draws

    pub(crate) fn plot(&self, view: &str) -> Option<&Plot> {
        self.plots.get(view)
    }

    /// The charts only Vega draws, as they are now: each asked for once it says something new, or its room
    /// changes; the last stays till the next comes.
    pub(crate) fn pictures(&mut self, all: Vec<Picture>) {
        let views: BTreeSet<&str> = all.iter().map(|p| p.id.as_str()).collect();
        self.plots.retain(|id, _| views.contains(id.as_str()));
        for p in all {
            let Some(w) = self.held(&p.id).size.map(|s| s[2].round()).filter(|w| *w > 0.) else { continue };
            let dark = self.env.look.dark;
            let asks = format!("{w} {} {dark} {}", p.h, p.spec);
            let plot = self.plots.entry(p.id.clone()).or_default();
            if plot.asked == asks {
                continue;
            }
            plot.asked.clone_from(&asks);
            let (id, node) = (p.id.clone(), p.node);
            let then: Then = Rc::new(move |ui, got| {
                let Some(plot) = ui.plots.get_mut(&id).filter(|p| p.asked == asks) else { return };
                let wrong = match got {
                    Ok(v) => {
                        let side = |k: &str| v.get(k).and_then(Value::as_f64).unwrap_or(0.) as f32;
                        plot.chart = v.get("svg").and_then(Value::as_str).map(|svg| Chart::Svg { svg: svg.into(), w: side("w"), h: side("h") });
                        if plot.chart.is_some() { String::new() } else { "the chart drew nothing".into() }
                    }
                    Err(why) => why.to_string(),
                };
                plot.wrong.clone_from(&wrong);
                if !wrong.is_empty() {
                    ui.fault(&node, None, &wrong);
                }
                ui.touch();
            });
            let call = self.call_for(&p.id, then);
            self.effect(Effect::Plot { call, spec: p.spec, dark, w, h: p.h });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::env::Env;
    use crate::event::Event;
    use crate::made::{Made, says};
    use crate::view::Part;

    /// A widget with a script of its own under it.
    fn with(jot: &str, script: &str) -> Made {
        Made::of(&format!("{jot}\n```js\n{script}\n```\n"))
    }

    fn frame(w: f32, h: f32) -> Frame {
        Frame { t: 0., w, h, scale: 2. }
    }

    #[test]
    fn logic_works_values_out() {
        let mut m = with("col\n  input #name\n  text \"{#hello}\"", r#"derive("hello", (s) => s.name ? "Hi " + s.name : "")"#);
        assert_eq!(m.words(), "");
        m.change("n2", json!("Ada"));
        assert_eq!(m.words(), "Hi Ada");
        assert!(m.faults().is_empty(), "{:?}", m.faults());
    }

    #[test]
    fn a_press_its_script_hears_stays_in_it() {
        let mut m = with("col\n  text \"{#n}\"\n  button \"Add\" !add\n  button \"Send\" args:n !send", r#"set("n", 1); on("add", () => set("n", state.n + 1)); on("send", () => set("n", 0))"#);
        m.press("n3");
        m.press("n3");
        assert_eq!((m.get("n"), m.calls().len()), (json!(3), 0));
        // With `args:` it's a tool's, and its script hears that it was pressed.
        m.press("n4");
        assert_eq!((m.get("n"), m.calls()), (json!(0), vec![("send".into(), json!({ "n": 3 }))]));
    }

    #[test]
    fn a_script_keeps_time() {
        let mut m = with("text \"{#n}\"", r#"set("n", 0); every(1000, () => set("n", state.n + 1)); after(2500, () => set("n", 100))"#);
        m.wait(2100.);
        assert_eq!(m.get("n"), json!(2));
        m.wait(500.);
        assert_eq!(m.get("n"), json!(100));
        m.wait(1000.);
        assert_eq!(m.get("n"), json!(101));
    }

    #[test]
    fn what_a_script_writes_of_its_own_isnt_told_as_a_persons() {
        let told = |m: &Made| m.asked.iter().filter(|e| matches!(e, Effect::State { .. })).count();
        let mut m = with("col\n  text \"{#n}\"\n  button \"Go\" !go", r#"set("n", 1); every(1000, () => set("n", state.n + 1)); on("go", () => set("n", 50))"#);
        m.wait(3000.);
        assert_eq!(told(&m), 0);
        m.press("n3");
        m.wait(450.);
        assert_eq!((m.get("n"), told(&m)), (json!(50), 1));
    }

    #[test]
    fn a_script_that_breaks_says_where() {
        let m = with("text \"a\"", "const a = 1\nmissing(a)");
        assert_eq!(m.faults(), vec!["ReferenceError: 'missing' is not defined"]);
        assert!(m.asked.iter().any(|e| matches!(e, Effect::Fault { block, line: Some(2), node_line: 2, .. } if block == "logic")), "{:?}", m.asked);
    }

    #[test]
    fn a_canvas_is_drawn_again_as_what_it_reads_changes() {
        let mut m = Made::of("col\n  slider #n 0..9 =3\n  canvas h:[100px]\n    ```js\n    frame(() => { clear(); for (let i = 0; i < state.n; i++) circle(10 * i, 10, 4, \"accent\") })\n    ```\n");
        let seq = |m: &mut Made| match m.at("n3").part {
            Part::Canvas { seq } => seq,
            p => panic!("{p:?}"),
        };
        let (was, drawn) = (seq(&mut m), m.ui.canvas("n3", frame(200., 100.)));
        let dots = |d: &Drawing| d.ops.iter().filter(|o| matches!(o, jot_blocks::canvas::Op::Fill { ink: jot_blocks::canvas::Ink::Flat(c), .. } if c.as_ref() != "#ffffff")).count();
        assert_eq!((dots(&drawn), drawn.again), (3, Some(0.)));
        m.change("n2", json!(5));
        assert!(seq(&mut m) > was);
        assert_eq!(dots(&m.ui.canvas("n3", frame(200., 100.))), 5);
        assert!(m.faults().is_empty(), "{:?}", m.faults());
    }

    /// A live canvas's drawing, asked for at every frame as a client does, till it `is` so.
    fn until(m: &mut Made, is: impl Fn(&Drawing) -> bool) -> Drawing {
        let from = std::time::Instant::now();
        loop {
            let d = m.ui.canvas("n3", frame(200., 100.));
            if is(&d) {
                return d;
            }
            assert!(d.again.is_some() && from.elapsed().as_secs() < 20, "it isn't coming: {d:?}");
            thread::sleep(std::time::Duration::from_millis(2));
        }
    }

    /// A slider, and as many dots as it says, drawn `by` a still layer or each frame.
    fn dotted(by: &str, r: u32) -> String {
        format!("col\n  slider #n 0..9 =3\n  canvas h:[100px]\n    ```js\n    {by}(() => {{ clear(); for (let i = 0; i < state.n; i++) circle(10 * i, 10, {r}, \"fg\") }})\n    ```\n")
    }

    fn dots(d: &Drawing, color: &str) -> usize {
        d.ops.iter().filter(|o| matches!(o, Op::Fill { ink: jot_blocks::canvas::Ink::Flat(c), .. } if &**c == color)).count()
    }

    #[test]
    fn a_live_canvas_starts_beside_its_widget() {
        let mut m = Made::live(&dotted("still", 4));
        assert_eq!(m.ui.canvas("n3", frame(200., 100.)), Drawing { ops: vec![], again: Some(0.) });
        let d = until(&mut m, |d| !d.ops.is_empty());
        assert_eq!((dots(&d, "#0a0a0a"), d.again), (3, None));
        assert_eq!(m.ui.canvas("n3", frame(200., 100.)), d);
        assert!(m.faults().is_empty(), "{:?}", m.faults());
    }

    #[test]
    fn a_canvas_thats_starting_hears_of_what_happened_meanwhile() {
        for by in ["still", "frame"] {
            let mut m = Made::live(&dotted(by, 4));
            m.ui.canvas("n3", frame(200., 100.));
            m.change("n2", json!(5));
            m.ui.env(Env { look: Look::dark(), ..m.ui.env.clone() });
            m.view();
            let d = until(&mut m, |d| !d.ops.is_empty());
            assert_eq!((dots(&d, "#ededed"), dots(&d, "#0a0a0a")), (5, 0), "{by}");
        }
        // An action it has a handler for is its own, however soon.
        let mut m = Made::live("col\n  button \"Go\" !go\n  canvas\n    ```js\n    on(\"go\", () => set(\"went\", true)); still(() => circle(5, 5, 4, \"fg\"))\n    ```\n");
        m.ui.canvas("n3", frame(200., 100.));
        m.press("n2");
        assert_eq!((m.get("went"), m.calls()), (json!(true), vec![]));
        assert_eq!(dots(&m.ui.canvas("n3", frame(200., 100.)), "#0a0a0a"), 1);
    }

    #[test]
    fn a_canvass_next_script_leaves_its_drawing_there_till_it_has_one() {
        let mut m = Made::live(&dotted("still", 4));
        let was = until(&mut m, |d| !d.ops.is_empty());
        m.ui.load(&crate::made::messages(&dotted("still", 8), &json!({})));
        m.view();
        assert_eq!(m.ui.canvas("n3", frame(200., 100.)), Drawing { ops: was.ops.clone(), again: Some(0.) });
        let now = until(&mut m, |d| {
            assert!(!d.ops.is_empty());
            d.ops != was.ops
        });
        assert_eq!((dots(&now, "#0a0a0a"), now.again), (3, None));
    }

    #[test]
    fn a_canvas_feels_the_pointer() {
        let mut m = Made::of("col\n  text \"{#at}\"\n  canvas\n    ```js\n    pointer((p) => p.type == \"down\" && set(\"at\", `${p.x},${p.y}`))\n    ```\n");
        m.ui.canvas("n3", frame(200., 100.));
        m.send("n3", Event::Pointer { kind: "move".into(), x: 1., y: 2. });
        assert_eq!(m.words(), "–");
        m.send("n3", Event::Pointer { kind: "down".into(), x: 12., y: 30. });
        assert_eq!(m.words(), "12,30");
    }

    #[test]
    fn a_live_model_is_made_once_its_values_rest() {
        let mut m = Made::with("col\n  slider #wide 10..90 =40\n  model live !build args:wide\n", json!({}));
        let built = |m: &Made| m.calls().into_iter().map(|c| c.1).collect::<Vec<_>>();
        // What it's given is made of its first values already.
        m.wait(100.);
        assert!(built(&m).is_empty());
        m.commit("n2", json!(45));
        m.commit("n2", json!(50));
        m.wait(100.);
        assert_eq!(built(&m), vec![json!({ "wide": 50 })]);
        m.answer(Ok(json!({ "src": "/blobs/a", "name": "A" })));
        m.commit("n2", json!(60));
        m.wait(100.);
        assert_eq!(built(&m).last(), Some(&json!({ "wide": 60 })));
        // What it was stays till the next is made, and what's wrong is said on it.
        let model = |m: &mut Made| match m.at("n3").part {
            Part::Model(it) => (it.src, it.busy, it.error),
            p => panic!("{p:?}"),
        };
        assert_eq!(model(&mut m), ("/blobs/a".into(), true, String::new()));
        m.answer(Err("The wall is too thin"));
        assert_eq!(model(&mut m), ("/blobs/a".into(), false, "The wall is too thin".into()));
        assert!(m.faults().is_empty(), "{:?}", m.faults());
        assert!(says(&m.at("n2")).is_empty());
    }
}
