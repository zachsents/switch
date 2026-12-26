//! One widget as a client holds it: its compiled Jot, its data and what's been done in it. The client
//! draws `view`, tells it what happened (`event`, `settled`, `answered`, `tick`), does what it asks
//! (`Effect`), and draws again when `rev` has moved.

use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use jot_runtime::store::clean;
use jot_runtime::value::{Obj, blank};
use jot_blocks::Fault as Wrong;
use jot_blocks::shader::Shader;
use jot_runtime::{At, Node, Store, Tree};
use serde::Serialize;
use serde_json::Value;

use crate::code::{Live, Plot, ROUNDS, Script, Shade};
use crate::env::Env;
use crate::event::{Effect, Event};
use crate::make::{self, Cx, Fault, Out};
use crate::view::View;

/// What the widget says of itself to what holds it (Jot's `meta`): drawn nowhere.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Meta {
    pub title: String,
    /// Width over height it asks for in a window of its own.
    pub ratio: Option<f32>,
    /// What it shows in a window of its own fills it (a document, a diff), rather than being as tall as it is.
    pub fills: bool,
}

/// A canvas's drawing, and what it's drawn for.
pub use jot_blocks::canvas::{Base, Drawing, Family, Frame, Ink, Op};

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

/// What goes with a call: the values its line names, the row it's in, and the widget's state, which one
/// that's `private` keeps.
#[derive(Clone)]
struct Told {
    args: Value,
    item: Value,
    state: Value,
    private: bool,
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
/// How long what may still come (rows a script fetches together) has before it's said to be missing, ms.
const GRACE: f64 = 2500.;

/// What drawing it asks for once its scripts have settled.
#[derive(Default)]
struct After {
    keen: BTreeSet<String>,
    faults: Vec<Fault>,
    late: Vec<Fault>,
    pictures: Vec<make::Picture>,
}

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
    pub(crate) shuts: HashMap<String, Then>,
    held: HashMap<String, Held>,
    pub(crate) busy: HashMap<String, Busy>,
    calls: HashMap<String, Call>,
    /// What was done with an element while its call was out, in order: sent once that's back.
    next: HashMap<String, VecDeque<(Rc<Node>, At, Press)>>,
    timers: Vec<Timer>,
    /// When what's drawn next changes by itself (a countdown's second).
    due: Option<f64>,
    /// `#id`s changed here that the core hasn't been told of.
    pub(crate) unsent: BTreeSet<String>,
    /// Its own code as it runs (`code.rs`), and whether its tree is another since its logic was read from it.
    pub(crate) scripts: BTreeMap<String, Script>,
    pub(crate) shades: HashMap<String, Shade>,
    pub(crate) shaders: RefCell<HashMap<String, (String, Built)>>,
    pub(crate) lives: HashMap<String, Live>,
    pub(crate) plots: HashMap<String, Plot>,
    fresh: bool,
    out: Vec<Effect>,
    /// Elements whose `focus:` holds, and whether anyone has used the widget (it takes the keyboard
    /// from no one before that).
    keen: BTreeSet<String>,
    used: bool,
    /// Blocks and components said to be wrong already, and those the agent is fixing.
    faults: BTreeSet<(String, String)>,
    fixing: BTreeSet<String>,
    /// What's missing but may still come, and since when.
    late: HashMap<(String, String), f64>,
    n: u64,
    pub(crate) now: f64,
    /// The same (its bits), for its scripts to read.
    pub(crate) time: Arc<AtomicU64>,
    pub(crate) still: bool,
}

/// A shader's block as it was checked.
type Built = Rc<Result<Rc<Shader>, Wrong>>;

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
            shuts: HashMap::new(),
            held: HashMap::new(),
            busy: HashMap::new(),
            calls: HashMap::new(),
            next: HashMap::new(),
            timers: vec![],
            due: None,
            unsent: BTreeSet::new(),
            scripts: BTreeMap::new(),
            shades: HashMap::new(),
            shaders: RefCell::default(),
            lives: HashMap::new(),
            plots: HashMap::new(),
            fresh: false,
            out: vec![],
            keen: BTreeSet::new(),
            used: false,
            faults: BTreeSet::new(),
            fixing: BTreeSet::new(),
            late: HashMap::new(),
            n: 0,
            now: system(),
            time: Arc::default(),
            still: false,
            env,
        };
        ui.store.zone = ui.env.time_zone();
        ui
    }

    /// The same, at a moment that moves only as it's told (`tick`): a picture that comes out the same.
    pub fn at(env: Env, now: f64) -> Ui {
        let mut ui = Ui { still: true, ..Ui::new(env) };
        ui.set_clock(now);
        ui
    }

    fn clock(&mut self) {
        if !self.still {
            self.set_clock(system());
        }
    }

    fn set_clock(&mut self, now: f64) {
        self.now = now;
        self.time.store(now.to_bits(), Ordering::Relaxed);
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
        if tree.root != self.tree.root {
            self.fresh = true;
            self.mended(&tree);
        }
        if asked || self.fresh || !changed.is_empty() {
            self.touch();
        }
        changed.iter().for_each(|id| self.news(id, None));
        self.tree = tree;
        self.after()
    }

    /// Its blocks aren't all what they were: what was wrong with one that reads otherwise now may go wrong anew.
    fn mended(&mut self, tree: &Tree) {
        if self.faults.is_empty() && self.fixing.is_empty() {
            return;
        }
        let all = |root: &Option<Rc<Node>>| {
            let mut out: HashMap<String, Rc<Node>> = HashMap::new();
            if let Some(root) = root {
                root.each(&mut |n| {
                    out.insert(n.key.clone(), n.clone());
                });
            }
            out
        };
        let (was, now) = (all(&self.tree.root), all(&tree.root));
        self.faults.retain(|(node, _)| was.get(node) == now.get(node));
        self.fixing.retain(|node| was.get(node) == now.get(node));
    }

    /// Its data changed at the source: the value at a path (`/rows`), or all of it at `/`.
    pub fn data(&mut self, path: &str, value: Value) -> Vec<Effect> {
        self.clock();
        let path = path.trim_matches('/');
        let names: Vec<String> = match &value {
            Value::Object(o) if path.is_empty() => o.keys().cloned().collect(),
            _ => vec![path.split('/').next().unwrap_or(path).into()],
        };
        self.store.data(path, value);
        names.iter().for_each(|id| self.news(id, None));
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
                    self.news(&id, None);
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
            let recolored = env.look != self.env.look;
            self.env = env;
            self.store.zone = self.env.time_zone();
            if recolored {
                self.recolor_all();
            }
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

    /// The document it's about, for a client that has a reader to show it in: all its data, when that names
    /// the `doc` and the `tools` it's read with (`content`, and what else can be done in it). In a window of
    /// its own that's what it shows; anywhere else, what its Jot draws.
    pub fn document(&self) -> Option<Value> {
        let has = |name: &str| !blank(&self.store.read(name));
        (has("doc") && has("tools.content")).then(|| clean(&Value::Object(self.store.values.clone())))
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
                Ok(v) => ("done", answered(v).clone()),
                Err(e) => ("failed", Value::String(e.into())),
            };
            if !c.action.is_empty() {
                self.hear(&format!("{}.{how}", c.action), &value, &c.item, &c.name);
            }
            if let Some(then) = c.then {
                then(self, said);
            }
            if let Some((n, at, press)) = (!self.pending(&c.name)).then(|| self.next.get_mut(&c.name)?.pop_front()).flatten() {
                self.act(&n, &at, press);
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
        if !self.out.is_empty() || self.stale {
            return Some(self.now);
        }
        self.timers.iter().map(|t| t.at).chain(self.due).reduce(f64::min)
    }

    pub fn tick(&mut self, now: f64) -> Vec<Effect> {
        self.set_clock(now);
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

    /// What a Canvas shows now, for a frame of its own.
    pub fn canvas(&mut self, view: &str, frame: Frame) -> Drawing {
        self.clock();
        match self.painters.get(view).cloned() {
            Some(paint) => paint(self, &frame),
            // With no widget in it, it's the samples that are drawn.
            None if self.tree.root.is_none() => crate::sample::drawing(&frame),
            None => self.frame(view, &frame),
        }
    }

    /// The shader's uniform buffer, whole, as its struct lays it out.
    pub fn shader(&mut self, view: &str, frame: Frame) -> Vec<f32> {
        self.uniforms(view, &frame).unwrap_or_else(|| vec![frame.w * frame.scale, frame.h * frame.scale, 0.5, 0.5, frame.t as f32, 0., 0., 0.])
    }
}

/// What a tool answered, out of the result a client was handed whole.
pub(crate) fn answered(got: &Value) -> &Value {
    got.get("structuredContent").filter(|s| s.is_object()).unwrap_or(got)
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

    /// What's kept by a name while it gathers: nothing's drawn again for it.
    pub(crate) fn gathered(&mut self, key: &str) -> &mut Held {
        self.held.entry(key.into()).or_default()
    }

    /// Runs once, `ms` from now; asked again under the same key, only the last does.
    pub(crate) fn later(&mut self, key: &str, ms: f64, run: impl Fn(&mut Ui) + 'static) {
        self.cancel(key);
        self.timers.push(Timer { at: self.now + ms, key: key.into(), run: Rc::new(run) });
    }

    pub(crate) fn waiting(&self, key: &str) -> bool {
        self.timers.iter().any(|t| t.key == key)
    }

    pub(crate) fn cancel(&mut self, key: &str) {
        self.timers.retain(|t| t.key != key);
    }

    pub(crate) fn cancel_all(&mut self, prefix: &str) {
        self.timers.retain(|t| !t.key.starts_with(prefix));
    }

    /// A person changed a top value: drawn at once, heard by its scripts, told to the core once it rests.
    pub(crate) fn changed(&mut self, id: &str) {
        self.news(id, None);
        self.share(id);
        self.touch();
    }

    /// The core is to be told of a top value, once it rests.
    pub(crate) fn share(&mut self, id: &str) {
        let top = if self.store.values.contains_key(id) { id } else { id.split('.').next().unwrap_or(id) };
        self.unsent.insert(top.into());
        self.later("state", REST, |ui| ui.tell());
    }

    /// Tells the core: the widget's own values, and in an agent's view its data too, which nothing else keeps. An
    /// extension's data is its tools' to change.
    fn tell(&mut self) {
        let ids = std::mem::take(&mut self.unsent);
        let values: Obj = ids.into_iter().filter(|id| self.env.agent || self.tree.owns(id)).collect::<Vec<_>>().into_iter().map(|id| {
            let v = clean(self.store.get(&id));
            self.store.told(&id);
            (id, v)
        }).collect();
        if !values.is_empty() && !make::private(self) {
            self.effect(Effect::State { values: Value::Object(values) });
        }
    }

    pub(crate) fn set(&mut self, id: &str, v: Value) {
        if *self.store.read(id) != v {
            make::recall(self, id.split('.').next().unwrap_or(id));
            self.store.write(id, v);
            self.changed(id);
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
                make::recall(self, &top);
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
        } else if let Some(e) = error {
            // Another of its calls is out (a feed's next press): what this one said is still said.
            self.busy.entry(name.into()).or_default().error = if e.is_empty() { "failed".into() } else { e.clone() };
        }
    }

    /// An element is used: its `?before` asks the agent first (refused, nothing happens), it opens what
    /// it opens, then its actions are called, one call at a time.
    pub(crate) fn fire(&mut self, n: &Rc<Node>, at: &At, press: Press) {
        let name = at.name(&n.key);
        if self.pending(&name) {
            if !press.value.is_null() && !n.before() {
                let waits = self.next.entry(name).or_default();
                // Of a control's own values only the last matters; what was moved, or taken out, each does.
                if !press.value.is_object() {
                    waits.retain(|(_, _, p)| p.value.is_object());
                }
                waits.push_back((n.clone(), at.clone(), press));
            }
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
                let told = self.told(n, at, &press.with);
                self.send(&at.name(&n.key), &action, true, &press.value, told, Some(after));
            }
            None => self.act(n, at, press),
        }
    }

    /// What it opens, and its `!actions`; with none, what follows them follows at once. One a script of the
    /// widget's hears stays in the widget, unless its line has `args:` for someone else.
    pub(crate) fn act(&mut self, n: &Rc<Node>, at: &At, press: Press) {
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
        let own = n.prop("args").is_none() && n.prop("action").is_none();
        // As things were when it was pressed: a script that hears it may change them.
        let told = self.told(n, at, &with);
        let mut sent = false;
        for action in names {
            if !(self.hear(&action, &value, &told.item, &n.key) && own) {
                self.send(&at.name(&n.key), &action, false, &value, told.clone(), then.take());
                sent = true;
            }
        }
        if let Some(then) = then.filter(|_| !sent) {
            then(self, Ok(&Value::Null));
        }
    }

    /// What goes with a call of an element's, as things are now.
    fn told(&self, n: &Rc<Node>, at: &At, with: &Obj) -> Told {
        let mut args = self.store.args(n, at).unwrap_or_default();
        args.extend(with.clone());
        let own = make::private(self);
        // What's typed into a live feed can be anything, a password too.
        let private = own || n.kind == "feed";
        Told { args: Value::Object(args), item: self.item(at), state: if own { Value::Object(Obj::new()) } else { self.store.told_state() }, private }
    }

    /// Asks the client for a call; the element is marked with the first until it's settled.
    fn send(&mut self, name: &str, action: &str, ask: bool, value: &Value, told: Told, then: Option<Then>) {
        let Told { args, item, state, private } = told;
        let call = self.name_call();
        if !self.pending(name) {
            self.busy.insert(name.into(), Busy { call: Some(call.clone()), error: String::new() });
        }
        self.calls.insert(call.clone(), Call { name: name.into(), action: action.into(), item: item.clone(), then });
        let (view, action, value) = (name.to_string(), action.to_string(), clean(value));
        self.effect(if ask { Effect::Ask { call, view, action, args, value, item, state, private } } else { Effect::Act { call, view, action, args, value, item, state, private } });
        self.touch();
    }

    /// A call of the widget's own, marked on no element: `then` hears how it went.
    pub(crate) fn call_for(&mut self, name: &str, then: Then) -> String {
        let call = self.name_call();
        self.calls.insert(call.clone(), Call { name: name.into(), action: String::new(), item: Value::Null, then: Some(then) });
        call
    }

    /// Something of a node's went wrong as it ran: whoever wrote it hears, once.
    pub(crate) fn fault(&mut self, n: &Node, line: Option<u32>, message: &str) {
        self.report(Fault { block: n.kind.clone(), node: n.key.clone(), line, node_line: n.line(), message: message.into() });
    }

    fn report(&mut self, f: Fault) {
        if self.faults.insert((f.node.clone(), f.message.clone())) {
            self.effect(Effect::Fault { block: f.block, node: f.node, line: f.line, node_line: f.node_line, message: f.message });
        }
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

    fn after(&mut self) -> Vec<Effect> {
        self.build();
        std::mem::take(&mut self.out)
    }

    /// Its tree as things are now: drawn, its scripts told what changed, and drawn again for what they wrote.
    fn build(&mut self) {
        let mut last = None;
        for _ in 0..ROUNDS {
            last = self.draw().or(last);
            if std::mem::take(&mut self.fresh) {
                self.logic();
            }
            self.tell_scripts();
            if !self.stale {
                break;
            }
        }
        let Some(After { keen, faults, late, pictures }) = self.draw().or(last) else { return };
        faults.into_iter().for_each(|f| self.report(f));
        self.overdue(late);
        self.pictures(pictures);
        if self.used {
            for view in keen.difference(&self.keen).cloned().collect::<Vec<_>>() {
                self.effect(Effect::Focus { view });
            }
        }
        self.keen = keen;
    }

    /// What's missing but may still come is wrong only once it hasn't.
    fn overdue(&mut self, late: Vec<Fault>) {
        let name = |f: &Fault| (f.node.clone(), f.message.clone());
        let now: BTreeSet<_> = late.iter().map(name).collect();
        self.late.retain(|f, _| now.contains(f));
        for f in late {
            let since = *self.late.entry(name(&f)).or_insert(self.now);
            let left = GRACE - (self.now - since);
            if left <= 0. {
                self.report(f);
            } else {
                self.later(&format!("late {}", f.node), left, |ui| ui.touch());
            }
        }
    }

    /// Draws it, when something changed since it was last.
    fn draw(&mut self) -> Option<After> {
        if !self.stale {
            return None;
        }
        self.stale = false;
        let root = self.tree.root.clone()?;
        self.store.sort(&root);
        // What a component starts its `#id` at is written as it's first drawn, and what reads it drawn again.
        for _ in 0..4 {
            let mut cx = Cx::new(self);
            let view = cx.root(&root);
            let Out { hands, painters, due, seeds, keen, faults, late, wrote, seen, builds, drawn, pictures, shuts, soon, shows } = cx.out;
            let fresh: Vec<_> = seeds.into_iter().filter(|(id, _)| self.store.unsaid(id)).collect();
            let again = !fresh.is_empty() || !soon.is_empty();
            for (id, v) in fresh {
                self.store.seed(&id, v);
                self.news(&id, None);
            }
            soon.into_iter().for_each(|f| f(self));
            if again {
                continue;
            }
            // What was done just now is in it.
            self.stale = false;
            self.empty = view.is_none() || !shows;
            let view = view.unwrap_or_else(|| View::down("root", 0., vec![]));
            if *self.view != view {
                self.view = Rc::new(view);
            }
            (self.hands, self.painters, self.shuts, self.due) = (hands, painters, shuts, due);
            for (id, words, seq) in wrote {
                let h = self.held.entry(id).or_default();
                (h.words, h.seq) = (words, seq);
            }
            for (id, key) in seen {
                let now = self.now;
                let h = self.held.entry(id).or_default();
                (h.at, h.n) = (Some(key), now);
            }
            self.drawn(drawn);
            builds.into_iter().for_each(|b| self.live(b));
            return Some(After { keen, faults, late, pictures });
        }
        None
    }
}
