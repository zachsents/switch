//! One widget as a client holds it: its compiled Jot, its data and what's been done in it. The client
//! draws `view`, tells it what happened (`event`, `settled`, `answered`, `tick`), does what it asks
//! (`Effect`), and draws again when `rev` has moved.

use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap};
use std::rc::Rc;

use jot_runtime::store::clean;
use jot_runtime::value::{Obj, blank};
use jot_runtime::{At, Node, Store, Tree};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::make::{self, Cx, Out};
use crate::env::Env;
use crate::event::{Effect, Event};
use crate::view::{TextAlign, View};

/// What the widget says of itself to what holds it (Jot's `meta`): drawn nowhere.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Meta {
    pub title: String,
    /// Width over height it asks for in a window of its own.
    pub ratio: Option<f32>,
    /// Its root fills its window (a document, a diff), rather than being as tall as it is.
    pub fills: bool,
}

/// What a Canvas or a Shader is drawn for: how long it's run (seconds), its box in points, and the
/// pixels in one.
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Frame {
    pub t: f64,
    pub w: f32,
    pub h: f32,
    pub scale: f32,
}

/// A canvas's drawing: its ops, back to front, in points from its box's top left, every shape and
/// stroke an outline to fill. `again`: ms until its next frame (0: the next one the screen has); none,
/// it's still.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Drawing {
    pub ops: Vec<Op>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub again: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Op {
    /// An outline, filled where it winds (non-zero). `d` is its steps in a row: 0 x y moves, 1 x y a
    /// line, 2 x1 y1 x2 y2 x y a curve, 3 closes.
    Fill { d: Vec<f32>, ink: Ink, #[serde(skip_serializing_if = "Option::is_none")] alpha: Option<f32> },
    /// A line of words at (0, 0) of `m`, as `[a, b, c, d, e, f]` (x' = a x + c y + e): `align` says
    /// which part of it is at x 0, `base` at y 0. `width` stretches it to be just that wide.
    Text {
        t: String,
        size: f32,
        weight: u16,
        family: Family,
        align: TextAlign,
        base: Base,
        #[serde(skip_serializing_if = "Option::is_none")]
        width: Option<f32>,
        m: [f32; 6],
        ink: Ink,
        #[serde(skip_serializing_if = "Option::is_none")]
        alpha: Option<f32>,
    },
}

/// A color, or colors over a distance: stops are 0 to 1, and `m` takes the gradient's own points to
/// the canvas's.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Ink {
    Flat(String),
    Linear { linear: [f32; 4], stops: Vec<(f32, String)>, m: [f32; 6] },
    /// From a circle (`fx`, `fy`, `fr`) out to another: `[cx, cy, r, fx, fy, fr]`.
    Radial { radial: [f32; 6], stops: Vec<(f32, String)>, m: [f32; 6] },
    /// Round a point, clockwise from an angle in radians: `[cx, cy, angle]`.
    Conic { conic: [f32; 3], stops: Vec<(f32, String)>, m: [f32; 6] },
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Family {
    #[default]
    Sans,
    Serif,
    Mono,
    Rounded,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Base {
    #[default]
    Middle,
    Alphabetic,
    Top,
    Bottom,
}

/// What a view answers an event with.
pub(crate) type Hand = Rc<dyn Fn(&mut Ui, &Event)>;
/// What a component of the house's draws in its Canvas.
pub(crate) type Painter = Rc<dyn Fn(&Ui, &Frame) -> Drawing>;
/// What follows a call, once it's settled: what the tool answered, or what it said went wrong.
pub(crate) type Then = Rc<dyn Fn(&mut Ui, Result<&Value, &str>)>;

/// What's been done with a view that its Jot keeps nowhere: whether it's open, words typed to find
/// something, the one that's lit, a value bound to nothing.
#[derive(Clone, Debug, Default)]
pub(crate) struct Held {
    pub open: bool,
    pub words: String,
    pub at: Option<String>,
    pub n: f64,
    pub value: Value,
    /// Its box, from the widget's top left, once it's told.
    pub size: Option<[f32; 4]>,
    /// How many times its words were set here: a field takes them as this moves.
    pub seq: u32,
}

/// An element whose call is out, or went wrong.
#[derive(Clone, Debug, Default)]
pub(crate) struct Busy {
    pub call: Option<String>,
    pub error: String,
}

struct Call {
    /// The element it's marked on.
    name: String,
    action: String,
    /// The row it was in, for what hears how it ended.
    item: Value,
    then: Option<Then>,
}

/// A press on its way: what it carries, what goes over its `args:`, and what follows.
#[derive(Clone, Default)]
pub(crate) struct Press {
    pub value: Value,
    pub with: Obj,
    pub then: Option<Then>,
}

struct Timer {
    at: f64,
    key: String,
    run: Rc<dyn Fn(&mut Ui)>,
}

/// How long state rests before the core is told of it, ms.
const REST: f64 = 400.;

pub struct Ui {
    pub(crate) env: Env,
    pub(crate) tree: Tree,
    pub(crate) store: Store,
    view: Rc<View>,
    rev: u64,
    stale: bool,
    empty: bool,
    hands: HashMap<String, Vec<Hand>>,
    painters: HashMap<String, Painter>,
    held: HashMap<String, Held>,
    pub(crate) busy: HashMap<String, Busy>,
    calls: HashMap<String, Call>,
    timers: Vec<Timer>,
    /// When what's drawn next changes by itself (a countdown's second).
    due: Option<f64>,
    /// `#id`s changed here that the core hasn't been told of.
    unsent: BTreeSet<String>,
    out: Vec<Effect>,
    /// Elements whose `focus:` holds, and whether anyone has used the widget (it takes the keyboard
    /// from no one before that).
    keen: BTreeSet<String>,
    used: bool,
    /// Blocks and components said to be wrong already, and those the agent is fixing.
    faults: BTreeSet<(String, String)>,
    fixing: BTreeSet<String>,
    n: u64,
    pub(crate) now: f64,
    still: bool,
}

impl Ui {
    pub fn new(env: Env) -> Ui {
        let mut ui = Ui {
            tree: Tree::default(),
            store: Store::default(),
            view: Rc::new(View::down("root", 0., vec![])),
            rev: 0,
            stale: false,
            empty: true,
            hands: HashMap::new(),
            painters: HashMap::new(),
            held: HashMap::new(),
            busy: HashMap::new(),
            calls: HashMap::new(),
            timers: vec![],
            due: None,
            unsent: BTreeSet::new(),
            out: vec![],
            keen: BTreeSet::new(),
            used: false,
            faults: BTreeSet::new(),
            fixing: BTreeSet::new(),
            n: 0,
            now: system(),
            still: false,
            env,
        };
        ui.store.zone = ui.env.time_zone();
        ui
    }

    /// The same, at a moment that moves only as it's told (`tick`): a picture that comes out the same.
    pub fn at(env: Env, now: f64) -> Ui {
        Ui { now, still: true, ..Ui::new(env) }
    }

    fn clock(&mut self) {
        if !self.still {
            self.now = system();
        }
    }

    /// The widget as the core sends it: its messages, in order (`createSurface` with its components and
    /// data, `updateDataModel`). Loaded again as it's refreshed, it keeps what was done in it, and
    /// `rev` moves only if something in it changed.
    pub fn load(&mut self, messages: &Value) -> Vec<Effect> {
        self.clock();
        let tree = Tree::read(messages);
        let changed = self.store.load(&tree, &self.unsent);
        // What waits for the agent, as the core has it: asks of this copy's own keep what follows them.
        let asks: HashMap<&str, &str> = tree.asks.iter().filter_map(|a| Some((a["view"].as_str()?, a["call"].as_str()?))).collect();
        let was = self.busy.len();
        self.busy.retain(|name, b| b.call.as_ref().is_none_or(|c| self.calls.contains_key(c) || asks.contains_key(name.as_str())));
        let mut asked = was != self.busy.len();
        for (name, call) in asks {
            if !self.busy.contains_key(name) {
                self.busy.insert(name.into(), Busy { call: Some(call.into()), error: String::new() });
                asked = true;
            }
        }
        if asked || !changed.is_empty() || tree.root != self.tree.root {
            self.touch();
        }
        self.tree = tree;
        self.after()
    }

    /// Its data changed at the source: the value at a path (`/rows`), or all of it at `/`.
    pub fn data(&mut self, path: &str, value: Value) -> Vec<Effect> {
        self.clock();
        self.store.data(path, value);
        self.touch();
        self.after()
    }

    /// `#id`s changed in another place it's shown.
    pub fn state(&mut self, values: Value) -> Vec<Effect> {
        self.clock();
        if let Value::Object(o) = values {
            for (id, v) in o {
                self.unsent.remove(&id);
                if *self.store.get(&id) != v {
                    self.store.write(&id, v);
                    self.touch();
                }
                self.store.told(&id);
            }
        }
        self.after()
    }

    /// The window, the theme, the room it has: what it's drawn with now.
    pub fn env(&mut self, env: Env) {
        if env != self.env {
            self.env = env;
            self.store.zone = self.env.time_zone();
            self.touch();
        }
    }

    /// What to draw now. The same tree (the same `Rc`) until something changes it.
    pub fn view(&mut self) -> Rc<View> {
        self.clock();
        self.build();
        self.view.clone()
    }

    /// Moves when `view` would be another tree.
    pub fn rev(&self) -> u64 {
        self.rev
    }

    /// Whether there's nothing in it to show (an empty state in a column): what holds it hides it.
    pub fn empty(&mut self) -> bool {
        self.build();
        self.empty
    }

    pub fn meta(&self) -> Meta {
        make::meta(self)
    }

    pub fn event(&mut self, view: &str, event: Event) -> Vec<Effect> {
        self.clock();
        if matches!(event, Event::Press { .. } | Event::Key { .. } | Event::Change { .. } | Event::Commit { .. } | Event::Choose { .. }) {
            self.used = true;
        }
        if let Some(hands) = self.hands.get(view).cloned() {
            for h in hands {
                h(self, &event);
            }
        }
        self.after()
    }

    /// How an `Effect::Act` went: what the tool answered, or what it said went wrong.
    pub fn settled(&mut self, call: &str, got: Result<Value, String>) -> Vec<Effect> {
        self.clock();
        if let Some(c) = self.calls.remove(call) {
            self.free(&c.name, call, got.as_ref().err());
            let said = got.as_ref().map_err(String::as_str);
            let (how, value) = match said {
                Ok(v) => ("done", v.clone()),
                Err(e) => ("failed", Value::String(e.into())),
            };
            self.hear(&format!("{}.{how}", c.action), &value, &c.item, &c.name);
            if let Some(then) = c.then {
                then(self, said);
            }
            self.touch();
        }
        self.after()
    }

    /// What the agent said to an `Effect::Ask`, this copy's or another's (nothing, when it isn't this
    /// widget's). `why`: a few words beside a no.
    pub fn answered(&mut self, call: &str, yes: bool, why: &str) -> Vec<Effect> {
        self.clock();
        let known = self.calls.remove(call);
        let name = known.as_ref().map(|c| c.name.clone()).or_else(|| self.busy.iter().find(|(_, b)| b.call.as_deref() == Some(call)).map(|(n, _)| n.clone()));
        if let Some(name) = name {
            let said = why.to_string();
            self.free(&name, call, (!yes && !why.is_empty()).then_some(&said));
            if let Some(then) = known.and_then(|c| c.then) {
                then(self, if yes { Ok(&Value::Bool(true)) } else { Err(why) });
            }
            self.touch();
        }
        self.after()
    }

    /// Whether the agent is fixing the block an `Effect::Fault` named: it's drawn quietly meanwhile,
    /// not with what went wrong.
    pub fn fixing(&mut self, node: &str, on: bool) {
        if if on { self.fixing.insert(node.into()) } else { self.fixing.remove(node) } {
            self.touch();
        }
    }

    pub(crate) fn is_fixing(&self, node: &str) -> bool {
        self.fixing.contains(node)
    }

    /// When it next wants a `tick` (ms since 1970): a countdown's next second, a script's timer.
    pub fn wake(&self) -> Option<f64> {
        if !self.out.is_empty() {
            return Some(self.now);
        }
        self.timers.iter().map(|t| t.at).chain(self.due).reduce(f64::min)
    }

    pub fn tick(&mut self, now: f64) -> Vec<Effect> {
        self.now = now;
        let (due, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut self.timers).into_iter().partition(|t| t.at <= now);
        self.timers = rest;
        for t in due {
            (t.run)(self);
        }
        if self.due.is_some_and(|d| d <= now) {
            self.touch();
        }
        self.after()
    }

    pub fn canvas(&mut self, view: &str, frame: Frame) -> Drawing {
        if let Some(paint) = self.painters.get(view).cloned() {
            return paint(self, &frame);
        }
        crate::sample::drawing(&frame)
    }

    /// The shader's uniform buffer, whole, as its struct lays it out.
    pub fn shader(&mut self, _view: &str, frame: Frame) -> Vec<f32> {
        vec![frame.w * frame.scale, frame.h * frame.scale, 0.5, 0.5, frame.t as f32, 0., 0., 0.]
    }
}

fn system() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0., |d| d.as_millis() as f64)
}

// ---------------------------------------------------------------- what the parts do with it

impl Ui {
    /// Something drawn changed.
    pub(crate) fn touch(&mut self) {
        if !self.stale {
            self.stale = true;
            self.rev += 1;
        }
    }

    pub(crate) fn effect(&mut self, e: Effect) {
        self.out.push(e);
    }

    pub(crate) fn held(&self, view: &str) -> &Held {
        static NONE: std::sync::OnceLock<Held> = std::sync::OnceLock::new();
        self.held.get(view).unwrap_or_else(|| NONE.get_or_init(Held::default))
    }

    pub(crate) fn hold(&mut self, view: &str) -> &mut Held {
        self.touch();
        self.held.entry(view.into()).or_default()
    }

    /// Where a view is, told by the client: nothing's drawn again for it.
    pub(crate) fn boxed(&mut self, view: &str, at: [f32; 4]) {
        self.held.entry(view.into()).or_default().size = Some(at);
    }

    /// What a person typed in a field, so it isn't handed back to them.
    pub(crate) fn typed(&mut self, view: &str, words: &str) {
        self.held.entry(view.into()).or_default().words = words.into();
    }

    /// Runs once, `ms` from now; asked again under the same key, only the last does.
    pub(crate) fn later(&mut self, key: &str, ms: f64, run: impl Fn(&mut Ui) + 'static) {
        self.cancel(key);
        self.timers.push(Timer { at: self.now + ms, key: key.into(), run: Rc::new(run) });
    }

    pub(crate) fn cancel(&mut self, key: &str) {
        self.timers.retain(|t| t.key != key);
    }

    /// A person (or a script answering one) changed a top value: drawn at once, told to the core once
    /// it rests.
    pub(crate) fn changed(&mut self, id: &str) {
        self.unsent.insert(id.into());
        self.later("state", REST, |ui| ui.tell());
        self.touch();
    }

    fn tell(&mut self) {
        let ids = std::mem::take(&mut self.unsent);
        let values: Obj = ids.into_iter().map(|id| {
            let v = clean(self.store.get(&id));
            self.store.told(&id);
            (id, v)
        }).collect();
        if !values.is_empty() {
            self.effect(Effect::State { values: Value::Object(values) });
        }
    }

    pub(crate) fn set(&mut self, id: &str, v: Value) {
        if *self.store.read(id) != v {
            self.store.write(id, v);
            self.changed(id.split('.').next().unwrap_or(id));
        }
    }

    /// What a control holds: where its Jot says; bound to nothing, what was done here, else what it was given.
    pub(crate) fn value<'a>(&'a self, n: &'a Node, at: &'a At) -> Cow<'a, Value> {
        let here = &self.held(&at.name(&n.key)).value;
        if self.store.target(n, at).is_some() || here.is_null() { self.store.held(n, at) } else { Cow::Borrowed(here) }
    }

    pub(crate) fn put(&mut self, n: &Node, at: &At, v: Value) {
        match self.store.target(n, at) {
            Some(top) => {
                self.store.put(n, at, v);
                self.changed(&top);
            }
            None => self.hold(&at.name(&n.key)).value = v,
        }
    }

    /// Whether an element's call is out.
    pub(crate) fn pending(&self, name: &str) -> bool {
        self.busy.get(name).is_some_and(|b| b.call.is_some())
    }

    /// What its last call said went wrong.
    pub(crate) fn error(&self, name: &str) -> &str {
        self.busy.get(name).map_or("", |b| &b.error)
    }

    fn free(&mut self, name: &str, call: &str, error: Option<&String>) {
        if self.busy.get(name).is_some_and(|b| b.call.as_deref() == Some(call)) {
            match error {
                Some(e) => self.busy.insert(name.into(), Busy { call: None, error: if e.is_empty() { "failed".into() } else { e.clone() } }),
                None => self.busy.remove(name),
            };
        }
    }

    /// An element is used: its `?before` asks the agent first (refused, nothing happens), it opens what
    /// it opens, then its actions are called, one call at a time.
    pub(crate) fn fire(&mut self, n: &Rc<Node>, at: &At, press: Press) {
        let name = at.name(&n.key);
        if self.pending(&name) {
            return;
        }
        match n.events.iter().find(|e| e.before).map(|e| e.name.clone()) {
            Some(action) => {
                let after: Then = {
                    let (n, at, press, action) = (n.clone(), at.clone(), press.clone(), action.clone());
                    Rc::new(move |ui, got| match got {
                        Ok(_) => {
                            ui.hear(&action, &press.value, &ui.item(&at), &n.key);
                            ui.act(&n, &at, press.clone());
                        }
                        // Refused: nothing it does is done, and what follows it hears why.
                        Err(why) => {
                            if let Some(then) = &press.then {
                                then(ui, Err(why));
                            }
                        }
                    })
                };
                self.send(n, at, &action, true, &press.value, &press.with, Some(after));
            }
            None => self.act(n, at, press),
        }
    }

    /// What it opens, and its `!actions`; with none, what follows them follows at once.
    fn act(&mut self, n: &Rc<Node>, at: &At, press: Press) {
        if n.prop("open").is_some() {
            let widget = self.store.said(n, "open", at);
            if !widget.is_empty() {
                let input = Value::Object(self.store.args(n, at).unwrap_or_default());
                self.effect(Effect::Widget { widget, input });
            }
        }
        let mut names: Vec<String> = n.events.iter().filter(|e| !e.before).map(|e| e.name.clone()).collect();
        if names.is_empty() {
            names.extend(Some(self.store.said(n, "action", at).trim().to_string()).filter(|a| !a.is_empty()));
        }
        let Press { value, with, mut then } = press;
        if names.is_empty() {
            if let Some(then) = then {
                then(self, Ok(&Value::Null));
            }
            return;
        }
        for action in names {
            self.hear(&action, &value, &self.item(at), &n.key);
            self.send(n, at, &action, false, &value, &with, then.take());
        }
    }

    /// Asks the client for a call; the element is marked with the first until it's settled.
    #[allow(clippy::too_many_arguments)]
    fn send(&mut self, n: &Rc<Node>, at: &At, action: &str, ask: bool, value: &Value, with: &Obj, then: Option<Then>) {
        let name = at.name(&n.key);
        let mut args = self.store.args(n, at).unwrap_or_default();
        args.extend(with.clone());
        let call = self.name_call();
        let item = self.item(at);
        let (args, state) = (Value::Object(args), self.store.told_state());
        if !self.pending(&name) {
            self.busy.insert(name.clone(), Busy { call: Some(call.clone()), error: String::new() });
        }
        self.calls.insert(call.clone(), Call { name: name.clone(), action: action.into(), item: item.clone(), then });
        let (view, action, value) = (name, action.to_string(), clean(value));
        self.effect(if ask { Effect::Ask { call, view, action, args, value, item, state } } else { Effect::Act { call, view, action, args, value, item, state } });
        self.touch();
    }

    /// A name no other call has, on any device.
    pub(crate) fn name_call(&mut self) -> String {
        self.n += 1;
        format!("{}.{}", self.env.me, self.n)
    }

    /// The row an element is in, as the outside knows it.
    fn item(&self, at: &At) -> Value {
        if at.is_row() { clean(self.store.row(at)) } else { Value::Null }
    }

    /// A script hears an action (`on("save", …)`), and how its call went.
    fn hear(&mut self, _action: &str, _value: &Value, _item: &Value, _node: &str) {}

    /// Presses what an element is for: what it copies, opens and flips, and its actions.
    pub(crate) fn copy(&mut self, n: &Node, at: &At) {
        let v = self.store.prop(n, "copy", at).into_owned();
        let words = match &v {
            Value::String(s) => self.store.fill(s, at, false),
            Value::Array(a) => a.iter().map(|x| self.store.shown(x, "")).collect::<Vec<_>>().join("\n"),
            v => self.store.shown(v, ""),
        };
        self.effect(Effect::Copy { text: words });
        self.say("Copied", false);
    }

    pub(crate) fn open(&mut self, href: &str) {
        if let Some(href) = jot_runtime::inline::safe(href).filter(|h| !blank(&Value::String(h.clone()))) {
            self.effect(Effect::Open { href });
        }
    }

    pub(crate) fn say(&mut self, words: &str, now: bool) {
        self.effect(Effect::Say { text: words.into(), now });
    }

    /// A `live` model as it's drawn: built again once what it's built from has rested.
    fn live(&mut self, _b: make::Build) {}

    fn after(&mut self) -> Vec<Effect> {
        self.build();
        std::mem::take(&mut self.out)
    }

    fn build(&mut self) {
        if !self.stale {
            return;
        }
        let Some(root) = self.tree.root.clone() else {
            self.stale = false;
            return;
        };
        self.store.sort(&root);
        // What a component starts its `#id` at is written as it's first drawn, and what reads it drawn again.
        for _ in 0..4 {
            let mut cx = Cx::new(self);
            let view = cx.root(&root);
            let Out { hands, painters, due, seeds, keen, faults, wrote, builds, shows } = cx.out;
            let fresh: Vec<_> = seeds.into_iter().filter(|(id, _)| blank(self.store.get(id))).collect();
            let again = !fresh.is_empty();
            for (id, v) in fresh {
                self.store.seed(&id, v);
            }
            if again {
                continue;
            }
            self.empty = view.is_none() || !shows;
            let view = view.unwrap_or_else(|| View::down("root", 0., vec![]));
            if *self.view != view {
                self.view = Rc::new(view);
            }
            (self.hands, self.painters, self.due) = (hands, painters, due);
            for (id, words, seq) in wrote {
                let h = self.held.entry(id).or_default();
                (h.words, h.seq) = (words, seq);
            }
            for b in builds {
                self.live(b);
            }
            for f in faults {
                if self.faults.insert((f.node.clone(), f.message.clone())) {
                    self.effect(Effect::Fault { block: f.block, node: f.node, line: f.line, node_line: f.node_line, message: f.message });
                }
            }
            if self.used {
                for view in keen.difference(&self.keen).cloned().collect::<Vec<_>>() {
                    self.effect(Effect::Focus { view });
                }
            }
            self.keen = keen;
            break;
        }
        self.stale = false;
    }
}
