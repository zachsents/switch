//! One widget written in Jot, where it's shown: its `Ui`, what it asks of the app, its clock, and what
//! only this window knows of it (what has the keyboard, where a scroll is, what's being dragged).

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::{Rc, Weak};
use std::time::Duration;

use gpui::{App, Bounds, Context, FocusHandle, Hsla, InteractiveElement, IntoElement, KeyContext, ParentElement, Pixels, Point, Render, ScrollHandle, Styled, Subscription, Task, Window, canvas, deferred, div, point, px};
use serde_json::{Value, json};
use switch_ui::look::{Look, SANS, u};
use switch_view::env::{self, Env, Form, Keys, Spot};
use switch_view::event::{Effect, Event, Phase};
use switch_view::view::{Axis, Field, Part, View};
use switch_view::Ui;

use super::draw::{self, Pen};
use super::hands::{self, Pressed};
use super::{keys, on};
use crate::net::Net;
use crate::widgets::host::{Host, MADE, Source, urlencode};
use crate::widgets::palette;

/// A press held on a view, on its way to being a drag.
#[derive(Clone, Debug)]
pub struct Drag {
    pub id: String,
    pub axis: Axis,
    pub start: Point<Pixels>,
    pub at: Point<Pixels>,
    pub when: std::time::Instant,
    /// Points a second.
    pub speed: (f32, f32),
    /// Past the 3 points a drag starts at.
    pub going: bool,
    pub mods: Vec<String>,
}

/// An item being moved by hand among its list's, or to another of its group.
#[derive(Clone, Debug)]
pub struct Sorting {
    pub item: String,
    pub view: String,
    pub from: String,
    pub group: String,
    pub start: Point<Pixels>,
    pub at: Point<Pixels>,
    /// The item's box as it was picked up.
    pub was: Bounds<Pixels>,
    pub going: bool,
    pub over: Option<Drop>,
}

/// Where an item would drop: the list under the pointer and the place in it (as it is without the
/// item), or the item there it would go in.
#[derive(Clone, Debug, PartialEq)]
pub struct Drop {
    pub list: String,
    pub index: usize,
    pub into: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Lasso {
    pub id: String,
    pub start: Point<Pixels>,
    pub at: Point<Pixels>,
    pub add: bool,
    pub going: bool,
    pub touched: Vec<String>,
}

/// An item's box, in its list, in the order drawn.
#[derive(Clone, Debug)]
pub struct Item {
    pub list: String,
    pub item: String,
    pub at: Bounds<Pixels>,
}

#[derive(Clone, Debug)]
pub struct List {
    pub id: String,
    pub axis: Axis,
    pub group: String,
    /// An item of it takes others in.
    pub nest: bool,
    pub at: Bounds<Pixels>,
}

/// What a widget's drawing reads and writes as it's laid out and painted, when its holder can't be.
#[derive(Default)]
pub struct Shared {
    pub boxes: RefCell<HashMap<String, Bounds<Pixels>>>,
    pub focus: RefCell<HashMap<String, FocusHandle>>,
    pub scrolls: RefCell<HashMap<String, ScrollHandle>>,
    /// What a view was last told of its box or its scroll.
    pub told: RefCell<HashMap<String, [f32; 6]>>,
    pub items: RefCell<Vec<Item>>,
    pub lists: RefCell<Vec<List>>,
    pub drag: RefCell<Option<Drag>>,
    pub sorting: RefCell<Option<Sorting>>,
    pub lasso: RefCell<Option<Lasso>>,
    /// The press that's over was a drag or a hold: its click is nothing.
    pub spent: Cell<bool>,
    /// The view whose list is open (a menu's, a select's): it has every key till it's shut.
    pub menu: RefCell<Option<String>>,
    /// A view about to be brought into sight, whose box is asked for (`*`: every one's).
    pub seek: RefCell<Option<String>>,
    /// The widgets in it, by the view each is in.
    pub nested: RefCell<HashMap<String, Held>>,
    /// The widget's own box in the window.
    pub at: Cell<Bounds<Pixels>>,
    /// It's in another's drawing, which hears the keyboard first and passes it in.
    pub inside: Cell<bool>,
    /// The window it's drawn in.
    pub window: Cell<Option<gpui::AnyWindowHandle>>,
    /// Held by the frame that draws it: once it's gone, so is the widget from its window.
    pub alive: RefCell<Weak<()>>,
}

impl Shared {
    pub fn drawn(&self) -> bool {
        self.alive.borrow().upgrade().is_some()
    }

    /// A view's own focus, made the first time.
    pub fn focus_of(&self, id: &str, cx: &mut App) -> FocusHandle {
        self.focus.borrow_mut().entry(id.to_string()).or_insert_with(|| cx.focus_handle()).clone()
    }

    pub fn scroll_of(&self, id: &str) -> ScrollHandle {
        self.scrolls.borrow_mut().entry(id.to_string()).or_default().clone()
    }

    pub fn box_of(&self, id: &str) -> Option<Bounds<Pixels>> {
        self.boxes.borrow().get(id).copied()
    }

    /// Whether anything is held: the holder then hears the pointer wherever it goes.
    fn holds(&self) -> bool {
        self.drag.borrow().is_some() || self.sorting.borrow().is_some() || self.lasso.borrow().is_some()
    }
}

/// The key context each widget's drawing has, its own name the value: what has the focus says which it's in.
const WIDGET: &str = "JotWidget";

/// A copy of a widget, by its key, kept by the place that draws it.
pub type Held = Option<(String, gpui::Entity<Holder>)>;

pub struct Holder {
    pub ui: Ui,
    env: Env,
    source: Source,
    /// Its surface's key, as its host holds it.
    key: String,
    spot: Spot,
    /// How many widgets it's inside.
    depth: u8,
    /// How many pixels a point of it was when it was last drawn, for what's measured outside a drawing.
    zoom: f32,
    pub shared: Rc<Shared>,
    /// What it asked for that waits until it's drawn: the keyboard, a view brought into sight, words said.
    waiting: Vec<Effect>,
    wake: Option<(f64, Task<()>)>,
    /// When it was last drawn.
    seen: f64,
    focused: Option<String>,
    empty: bool,
    /// Drawn in place of what its `Ui` says (the pictures').
    #[cfg(feature = "shot")]
    pub fixed: Option<Rc<View>>,
    _keys: Subscription,
}

fn hex(c: Hsla) -> String {
    let c = gpui::Rgba::from(c);
    let b = |v: f32| (v.clamp(0., 1.) * 255.).round() as u8;
    format!("#{:02x}{:02x}{:02x}", b(c.r), b(c.g), b(c.b))
}

fn look_of(l: &Look) -> env::Look {
    env::Look {
        dark: l.dark,
        bg: hex(l.bg),
        hover: hex(l.hover),
        ink: hex(l.ink),
        ink2: hex(l.ink2),
        ink3: hex(l.ink3),
        hair: hex(l.line2),
        section: hex(l.line_section),
        strong: hex(l.line1),
        go: hex(l.go),
        needs: hex(l.yellow),
        running: hex(l.orange),
        danger: hex(l.red),
        series: (1..=8).filter_map(|i| palette::series(l, i)).map(hex).collect(),
        steps: (1..=5).map(|i| hex(palette::scale(l, i))).collect(),
    }
}

/// What a refusal said: its content's words.
fn said_wrong(answer: &Value) -> String {
    let words: Vec<&str> = answer.get("content").and_then(Value::as_array).into_iter().flatten().filter_map(|c| c.get("text")?.as_str()).collect();
    if words.is_empty() { "Didn't go through".into() } else { words.join("\n") }
}

/// How long something done waits, at most, to be sent with what's done right after it, in ms.
const MOMENT: f64 = 500.;

impl Holder {
    pub fn new(key: &str, source: Source, spot: Spot, depth: u8, cx: &mut Context<Self>) -> Self {
        let l = Look::get(cx);
        let env = Env {
            me: uuid::Uuid::new_v4().to_string(),
            look: look_of(&l),
            form: Form::Desk,
            keys: if cfg!(target_os = "macos") { Keys::Mac } else { Keys::Other },
            spot,
            width: None,
            agent: source.app == MADE,
            still: crate::smooth::reduce_motion(),
            zone: String::new(),
        };
        let me = cx.weak_entity();
        // Before any action or view in the window has a key, so what a widget names is its own.
        let keys = cx.intercept_keystrokes(move |e, window, cx| {
            let took = me.update(cx, |h, cx| !h.shared.inside.get() && h.keystroke(e, window, cx)).unwrap_or(false);
            if took {
                cx.stop_propagation();
            }
        });
        // The copy goes: what it held a moment to send together goes first.
        cx.on_release(|h, cx| {
            for e in h.ui.tick(crate::time::now_ms() + MOMENT) {
                h.keep(&e, cx);
                if let (Some((route, body)), Some(net)) = (h.call(&e), cx.try_global::<Net>()) {
                    drop(net.http("POST", route, Some(body.to_string().into_bytes())));
                }
            }
        })
        .detach();
        Holder {
            ui: Ui::new(env.clone()),
            env,
            source,
            key: key.into(),
            spot,
            depth,
            zoom: 1.,
            shared: Rc::default(),
            waiting: vec![],
            wake: None,
            seen: 0.,
            focused: None,
            empty: false,
            #[cfg(feature = "shot")]
            fixed: None,
            _keys: keys,
        }
    }

    pub fn view(&mut self) -> Rc<View> {
        #[cfg(feature = "shot")]
        if let Some(v) = &self.fixed {
            return v.clone();
        }
        self.ui.view()
    }

    /// Its messages, the first time or again.
    pub fn load(&mut self, messages: &Value, source: &Source, cx: &mut Context<Self>) {
        self.source = source.clone();
        self.change(cx, |ui| ui.load(messages));
    }

    /// Something done to its `Ui`: what it asks for is done, and it's drawn again if it changed.
    pub fn change(&mut self, cx: &mut Context<Self>, f: impl FnOnce(&mut Ui) -> Vec<Effect>) {
        let was = self.ui.rev();
        let effects = f(&mut self.ui);
        for e in effects {
            self.act(e, cx);
        }
        self.after(was, cx);
        let empty = self.ui.empty();
        if empty != self.empty {
            self.empty = empty;
            // What holds it shows it or hides it.
            cx.defer(|cx| Host::entity(cx).update(cx, |_, cx| cx.notify()));
        }
    }

    /// Something was asked of its `Ui`: what's due is done, its next tick set, and it's drawn again if
    /// it isn't what it was at `rev`.
    fn after(&mut self, rev: u64, cx: &mut Context<Self>) {
        self.clock(cx);
        if self.ui.rev() != rev {
            cx.notify();
        }
    }

    /// A frame of a canvas or a shader may have started a timer or changed the tree. Asked as it's
    /// painted, when nothing can be drawn again yet: it's looked at once the frame is done.
    fn painted(&self, rev: u64, wake: Option<f64>, cx: &mut Context<Self>) {
        if self.ui.rev() == rev && self.ui.wake() == wake {
            return;
        }
        let me = cx.weak_entity();
        cx.defer(move |cx| drop(me.update(cx, |h, cx| h.after(rev, cx))));
    }

    pub fn event(&mut self, view: &str, event: Event, cx: &mut Context<Self>) {
        #[cfg(feature = "shot")]
        eprintln!("jot {}{view}: {event:?}", if self.key.ends_with("#beside") { "beside " } else { "" });
        self.change(cx, |ui| ui.event(view, event));
    }

    /// What the agent said to something it was asked.
    pub fn answered(&mut self, call: &str, yes: bool, why: &str, cx: &mut Context<Self>) {
        self.change(cx, |ui| ui.answered(call, yes, why));
    }

    /// `#id`s changed in another copy.
    pub fn stated(&mut self, values: &Value, by: &str, cx: &mut Context<Self>) {
        if by != self.env.me {
            self.change(cx, |ui| ui.state(values.clone()));
        }
    }

    pub fn meta(&self) -> switch_view::ui::Meta {
        self.ui.meta()
    }

    /// Whether a live picture is in it.
    pub fn has_feed(&mut self) -> bool {
        let mut any = false;
        keys::each(&self.view(), &mut |v| any |= matches!(v.part, Part::Feed(_)));
        any
    }

    pub fn canvas(&mut self, view: &str, frame: switch_view::ui::Frame, cx: &mut Context<Self>) -> switch_view::ui::Drawing {
        #[cfg(feature = "shot")]
        if self.fixed.is_some() {
            return switch_view::sample::drawing(&frame);
        }
        let was = (self.ui.rev(), self.ui.wake());
        let drawn = self.ui.canvas(view, frame);
        self.painted(was.0, was.1, cx);
        drawn
    }

    pub fn shader(&mut self, view: &str, frame: switch_view::ui::Frame, cx: &mut Context<Self>) -> Vec<f32> {
        let was = (self.ui.rev(), self.ui.wake());
        let values = self.ui.shader(view, frame);
        self.painted(was.0, was.1, cx);
        values
    }

    pub fn is_empty(&self) -> bool {
        self.empty
    }

    /// Which widget it is, to the core.
    fn widget(&self) -> Value {
        let mut w = json!({ "app": self.source.app, "name": self.source.name });
        if let Some(i) = &self.source.input {
            w["input"] = i.clone();
        }
        if let Some(p) = &self.source.placement {
            w["placement"] = json!(p);
        }
        w
    }

    /// A POST to the core, `then` told what it answered or what it refused with.
    fn post(&self, route: String, body: Value, cx: &mut Context<Self>, then: impl FnOnce(&mut Self, Result<Value, String>, &mut Context<Self>) + 'static) {
        let Some(net) = cx.try_global::<Net>() else { return };
        let job = net.http("POST", route, Some(body.to_string().into_bytes()));
        cx.spawn(async move |this, cx| {
            let got = match job.await {
                Ok(Ok(a)) => {
                    let said = serde_json::from_slice::<Value>(&a.body).unwrap_or(Value::Null);
                    if a.ok() && said.get("isError").and_then(Value::as_bool) != Some(true) { Ok(said) } else { Err(said_wrong(&said)) }
                }
                _ => Err("Can't reach the core".into()),
            };
            this.update(cx, |h, cx| then(h, got, cx)).ok();
        })
        .detach();
    }

    /// Where something done in it goes on the core, and with what.
    fn call(&self, e: &Effect) -> Option<(String, Value)> {
        let brain = |tool: &str, call: &str| format!("/widgets/{MADE}/{tool}?id={}", urlencode(call));
        Some(match e {
            Effect::Act { call, action, args, .. } if !self.env.agent => {
                (format!("/widgets/{}/{action}?id={}", self.source.app, urlencode(call)), if args.is_null() { json!({}) } else { args.clone() })
            }
            Effect::Act { call, view, action, args, value, item, state, .. } | Effect::Ask { call, view, action, args, value, item, state, .. } => {
                let tool = if matches!(e, Effect::Ask { .. }) { "widget_ask" } else { "widget_act" };
                (brain(tool, call), json!({ "widget": self.widget(), "call": call, "view": view, "action": action, "args": args, "value": value, "item": item, "state": state }))
            }
            Effect::State { values } => (format!("/widgets/{MADE}/widget_state"), json!({ "widget": self.widget(), "values": values, "by": self.env.me })),
            _ => return None,
        })
    }

    /// What was done in it goes into the messages the next copy of it starts from.
    fn keep(&self, e: &Effect, cx: &mut App) {
        let (key, e) = (self.key.clone(), e.clone());
        if matches!(e, Effect::State { .. } | Effect::Ask { .. }) {
            cx.defer(move |cx| {
                Host::entity(cx).update(cx, |host, _| {
                    host.since(&key, |m| match &e {
                        Effect::State { values } => switch_view::sent::state(m, values),
                        Effect::Ask { view, call, .. } => switch_view::sent::asked(m, view, call),
                        _ => {}
                    });
                });
            });
        }
    }

    fn act(&mut self, e: Effect, cx: &mut Context<Self>) {
        #[cfg(feature = "shot")]
        eprintln!("jot asks: {e:?}");
        self.keep(&e, cx);
        let called = self.call(&e);
        match e {
            Effect::Act { call, .. } => {
                let Some((route, body)) = called else { return };
                self.post(route, body, cx, move |h, got, cx| h.change(cx, |ui| ui.settled(&call, got)));
            }
            Effect::Ask { call, .. } => {
                let Some((route, body)) = called else { return };
                self.post(route, body, cx, move |h, got, cx| {
                    // Asked: the agent's word comes on the stream. Not asked: that's its answer.
                    if let Err(e) = got {
                        let (key, id) = (h.key.clone(), call.clone());
                        cx.defer(move |cx| Host::entity(cx).update(cx, |host, _| host.since(&key, |m| switch_view::sent::answered(m, &id))));
                        h.change(cx, |ui| ui.settled(&call, Err(e)));
                    }
                });
            }
            Effect::Plot { call, spec, dark, w, h } => {
                let body = json!({ "spec": spec, "dark": dark, "w": w, "h": h });
                self.post(format!("/widgets/{MADE}/widget_plot"), body, cx, move |h, got, cx| h.change(cx, |ui| ui.settled(&call, got)));
            }
            Effect::Fault { block, node, line, node_line, message } => {
                let body = json!({ "widget": self.widget(), "block": block, "node": node, "line": line, "nodeLine": node_line, "message": message });
                self.post(format!("/widgets/{MADE}/widget_fault"), body, cx, move |h, got, cx| {
                    let fixing = got.ok().and_then(|a| a.get("fixing")?.as_bool()).unwrap_or(false);
                    h.change(cx, |ui| {
                        ui.fixing(&node, fixing);
                        vec![]
                    });
                });
            }
            Effect::State { .. } => {
                let Some((route, body)) = called else { return };
                self.post(route, body, cx, |_, _, _| {});
            }
            Effect::Widget { widget, input } => {
                let (app, name) = widget.split_once('/').map(|(a, n)| (a.to_string(), n.to_string())).unwrap_or((self.source.app.clone(), widget.clone()));
                let input = Some(input).filter(Value::is_object);
                cx.defer(move |cx| crate::widgets::window::open(crate::widgets::window::View { app, name, input }, cx).detach());
            }
            Effect::Copy { text } => crate::platform::watch::copy_text(cx, text),
            Effect::Reveal { ref view } => {
                *self.shared.seek.borrow_mut() = Some(view.clone());
                self.waiting.push(e);
                cx.notify();
            }
            Effect::Open { .. } | Effect::Focus { .. } | Effect::Say { .. } | Effect::End { .. } => {
                self.waiting.push(e);
                cx.notify();
            }
        }
    }

    /// What waited for a window: done once this frame is up, so a view that's new in it is there.
    fn attend(&mut self, window: &mut Window) {
        for e in std::mem::take(&mut self.waiting) {
            let shared = self.shared.clone();
            window.on_next_frame(move |window, cx| match e {
                Effect::Open { href } => on::open(&href, window, cx),
                Effect::Say { text, now } => {
                    use ui_sdk::foundation::platform::{AnnouncePriority, announce_with};
                    announce_with(&text, if now { AnnouncePriority::Assertive } else { AnnouncePriority::Polite }, window, cx);
                }
                Effect::Focus { view } => {
                    let to = shared.focus.borrow().get(&view).cloned();
                    if let Some(f) = to {
                        window.focus(&f, cx);
                    }
                }
                Effect::End { view } => {
                    shared.scroll_of(&view).scroll_to_bottom();
                    window.refresh();
                }
                Effect::Reveal { view } => {
                    if let Some(at) = shared.box_of(&view) {
                        reveal(&shared, at);
                        window.refresh();
                    }
                }
                _ => {}
            });
        }
    }

    /// The keyboard came to a view, or left one: said as it's drawn, which a focus moving brings on.
    fn focus_moved(&mut self, root: &View, window: &Window, cx: &mut Context<Self>) {
        let now = self.shared.focus.borrow().iter().find(|(_, f)| f.is_focused(window)).map(|(id, _)| id.clone());
        if now == self.focused {
            return;
        }
        let hears = |id: &Option<String>| id.as_deref().and_then(|id| keys::find(root, id)).is_some_and(|v| v.on.focus.is_some() || matches!(v.part, Part::Field(_)));
        let was = std::mem::replace(&mut self.focused, now.clone());
        let (left, came) = (was.clone().filter(|_| hears(&was)), now.clone().filter(|_| hears(&now)));
        let me = cx.weak_entity();
        cx.defer(move |cx| {
            me.update(cx, |h, cx| {
                if let Some(id) = left {
                    h.event(&id, Event::Focus { on: false }, cx);
                }
                if let Some(id) = came {
                    h.event(&id, Event::Focus { on: true }, cx);
                }
            })
            .ok();
        });
    }

    /// What names it among what has the focus.
    fn named(&self, cx: &Context<Self>) -> String {
        cx.entity_id().to_string()
    }

    /// A key pressed in its window: whether it's this widget's, or one's in it. gpui tells every one
    /// that listens, whichever window it's in and whoever took it, so the innermost is asked first and
    /// only one takes it.
    fn keystroke(&mut self, e: &gpui::KeystrokeEvent, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let k = &e.keystroke;
        if self.shared.window.get() != Some(window.window_handle()) {
            return false;
        }
        if !self.shared.drawn() || self.shared.at.get().size.width <= px(0.) || ui_sdk::kernel::events::is_composing(window, cx) {
            return false;
        }
        if self.shared.menu.borrow().is_some() {
            return false;
        }
        let within: Vec<_> = self.shared.nested.borrow().values().flatten().map(|(_, h)| h.clone()).collect();
        if within.into_iter().any(|h| h.update(cx, |h, cx| h.keystroke(e, window, cx))) {
            return true;
        }
        let escape = k.key == "escape" && !k.modifiers.modified();
        // A drag let go of: it's as it was.
        if escape && self.let_go(cx) {
            return true;
        }
        let root = self.view();
        let mac = cfg!(target_os = "macos");
        let focused = self.shared.focus.borrow().iter().find(|(_, f)| f.is_focused(window)).map(|(id, _)| id.clone());
        let path = focused.as_deref().map(|id| keys::path(&root, id)).unwrap_or_default();
        let typing = path.last().is_some_and(|v| matches!(v.part, Part::Field(Field { .. }) | Part::Entry { .. })) || crate::follow::in_field(window);
        for v in path.iter().rev().filter(|v| !v.said.off) {
            if let Some(name) = v.on.keys.iter().find(|n| keys::hits(n, k, mac)) {
                self.event(&v.id, Event::Key { key: name.clone() }, cx);
                return true;
            }
            if v.on.letters && !typing
                && let Some(c) = keys::letter(k)
            {
                self.event(&v.id, Event::Key { key: c }, cx);
                return true;
            }
        }
        // A live picture with the keyboard has the keys that aren't typed; Escape gives it back.
        if let Some(v) = path.last()
            && matches!(&v.part, Part::Feed(f) if f.inputs)
        {
            let value = match hands::pressed(k, mac) {
                Pressed::Not => None,
                Pressed::Key(value) => Some(value),
                Pressed::Leave(value) => {
                    window.blur(cx);
                    Some(value)
                }
                Pressed::Paste => {
                    if let Some(value) = hands::pasted(cx) {
                        self.event(&v.id, Event::Input { value }, cx);
                    }
                    return true;
                }
            };
            if let Some(value) = value {
                self.event(&v.id, Event::Input { value }, cx);
                return true;
            }
        }
        let top = keys::top(&root);
        if k.key == "tab" && !k.modifiers.control && !k.modifiers.platform && !k.modifiers.alt {
            let within = path.iter().rev().find(|v| v.on.trap || matches!(v.part, Part::Modal { open: true, free: false, .. }));
            if let Some(v) = within {
                let stops = keys::stops(v);
                let handles: Vec<FocusHandle> = stops.iter().filter_map(|id| self.shared.focus.borrow().get(*id).cloned()).collect();
                if !handles.is_empty() {
                    let at = handles.iter().position(|f| f.is_focused(window));
                    let n = handles.len();
                    let to = match (at, k.modifiers.shift) {
                        (Some(i), false) => (i + 1) % n,
                        (Some(i), true) => (i + n - 1) % n,
                        (None, false) => 0,
                        (None, true) => n - 1,
                    };
                    window.focus(&handles[to], cx);
                }
                return true;
            }
        }
        if escape
            && let Some(v) = top
            && (focused.is_some() || !v.on.dismiss)
        {
            // An alert stays until one of its keys answers.
            if !matches!(v.part, Part::Modal { kind: switch_view::view::ModalKind::Alert, .. }) {
                self.event(&v.id, Event::Dismiss, cx);
            }
            return true;
        }
        // Its shortcuts are heard with the focus somewhere in it, or anywhere in a window of its own:
        // two widgets side by side may each name the same one.
        let named = self.named(cx);
        let here = (self.spot == Spot::Window && self.depth == 0) || e.context_stack.iter().any(|c| c.get(WIDGET).is_some_and(|w| *w == named));
        if !here {
            return false;
        }
        let mut pressed = None;
        keys::each(&root, &mut |v| {
            if !v.said.off && v.on.shortcut.split_whitespace().any(|s| keys::hits(s, k, mac)) && !(typing && k.modifiers.number_of_modifiers() == 0) {
                pressed = Some(v.id.clone());
            }
        });
        let Some(id) = pressed else { return false };
        // Held down it's still the one press.
        if !crate::platform::appkit::repeating() {
            self.event(&id, Event::Press { mods: vec![] }, cx);
        }
        true
    }

    /// Whatever is being dragged put back: whether anything was.
    fn let_go(&mut self, cx: &mut Context<Self>) -> bool {
        let (drag, sorting, lasso) = (self.shared.drag.take(), self.shared.sorting.take(), self.shared.lasso.take());
        let going = drag.as_ref().is_some_and(|d| d.going) || sorting.as_ref().is_some_and(|s| s.going) || lasso.as_ref().is_some_and(|l| l.going);
        if let Some(d) = drag.filter(|d| d.going) {
            let e = self.dragged(&d, Phase::Cancel);
            self.event(&d.id, e, cx);
        }
        if let Some(l) = lasso.filter(|l| l.going) {
            self.event(&l.id, Event::Lasso { items: vec![], add: l.add }, cx);
        }
        if going {
            self.shared.spent.set(true);
            cx.notify();
        }
        going
    }

    fn dragged(&self, d: &Drag, phase: Phase) -> Event {
        let b = self.shared.box_of(&d.id).unwrap_or_default();
        let z = self.zoom;
        let f = |p: Pixels| f32::from(p) / z;
        Event::Drag {
            phase,
            x: f(d.at.x - b.origin.x),
            y: f(d.at.y - b.origin.y),
            dx: f(d.at.x - d.start.x),
            dy: f(d.at.y - d.start.y),
            vx: d.speed.0 / z,
            vy: d.speed.1 / z,
            w: f(b.size.width),
            h: f(b.size.height),
            mods: d.mods.clone(),
        }
    }

    /// The pointer moved while something is held.
    fn moved(&mut self, e: &gpui::MouseMoveEvent, window: &mut Window, cx: &mut Context<Self>) {
        let past = |a: Point<Pixels>, b: Point<Pixels>, axis: Axis| {
            let (x, y) = (f32::from(b.x - a.x).abs(), f32::from(b.y - a.y).abs());
            match axis {
                Axis::Across => x >= 3.,
                Axis::Down => y >= 3.,
                Axis::Both => x.hypot(y) >= 3.,
            }
        };
        let drag = self.shared.drag.borrow().clone();
        if let Some(mut d) = drag {
            let dt = d.when.elapsed().as_secs_f32().max(0.001);
            let step = e.position - d.at;
            // Smoothed over a few moves, as one event's own is noise.
            let mix = |was: f32, now: f32| was * 0.6 + now * 0.4;
            d.speed = (mix(d.speed.0, f32::from(step.x) / dt), mix(d.speed.1, f32::from(step.y) / dt));
            d.at = e.position;
            d.when = std::time::Instant::now();
            d.mods = on::mods(&e.modifiers);
            let starts = !d.going && past(d.start, d.at, d.axis);
            d.going |= starts;
            *self.shared.drag.borrow_mut() = Some(d.clone());
            if starts {
                self.shared.spent.set(true);
                let e = self.dragged(&d, Phase::Start);
                self.event(&d.id, e, cx);
            }
            if d.going {
                let e = self.dragged(&d, Phase::Move);
                self.event(&d.id, e, cx);
            }
        }
        let sorting = self.shared.sorting.borrow().clone();
        if let Some(mut s) = sorting {
            s.at = e.position;
            if !s.going && past(s.start, s.at, Axis::Both) {
                s.going = true;
                self.shared.spent.set(true);
            }
            if s.going {
                s.over = on::over(&self.shared, &s);
                window.refresh();
            }
            *self.shared.sorting.borrow_mut() = Some(s);
        }
        let lasso = self.shared.lasso.borrow().clone();
        if let Some(mut l) = lasso {
            l.at = e.position;
            l.going |= past(l.start, l.at, Axis::Both);
            if l.going {
                self.shared.spent.set(true);
                let r = on::between(l.start, l.at);
                let touched: Vec<String> = self.shared.items.borrow().iter().filter(|i| i.at.intersects(&r)).map(|i| i.item.clone()).collect();
                if touched != l.touched {
                    l.touched = touched.clone();
                    self.event(&l.id, Event::Lasso { items: touched, add: l.add }, cx);
                }
                window.refresh();
            }
            *self.shared.lasso.borrow_mut() = Some(l);
        }
    }

    /// What was held is let go.
    fn ended(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let (drag, sorting, lasso) = (self.shared.drag.take(), self.shared.sorting.take(), self.shared.lasso.take());
        if let Some(d) = drag.filter(|d| d.going) {
            // Held still before letting go: it isn't thrown.
            let d = if d.when.elapsed() > Duration::from_millis(80) { Drag { speed: (0., 0.), ..d } } else { d };
            let e = self.dragged(&d, Phase::End);
            self.event(&d.id, e, cx);
        }
        if let Some(s) = sorting.filter(|s| s.going)
            && let Some(to) = s.over
        {
            let e = match to.into {
                Some(into) => Event::Into { item: s.item, from: s.from, into },
                None => Event::Moved { item: s.item, from: s.from, index: to.index },
            };
            self.event(&to.list, e, cx);
        }
        if let Some(l) = lasso.filter(|l| !l.going) {
            // A press on empty room lets go of what was picked.
            self.event(&l.id, Event::Lasso { items: vec![], add: l.add }, cx);
        }
        // The click of a press that was a drag comes with this same release.
        let shared = self.shared.clone();
        window.defer(cx, move |window, cx| window.defer(cx, move |_, _| shared.spent.set(false)));
        cx.notify();
        window.refresh();
    }

    /// Its next tick, and what's due now.
    fn clock(&mut self, cx: &mut Context<Self>) {
        let now = crate::time::now_ms();
        if self.ui.wake().is_some_and(|w| w <= now) {
            let effects = self.ui.tick(now);
            for e in effects {
                self.act(e, cx);
            }
        }
        let next = self.ui.wake();
        if self.wake.as_ref().map(|(at, _)| *at) == next {
            return;
        }
        self.wake = next.map(|at| {
            // Drawn again then. One that isn't drawn by then ticks as it's next drawn, except for what it held a
            // moment to send together (a state at rest, words typed in a live tab), which still goes.
            let wait = Duration::from_millis((at - now).clamp(4., 86_400_000.) as u64);
            let task = cx.spawn(async move |this, cx| {
                cx.background_executor().timer(wait).await;
                this.update(cx, |h, cx| {
                    h.wake = None;
                    if !h.shared.drawn() && at < h.seen + MOMENT {
                        h.clock(cx);
                    }
                    cx.notify();
                })
                .ok();
            });
            (at, task)
        });
    }
}

/// A box brought into sight in whatever scrolls it.
fn reveal(shared: &Shared, at: Bounds<Pixels>) {
    for s in shared.scrolls.borrow().values() {
        let b = s.bounds();
        // The scroll that holds it: its room across takes it, or it's further along it.
        let across = at.origin.x < b.right() && at.right() > b.origin.x;
        let down = at.origin.y < b.bottom() && at.bottom() > b.origin.y;
        if !across && !down {
            continue;
        }
        let mut off = s.offset();
        let fit = |lo: Pixels, hi: Pixels, from: Pixels, to: Pixels| if lo < from { from - lo } else if hi > to { (to - hi).max(from - lo) } else { px(0.) };
        off.y += fit(at.origin.y, at.bottom(), b.origin.y, b.bottom());
        off.x += fit(at.origin.x, at.right(), b.origin.x, b.right());
        let most = s.max_offset();
        s.set_offset(point(off.x.clamp(-most.x, px(0.)), off.y.clamp(-most.y, px(0.))));
    }
}

impl Render for Holder {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let own = Look::get(cx);
        // Its points are the window's, as `u` draws them: one that was never given the text size chosen has
        // the rem it opened with.
        let l = Look { zoom: f32::from(window.rem_size()) / 16., ..own };
        self.zoom = l.zoom;
        let env = Env { look: look_of(&l), still: crate::smooth::reduce_motion(), ..self.env.clone() };
        if env != self.env {
            self.env = env.clone();
            self.ui.env(env);
        }
        self.seen = crate::time::now_ms();
        self.clock(cx);
        let root = self.view();
        let alive = window.use_keyed_state("jot-alive", cx, |_, _| Rc::new(())).read(cx).clone();
        *self.shared.alive.borrow_mut() = Rc::downgrade(&alive);
        self.shared.window.set(Some(window.window_handle()));
        self.focus_moved(&root, window, cx);
        self.attend(window);
        // A document in a window of its own is read there: its tree isn't drawn, and has no keys.
        if self.spot == Spot::Window
            && let Some(data) = self.ui.document()
        {
            self.shared.at.set(Bounds::default());
            return crate::widgets::house::document::held(&data, &self.source.app, &self.source.name, &self.key, window, cx);
        }
        *self.shared.menu.borrow_mut() = None;
        self.shared.items.borrow_mut().clear();
        self.shared.lists.borrow_mut().clear();
        let pen = Pen {
            me: cx.weak_entity(),
            shared: self.shared.clone(),
            look: l,
            ink: l.ink,
            app: self.source.app.clone().into(),
            source: Rc::new(self.source.clone()),
            spot: self.spot,
            depth: self.depth,
            width: self.env.width.map(|w| w * l.zoom),
            text: own.zoom,
            top: keys::top(&root).map(|v| v.id.clone().into()),
            still: self.env.still,
            ..Pen::bare(&self.key, l)
        };
        let drawn = crate::boundary::guard_in(format!("widget:{}", self.key), window, cx, |window, cx| draw::view(&root, &pen, window, cx));
        let ghost = on::ghost(&root, &pen, window, cx);
        // Its room across, and the pointer wherever it goes while something is held.
        let (me, me2, shared, shared2) = (cx.weak_entity(), cx.weak_entity(), self.shared.clone(), self.shared.clone());
        let (zoom, width) = (l.zoom, self.env.width);
        let under = canvas(
            move |b, window, cx| {
                shared.at.set(b);
                let w = f32::from(b.size.width) / zoom;
                if w > 0. && width.is_none_or(|was| (was - w).abs() > 0.5) {
                    window.defer(cx, move |_, cx| {
                        me.update(cx, |h, cx| {
                            h.env.width = Some(w);
                            let env = h.env.clone();
                            h.ui.env(env);
                            cx.notify();
                        })
                        .ok();
                    });
                }
            },
            |_, _, _, _| {},
        )
        .absolute()
        .top_0()
        .left_0()
        .size_full();
        let over = canvas(
            |_, _, _| {},
            move |_, _, window, cx| {
                if shared2.holds() {
                    let (moved, ended) = (me2.clone(), me2.clone());
                    // What's under a hand that's still changes as its list scrolls.
                    let going = shared2.sorting.borrow().clone().filter(|s| s.going);
                    let over = going.as_ref().and_then(|s| on::over(&shared2, s));
                    let shifted = going.is_some_and(|s| s.over != over);
                    if shifted && let Some(s) = shared2.sorting.borrow_mut().as_mut() {
                        s.over = over;
                    }
                    if on::autoscroll(&shared2) || shifted {
                        window.request_animation_frame();
                    }
                    switch_ui::kit::hold(
                        window,
                        cx,
                        move |e, window, cx| {
                            moved.update(cx, |h, cx| h.moved(e, window, cx)).ok();
                        },
                        move |window, cx| {
                            ended.update(cx, |h, cx| h.ended(window, cx)).ok();
                        },
                    );
                }
            },
        )
        .absolute()
        .top_0()
        .left_0()
        .size_full();
        // Over everything but the item in hand, which is seen through.
        let shared3 = self.shared.clone();
        let marks = self.shared.holds().then(|| deferred(canvas(|_, _, _| {}, move |_, _, window, _| on::paint_held(&shared3, &l, window)).absolute().top_0().left_0().size_full()).with_priority(2));
        let mut named = KeyContext::default();
        named.set(WIDGET, self.named(cx));
        div()
            .key_context(named)
            .relative()
            .flex()
            .flex_col()
            .w_full()
            .min_w_0()
            .when_fills(self.spot == Spot::Window && self.ui.meta().fills)
            .font_family(SANS)
            .text_size(u(13.))
            .line_height(u(16.))
            .text_color(l.ink)
            .child(under)
            .child(drawn)
            .children(marks)
            .children(ghost)
            .child(over)
    }
}

trait Fills: Styled + Sized {
    /// A root that fills its window takes all of it.
    fn when_fills(self, on: bool) -> Self {
        if on { self.h_full() } else { self }
    }
}
impl<T: Styled + InteractiveElement> Fills for T {}
