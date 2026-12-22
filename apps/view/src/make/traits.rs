//! What an element's `+behaviors` add to it: `shut` before it's made, `group` as its items are, `behave` once
//! it is. What's gone through as a group is in `groups`, what's moved by hand in `moves`, and what's drawn on
//! (wires, ranges) in `wires`.
//!
//! `+persist` adds nothing: Switch's core keeps every `#id` of a widget and gives it back everywhere it's shown.
//! `+avoidkeyboard` is the phone's own: a field that's typed in is kept above its keyboard.

use std::collections::BTreeSet;

use serde_json::json;

use super::*;
use crate::env::Keys;
use crate::event::Effect;

/// The behaviors that hide an element while its `#id` is false.
const HIDES: [&str; 4] = ["dismissable", "trap", "findable", "collapse"];
/// What opens and closes by itself, whatever its behaviors.
const OPENS: [&str; 9] = ["popover", "hovercard", "menu", "panel", "dialog", "alert", "drawer", "toast", "collapsible"];
/// How long changes to one value count as one, ms, and how many are kept to undo.
const TOGETHER: f64 = 600.;
const STEPS: usize = 100;
/// A key that repeats has been let go of once it's been this long since the last, ms.
const LET_GO: f64 = 600.;
/// How many lines a field remembers.
const LINES: usize = 100;

/// Does something and tells an element's actions; when they ask the agent first, only once it says yes.
pub(super) fn told(ui: &mut Ui, n: &Rc<Node>, at: &At, value: Value, does: impl Fn(&mut Ui) + 'static) {
    if n.before() {
        return ui.fire(n, at, Press { value, then: Some(when_done(move |ui, _| does(ui))), ..Press::default() });
    }
    does(ui);
    ui.fire(n, at, Press { value, ..Press::default() });
}

/// What a behavior keeps of its element: its `#id`, else only here.
pub(super) fn state(ui: &Ui, n: &Node, at: &At) -> Value {
    match &n.id {
        Some(id) => ui.store.read(id).into_owned(),
        None => ui.held(&format!("{}.own", at.name(&n.key))).value.clone(),
    }
}

pub(super) fn put_state(ui: &mut Ui, n: &Node, at: &At, value: Value) {
    match &n.id {
        Some(id) => ui.set(id, value),
        None => ui.hold(&format!("{}.own", at.name(&n.key))).value = value,
    }
}

/// A new value, there at once and told; the agent's no puts back the one before.
pub(super) fn settle(ui: &mut Ui, n: &Rc<Node>, at: &At, was: Value, value: Value) {
    settle_as(ui, n, at, was, value.clone(), value);
}

/// The same, telling something else than what's kept.
pub(super) fn settle_as(ui: &mut Ui, n: &Rc<Node>, at: &At, was: Value, kept: Value, value: Value) {
    put_state(ui, n, at, kept);
    let (k, a) = (n.clone(), at.clone());
    let then: Then = Rc::new(move |ui, got| {
        if got.is_err() && k.before() {
            put_state(ui, &k, &a, was.clone());
        }
    });
    ui.fire(n, at, Press { value, then: Some(then), ..Press::default() });
}

/// A value that goes with a drag, from where it started: put back when it's let go of with Escape, told once
/// it's over.
pub(super) fn dragged(ui: &mut Ui, n: &Rc<Node>, at: &At, phase: Phase, start: impl Fn(&Ui) -> Value, next: impl Fn(&Ui, &Value) -> Value) {
    let from = format!("{}.from", at.name(&n.key));
    if phase == Phase::Start {
        let both = json!([state(ui, n, at), start(ui)]);
        ui.hold(&from).value = both;
    }
    let held = ui.held(&from).value.clone();
    let (Some(was), Some(start)) = (held.get(0), held.get(1)) else { return };
    let value = next(ui, start);
    if matches!(phase, Phase::End | Phase::Cancel) {
        ui.hold(&from).value = Value::Null;
    }
    match phase {
        Phase::Cancel => put_state(ui, n, at, was.clone()),
        Phase::End => settle(ui, n, at, was.clone(), value),
        _ => put_state(ui, n, at, value),
    }
}

/// An arrow as a direction, and whether Shift is held.
pub(super) fn arrow(key: &str) -> Option<(f64, f64, bool)> {
    let shift = key.contains("shift+");
    let (x, y) = match key.rsplit('+').next()? {
        "ArrowLeft" => (-1., 0.),
        "ArrowRight" => (1., 0.),
        "ArrowUp" => (0., -1.),
        "ArrowDown" => (0., 1.),
        _ => return None,
    };
    Some((x, y, shift))
}

pub(super) const ARROWS: [&str; 4] = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];

/// The arrows, with each of these before them ("", "shift+").
pub(super) fn arrows(before: &[&str]) -> Vec<String> {
    before.iter().flat_map(|b| ARROWS.iter().map(move |a| format!("{b}{a}"))).collect()
}

/// Whether something is typed in it, so the arrows in it are a field's.
pub(super) fn typed_in(v: &View) -> bool {
    matches!(v.part, Part::Field(_) | Part::Entry { .. }) || v.kids.iter().any(typed_in)
}

impl Cx<'_> {
    /// Whether a behavior keeps it from being drawn: its `#id` is false, or it was flung away.
    pub fn shut(&self, n: &Node, i: &In) -> bool {
        let hides = HIDES.iter().any(|b| n.has(b)) && !OPENS.contains(&n.kind.as_str());
        if !hides && !n.has("fling") {
            return false;
        }
        let now = state(self.ui, n, &i.at);
        hides && now == Value::Bool(false) || n.has("fling") && matches!(now.as_str(), Some("left" | "right"))
    }

    /// A container's kids as its behaviors have them: a face of their own, or its kids as the items of a group.
    pub fn group(&mut self, n: &Rc<Node>, i: &In) -> Option<Vec<View>> {
        if n.has("pad") {
            return Some(vec![self.pad(n, i)]);
        }
        if n.has("spans") {
            return Some(self.spans(n, i));
        }
        if n.has("preview") && !n.options.is_empty() {
            return Some(self.previews(n, i));
        }
        self.items_of(n, i)
    }

    /// What its behaviors add to what it drew.
    pub fn behave(&mut self, n: &Rc<Node>, i: &In, _: &Tokens, v: &mut View) {
        self.herd(n, i, v);
        self.gives_room(n, i, v);
        self.returns(n, i);
        if n.has("announce") {
            let now = self.on(n, "urgent", i) || self.said(n, "tone", i) == "danger" || self.tokens(n, i).tone() == Some(Tone::Danger);
            own(v, &self.id(n, i)).said.live = Some(now);
        }
        // What a face of its own does is its own hands'.
        if ["pad", "spans", "preview"].iter().any(|b| n.has(b)) {
            self.unpressed(n, i, v);
        }
        if n.traits.is_empty() || self.off(n, i) {
            return;
        }
        type Adds = fn(&mut Cx, &Rc<Node>, &In, &mut View);
        let adds: [(&str, Adds); 13] = [
            ("hold", |cx, n, i, v| cx.holds(n, i, v)),
            ("repeat", |cx, n, i, v| cx.repeats_press(n, i, v)),
            ("history", |cx, n, i, v| cx.remembers(n, i, v)),
            ("shortcut", |cx, n, i, v| cx.shortcut(n, i, v)),
            ("undo", |cx, n, i, v| cx.undoes(n, i, v)),
            ("trap", |cx, n, i, v| cx.traps(n, i, v)),
            ("dismissable", |cx, n, i, v| cx.dismissed(n, i, v)),
            ("connect", |cx, n, i, v| cx.connects(n, i, v)),
            ("pan", |cx, n, i, v| cx.pans(n, i, v)),
            ("resizable", |cx, n, i, v| cx.resizes(n, i, v)),
            ("movable", |cx, n, i, v| cx.moves(n, i, v)),
            ("drag", |cx, n, i, v| cx.drags(n, i, v)),
            ("fling", |cx, n, i, v| cx.flings(n, i, v)),
        ];
        for (name, add) in adds {
            if n.has(name) {
                add(self, n, i, v);
            }
        }
    }

    /// Its actions are a behavior's to call, not a press's on the whole.
    pub(super) fn unpressed(&mut self, n: &Node, i: &In, v: &mut View) {
        if v.on.press && !matches!(v.part, Part::Key { .. }) && self.acts(n, i) {
            self.out.hands.remove(&v.id);
            v.on.press = false;
            v.said.role = v.said.role.filter(|r| *r != Role::Button);
        }
    }

    /// The keyboard stops on it, and a screen reader knows it by its name.
    pub(super) fn stops(&self, n: &Node, i: &In, v: &mut View) {
        v.on.focus = Some(Focus::Tab);
        v.said.role.get_or_insert(Role::Group);
        if v.said.label.is_empty() {
            v.said.label = self.name(n, i);
        }
    }

    // ---------------------------------------------------------------- keys held down

    /// It's done only once it's been held (`delay:` ms); a short press says so.
    fn holds(&mut self, n: &Rc<Node>, i: &In, v: &mut View) {
        let id = self.id(n, i);
        let delay = self.num(n, "delay", i).filter(|d| *d > 0.).unwrap_or(700.);
        let hint = format!("{id}.hint");
        self.out.hands.remove(&id);
        let own = own(v, &id);
        (own.on.press, own.on.hold) = (true, Some(delay as u32));
        own.said.hint = "Press and hold".into();
        if self.ui.held(&hint).open {
            own.tip = Some("Press and hold".into());
            if let Some(Part::Text(t)) = own.kids.iter_mut().find(|k| k.id == format!("{id}.t")).map(|k| &mut k.part) {
                t.runs = vec![Run { t: "Press and hold".into(), ..Run::default() }];
            }
        }
        let (n, at) = (n.clone(), i.at.clone());
        self.hand(&id.clone(), move |ui, e| match e {
            Event::Press { .. } if !ui.pending(&id) => {
                ui.hold(&hint).open = true;
                ui.say("Press and hold to confirm", false);
                let hint = hint.clone();
                ui.later(&hint.clone(), 1400., move |ui| ui.hold(&hint).open = false);
            }
            Event::Hold if !ui.pending(&id) && !stuck(ui, &n, &at) => {
                let (k, a) = (n.clone(), at.clone());
                told(ui, &n, &at, json!("hold"), move |ui| writes(ui, &k, &a));
            }
            _ => {}
        });
    }

    /// A press that goes on while it's held, each its own step. The agent is asked once, at the first; how fast
    /// it goes is the app's (`delay:` and `every:` aren't read).
    fn repeats_press(&mut self, n: &Rc<Node>, i: &In, v: &mut View) {
        let id = self.id(n, i);
        self.out.hands.remove(&id);
        let own = own(v, &id);
        (own.on.press, own.on.again) = (false, true);
        if let Part::Key { busy, .. } = &mut own.part {
            *busy = false;
        }
        let (n, at, run) = (n.clone(), i.at.clone(), format!("{id}.run"));
        self.on_press(&id, move |ui| {
            let held = ui.held(&run);
            let now = ui.now;
            let count = if held.value.as_f64().is_some_and(|last| now - last <= LET_GO) { held.n + 1. } else { 1. };
            let h = ui.hold(&run);
            (h.n, h.value) = (count, json!(now));
            if stuck(ui, &n, &at) {
                return;
            }
            if n.before() && count > 1. {
                if ui.held(&run).open {
                    writes(ui, &n, &at);
                }
                return;
            }
            ui.hold(&run).open = false;
            let (k, a, r) = (n.clone(), at.clone(), run.clone());
            told(ui, &n, &at, jot_runtime::value::num(count), move |ui| {
                ui.hold(&r).open = true;
                writes(ui, &k, &a);
            });
        });
    }

    // ---------------------------------------------------------------- keys from anywhere

    /// Keys that use it from anywhere in the window: a key's pressed, a field gets the keyboard, anything else
    /// tells its actions. On a desk they're said on it.
    fn shortcut(&mut self, n: &Rc<Node>, i: &In, v: &mut View) {
        let keys = [self.said(n, "key", i), self.said(n, "keys", i)].into_iter().find(|k| !k.is_empty()).unwrap_or_default();
        let Some(first) = keys.split_whitespace().next().map(str::to_string) else { return };
        let id = self.id(n, i);
        let shown = if self.phone() { String::new() } else { spelled(&first, self.ui.env.keys) };
        self.unpressed(n, i, v);
        let own = own(v, &id);
        own.on.shortcut = keys.split_whitespace().collect::<Vec<_>>().join(" ");
        match &mut own.part {
            Part::Key { .. } => {
                if !shown.is_empty() {
                    own.kids.push(self.words(format!("{id}.k"), &shown, self.sizes().figure, None).style(|s| s.paint.opacity = Some(0.6)).said(|s| s.hidden = true));
                }
            }
            Part::Field(f) => {
                if !shown.is_empty() {
                    f.placeholder = format!("{}  {shown}", f.placeholder).trim().into();
                }
                self.on_press(&id.clone(), move |ui| ui.effect(Effect::Focus { view: id.clone() }));
            }
            Part::Switch { .. } | Part::Check { .. } => {}
            _ => {
                let (n, at) = (n.clone(), i.at.clone());
                self.on_press(&v.id, move |ui| ui.fire(&n, &at, Press { value: json!(keys), ..Press::default() }));
            }
        }
    }

    // ---------------------------------------------------------------- what was typed

    /// A line to run things from: Enter keeps what was typed and clears it, the arrows bring it back.
    fn remembers(&mut self, n: &Rc<Node>, i: &In, v: &mut View) {
        let id = self.id(n, i);
        let own = own(v, &id);
        if !matches!(own.part, Part::Field(_)) {
            return;
        }
        own.on.keys.extend(["ArrowUp".to_string(), "ArrowDown".to_string()]);
        let does = self.out.hands.remove(&id).unwrap_or_default();
        let (n, at, past) = (n.clone(), i.at.clone(), format!("{id}.past"));
        self.hand(&id, move |ui, e| match e {
            Event::Commit { value } => {
                let line = text(value).trim().to_string();
                if line.is_empty() {
                    return;
                }
                let e = Event::Commit { value: json!(line) };
                does.iter().for_each(|h| h(ui, &e));
                let h = ui.hold(&past);
                let mut lines = h.value.as_array().cloned().unwrap_or_default();
                if lines.last() != Some(&json!(line)) {
                    lines.push(json!(line));
                }
                lines.drain(..lines.len().saturating_sub(LINES));
                (h.value, h.n) = (Value::Array(lines), 0.);
                ui.put(&n, &at, json!(""));
            }
            Event::Key { key } => {
                // How many lines back it is; none, it's at what's being typed.
                let back = ui.held(&past).n;
                let lines = ui.held(&past).value.as_array().cloned().unwrap_or_default();
                let to = if key == "ArrowUp" { back + 1. } else { back - 1. };
                if to < 0. || to > lines.len() as f64 {
                    return;
                }
                if back == 0. {
                    let draft = text(&ui.value(&n, &at)).into_owned();
                    ui.hold(&past).words = draft;
                }
                ui.hold(&past).n = to;
                let line = if to == 0. { json!(ui.held(&past).words) } else { lines[lines.len() - to as usize].clone() };
                ui.put(&n, &at, line);
            }
            e => {
                if matches!(e, Event::Change { .. }) {
                    ui.hold(&past).n = 0.;
                }
                does.iter().for_each(|h| h(ui, e));
            }
        });
    }

    // ---------------------------------------------------------------- undone

    /// Undone and done again with the keys every app has; on a phone, with two of its own once there's
    /// something to undo.
    fn undoes(&mut self, n: &Rc<Node>, i: &In, v: &mut View) {
        let id = self.id(n, i);
        self.unpressed(n, i, v);
        v.on.keys.extend(["mod+z", "mod+shift+z", "mod+y"].map(str::to_string));
        let (k, at) = (n.clone(), i.at.clone());
        self.hand(&v.id, move |ui, e| {
            if let Event::Key { key } = e
                && ["mod+z", "mod+shift+z", "mod+y"].contains(&key.as_str())
            {
                undo(ui, &k, &at, key == "mod+z");
            }
        });
        let steps = &self.ui.held(&format!("{}.undo", n.key)).value;
        let any = |what: &str| steps[what].as_array().is_some_and(|a| !a.is_empty());
        if !self.phone() || !matches!(v.part, Part::Flow { dir: Dir::Down, .. }) || !any("past") && !any("next") {
            return;
        }
        let keys = [("undone", "Undo", "past"), ("redone", "Redo", "next")].map(|(name, words, what)| {
            let name = format!("{id}.{name}");
            let (n, at) = (n.clone(), i.at.clone());
            self.on_press(&name, move |ui| undo(ui, &n, &at, what == "past"));
            self.key(&name, KeyLook::Flat, words, "").said(|s| s.off = !any(what))
        });
        let line = View::across(format!("{id}.steps"), 0., keys.into()).style(|s| s.min_h = Some(Len::Pt(self.sizes().row)));
        v.kids.push(line);
    }

    // ---------------------------------------------------------------- what opens in its place

    /// Escape or a press outside puts it away. Which of them it was isn't told, so its actions hear only
    /// "dismiss".
    fn dismissed(&mut self, n: &Rc<Node>, i: &In, v: &mut View) {
        if OPENS.contains(&n.kind.as_str()) {
            return;
        }
        self.unpressed(n, i, v);
        v.on.dismiss = true;
        let (n, at) = (n.clone(), i.at.clone());
        self.hand(&v.id, move |ui, e| {
            if *e == Event::Dismiss {
                if let Some(id) = &n.id {
                    // A press on the key that opened it is a press outside too: it isn't to open it again.
                    ui.hold(&gone(id)).n = ui.now;
                }
                settle_as(ui, &n, &at, state(ui, &n, &at), json!(false), json!("dismiss"));
            }
        });
    }

    /// Tab stays in it, and the keyboard goes there as it opens.
    fn traps(&mut self, n: &Rc<Node>, i: &In, v: &mut View) {
        if OPENS.contains(&n.kind.as_str()) {
            return;
        }
        v.on.trap = true;
        v.said.role = Some(Role::Dialog);
        v.said.label = self.name(n, i);
        let Some(id) = &n.id else { return };
        self.out.wrote.push((format!("{id}.trap"), "open".into(), 0));
        self.out.keen.extend(first_stop(v));
    }

    /// The keyboard goes back to the key that opened what kept it, once that's shut.
    fn returns(&mut self, n: &Rc<Node>, i: &In) {
        let Some(id) = ["toggles", "opens"].iter().find_map(|k| n.prop(k).and_then(Expr::data)) else { return };
        let kept = format!("{id}.trap");
        if self.ui.held(&kept).words == "open" && *self.ui.store.read(id) == Value::Bool(false) {
            self.out.wrote.push((kept, String::new(), 0));
            self.out.keen.insert(self.id(n, i));
        }
    }

    // ---------------------------------------------------------------- tried before it's chosen

    /// Options to try: the one under the pointer or the keyboard is in its `#id` while it's there, and stays
    /// once it's pressed. A tap on a phone chooses at once.
    fn previews(&mut self, n: &Rc<Node>, i: &In) -> Vec<View> {
        let id = self.id(n, i);
        let tried = format!("{id}.tried");
        let now = state(self.ui, n, &i.at);
        let held = self.ui.held(&tried);
        let kept = if held.open { held.value.clone() } else { now.clone() };
        let chosen = n.options.iter().position(|o| *o == text(&kept));
        let off = self.off(n, i);
        let count = n.options.len();
        let mut out = vec![];
        for (k, option) in n.options.iter().enumerate() {
            let name = format!("{id}.{option}");
            let mut v = self.key(&name, KeyLook::Key, option, "");
            if let Some(tone) = Tone::of(option) {
                v.kids.insert(0, View::new(format!("{name}.c"), Part::Swatch { color: Some(tone.lamp(&self.look)), size: 10., chosen: false, square: false }).style(|s| s.keep = true));
            }
            if let Part::Key { latched, .. } = &mut v.part {
                *latched = chosen == Some(k);
            }
            v.said.role = Some(Role::Radio);
            v.said.checked = Some(chosen == Some(k));
            v.said.off = off;
            v.on.hover = !self.phone();
            v.on.focus = Some(if chosen.unwrap_or(0) == k { Focus::Tab } else { Focus::Quiet });
            v.on.keys = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].map(str::to_string).into();
            if off {
                out.push(v);
                continue;
            }
            if held.open {
                v.on.keys.push("Escape".into());
            }
            let (n, at, id, tried) = (n.clone(), i.at.clone(), id.clone(), tried.clone());
            self.hand(&name, move |ui, e| match e {
                Event::Hover { on } => {
                    if *on { attempt(ui, &n, &at, &tried, k) } else { put_back(ui, &n, &at, &tried) }
                }
                // Gone to with the arrows, it's tried; the one that's chosen already is no try.
                Event::Focus { on: true } if ui.held(&tried).open || text(&state(ui, &n, &at)) != n.options[k] => attempt(ui, &n, &at, &tried, k),
                Event::Focus { on: false } => put_back(ui, &n, &at, &tried),
                Event::Press { .. } => {
                    put_back(ui, &n, &at, &tried);
                    settle(ui, &n, &at, state(ui, &n, &at), json!(n.options[k]));
                }
                Event::Key { key } if key == "Escape" => put_back(ui, &n, &at, &tried),
                Event::Key { key } => {
                    let to = match key.as_str() {
                        "Home" => 0,
                        "End" => count - 1,
                        "ArrowRight" | "ArrowDown" => (k + 1) % count,
                        _ => (k + count - 1) % count,
                    };
                    ui.say(&format!("Previewing {}. Enter to keep it.", n.options[to]), false);
                    ui.effect(Effect::Focus { view: format!("{id}.{}", n.options[to]) });
                }
                _ => {}
            });
            out.push(v);
        }
        let label = [self.said(n, "label", i), n.id.clone().unwrap_or_default()].into_iter().find(|l| !l.is_empty()).unwrap_or_default();
        vec![View { kids: out, ..View::new(format!("{id}.keys"), Part::Flow { dir: Dir::Across, gap: 4., line_gap: 4., align: Align::Center, justify: Justify::Start, wrap: true }) }.said(|s| (s.role, s.label) = (Some(Role::RadioGroup), label))]
    }
}

/// Holds an option in the `#id`, and what was chosen beside it.
fn attempt(ui: &mut Ui, n: &Node, at: &At, tried: &str, k: usize) {
    if !ui.held(tried).open {
        let was = state(ui, n, at);
        let h = ui.hold(tried);
        (h.open, h.value) = (true, was);
    }
    put_quietly(ui, n, at, json!(n.options[k]));
}

fn put_back(ui: &mut Ui, n: &Node, at: &At, tried: &str) {
    if ui.held(tried).open {
        let h = ui.hold(tried);
        h.open = false;
        let was = std::mem::take(&mut h.value);
        put_quietly(ui, n, at, was);
    }
}

/// A value that's only tried: shown, told to no one.
fn put_quietly(ui: &mut Ui, n: &Node, at: &At, value: Value) {
    match &n.id {
        Some(id) => {
            ui.store.write(id, value);
            ui.touch();
        }
        None => put_state(ui, n, at, value),
    }
}

/// Where it's kept when something was last put away by a press outside it.
fn gone(id: &str) -> String {
    format!("{id}.gone")
}

/// Whether what a key opens was put away by the press that's on it now.
pub(super) fn just_gone(ui: &Ui, id: &str) -> bool {
    let at = ui.held(&gone(id)).n;
    at > 0. && ui.now - at < 300.
}

/// The first thing in it the keyboard stops on.
fn first_stop(v: &View) -> Option<String> {
    let control = matches!(v.part, Part::Field(_) | Part::Entry { .. } | Part::Key { .. } | Part::Switch { .. } | Part::Check { .. });
    let stops = match v.on.focus {
        Some(f) => f == Focus::Tab,
        None => control || v.on.press,
    };
    if stops && !v.said.off { Some(v.id.clone()) } else { v.kids.iter().find_map(first_stop) }
}

/// Keys as they're said, the way the machine writes them whatever order they came in: "⇧⌘N", "Ctrl+Shift+N". Ones
/// written as said already ("⌘N") are as they are.
pub(super) fn spelled(keys: &str, on: Keys) -> String {
    let mut parts: Vec<&str> = keys.split('+').filter(|p| !p.is_empty()).collect();
    let last = if keys.ends_with('+') { "+" } else { parts.pop().unwrap_or_default() };
    let mac = on == Keys::Mac;
    let last = match last.to_lowercase().as_str() {
        "enter" => if mac { "↵" } else { "Enter" }.into(),
        "escape" | "esc" => "Esc".into(),
        "backspace" => if mac { "⌫" } else { "Backspace" }.into(),
        "delete" => if mac { "⌦" } else { "Delete" }.into(),
        "arrowup" => "↑".into(),
        "arrowdown" => "↓".into(),
        "arrowleft" => "←".into(),
        "arrowright" => "→".into(),
        " " | "space" => "Space".into(),
        k if k.chars().count() == 1 => k.to_uppercase(),
        _ => last.to_string(),
    };
    let has = |m: &[&str]| parts.iter().any(|p| m.contains(&p.to_lowercase().as_str()));
    let marks: [(&[&str], &str, &str); 4] =
        if mac { [(&["ctrl", "control"], "⌃", ""), (&["alt", "option"], "⌥", ""), (&["shift"], "⇧", ""), (&["mod", "meta", "cmd", "command"], "⌘", "")] } else { [(&["mod", "ctrl", "control"], "", "Ctrl+"), (&["alt", "option"], "", "Alt+"), (&["shift"], "", "Shift+"), (&["meta", "cmd", "command"], "", "Win+")] };
    let before: String = marks.iter().filter(|(names, ..)| has(names)).map(|(_, a, b)| if mac { *a } else { *b }).collect();
    before + &last
}

// ---------------------------------------------------------------- undo

/// The values a person changes under an element: its kids' `#id`s, the lists they repeat, what their keys write.
fn ids_in(n: &Rc<Node>) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    for kid in &n.kids {
        kid.each(&mut |k| {
            out.extend(k.id.clone());
            out.extend(k.bind.clone().filter(|_| k.kind != "data"));
            if matches!(k.kind.as_str(), "button" | "item") {
                out.extend(k.props.values().filter_map(Expr::data).map(str::to_string));
            }
        });
    }
    out
}

fn snapshot(ui: &Ui, ids: &BTreeSet<String>) -> Value {
    Value::Object(ids.iter().map(|id| (id.clone(), ui.store.read(id).into_owned())).collect())
}

/// Whether a value is going with a drag now, so its changes are one until it's let go of.
fn going(ui: &Ui, n: &Rc<Node>, id: &str) -> bool {
    let mut any = false;
    n.each(&mut |k| any |= k.id.as_deref() == Some(id) && (k.kind == "slider" && !ui.held(&k.key).value.is_null() || !ui.held(&format!("{}.from", k.key)).value.is_null()));
    any
}

/// A value is about to be changed by hand: every `+undo` it's under keeps how things were, once for a run of
/// changes to the same one.
pub(crate) fn recall(ui: &mut Ui, id: &str) {
    let Some(root) = ui.tree.root.clone() else { return };
    let mut under = vec![];
    root.each(&mut |n| {
        if n.has("undo") {
            under.push(n.clone());
        }
    });
    for n in under {
        let ids = ids_in(&n);
        if !ids.contains(id) {
            continue;
        }
        let (now, going, was) = (ui.now, going(ui, &n, id), snapshot(ui, &ids));
        let h = ui.hold(&format!("{}.undo", n.key));
        let same = h.at.as_deref() == Some(id) && (h.open || now - h.n < TOGETHER);
        (h.at, h.open, h.n) = (Some(id.into()), going, now);
        if same {
            continue;
        }
        let mut past = h.value["past"].as_array().cloned().unwrap_or_default();
        past.push(was);
        past.drain(..past.len().saturating_sub(STEPS));
        h.value = json!({ "past": past, "next": [] });
    }
}

/// Goes a step back, or forward again.
fn undo(ui: &mut Ui, n: &Rc<Node>, at: &At, back: bool) {
    let held = format!("{}.undo", n.key);
    let was = snapshot(ui, &ids_in(n));
    let mut steps = ui.held(&held).value.clone();
    let (from, to) = if back { ("past", "next") } else { ("next", "past") };
    let Some(step) = steps[from].as_array_mut().and_then(Vec::pop) else {
        return ui.say(if back { "Nothing to undo." } else { "Nothing to redo." }, false);
    };
    match steps[to].as_array_mut() {
        Some(a) => a.push(was),
        None => steps[to] = json!([was]),
    }
    let h = ui.hold(&held);
    (h.value, h.at) = (steps, None);
    for (id, v) in step.as_object().into_iter().flatten() {
        if *ui.store.read(id) != *v {
            // Straight to the store: going back is no change to go back from.
            ui.store.write(id, v.clone());
            ui.changed(id.split('.').next().unwrap_or(id));
        }
    }
    ui.say(if back { "Undone." } else { "Redone." }, false);
    ui.fire(n, at, Press { value: json!(if back { "undo" } else { "redo" }), ..Press::default() });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::env::Env;
    use crate::made::{Made, says};

    fn value(m: &Made) -> Value {
        m.asked.iter().rev().find_map(|e| match e { Effect::Act { value, .. } | Effect::Ask { value, .. } => Some(value.clone()), _ => None }).unwrap_or_default()
    }

    fn sent(asked: &[Effect]) -> Vec<&str> {
        asked.iter().filter_map(|e| match e { Effect::Focus { view } => Some(view.as_str()), _ => None }).collect()
    }

    /// Says yes to the last thing it asked.
    fn yes(m: &mut Made) {
        let call = m.asked.iter().rev().find_map(|e| match e { Effect::Ask { call, .. } => Some(call.clone()), _ => None }).unwrap();
        m.ui.answered(&call, true, "");
    }

    #[test]
    fn a_tip_is_put_away() {
        let mut m = Made::of("col\n  button \"Tip\" toggles:#tip\n  col #tip =on +dismissable !dismissed\n    text \"Press Escape\"\n");
        assert!(m.at("n3").on.dismiss && !m.at("n3").on.press);
        m.send("n3", Event::Dismiss);
        assert!(!m.there("n3"));
        assert_eq!((m.get("tip"), value(&m)), (json!(false), json!("dismiss")));
        m.press("n2");
        assert!(!m.there("n3"), "the press outside that shut it was on its own key");
        m.wait(1000.);
        m.press("n2");
        assert!(m.there("n3"));
    }

    #[test]
    fn the_keyboard_is_kept_in_and_given_back() {
        let mut m = Made::of("col\n  button \"Rename\" toggles:#rename\n  col #rename =off +trap label:\"Rename file\"\n    input #name \"New name\"\n    button \"Cancel\" set:#rename to:false\n");
        assert!(!m.there("n3"));
        let asked = m.press("n2");
        assert_eq!(sent(&asked), ["n4"], "it starts in its first field");
        let v = m.at("n3");
        assert_eq!((v.on.trap, v.said.role, v.said.label.as_str()), (true, Some(Role::Dialog), "Rename file"));
        assert!(sent(&m.change("n4", json!("Plan"))).is_empty(), "only as it opens");
        let asked = m.press("n5");
        assert!(!m.there("n3"));
        assert_eq!(sent(&asked), ["n2"], "back to the key that opened it");
        assert_eq!(sent(&m.press("n2")), ["n4"]);
    }

    #[test]
    fn what_is_false_is_not_there() {
        let mut m = Made::of("col\n  button \"More\" toggles:#more\n  col #more =off +collapse\n    text \"Two mugs\"\n  col #faq =off +findable\n    text \"Yes\"\n  col #open +collapse\n    text \"Here\"\n");
        assert!(!m.there("n3") && !m.there("n5") && m.there("n7"));
        m.press("n2");
        assert!(m.words().contains("Two mugs"));
        m.press("n2");
        assert!(!m.words().contains("Two mugs"));
    }

    #[test]
    fn a_key_is_held_to_do_it() {
        for mut m in [Made::of("button \"Delete\" tone:danger +hold delay:1200 set:#gone !delete\n"), Made::phone("button \"Delete\" tone:danger +hold delay:1200 set:#gone !delete\n", json!({}))] {
            assert_eq!(m.at("n1").on.hold, Some(1200));
            m.press("n1");
            assert!(m.calls().is_empty());
            assert_eq!(says(&m.at("n1.t")), "Press and hold");
            m.wait(1500.);
            assert_eq!(says(&m.at("n1.t")), "Delete");
            m.send("n1", Event::Hold);
            assert_eq!((value(&m), m.get("gone")), (json!("hold"), json!(true)));
        }
        let mut m = Made::of("button \"Delete\" +hold set:#gone ?delete\n");
        m.send("n1", Event::Hold);
        assert_ne!(m.get("gone"), json!(true));
        yes(&mut m);
        assert_eq!(m.get("gone"), json!(true));
    }

    #[test]
    fn a_key_goes_on_while_it_is_held() {
        let mut m = Made::of("row\n  button icon:plus label:More inc:#qty max:4 +repeat !count\n  text \"{#qty}\"\n");
        assert!(m.at("n2").on.again && !m.at("n2").on.press);
        m.press("n2");
        assert_eq!(value(&m), json!(1));
        m.answer(Ok(json!({})));
        m.wait(400.);
        for _ in 0..5 {
            m.press("n2");
            m.wait(80.);
        }
        assert_eq!((m.get("qty"), value(&m)), (json!(4), json!(2)), "it stops at its end");
        let mut m = Made::of("button \"More\" inc:#qty +repeat ?more\n");
        m.press("n1");
        m.press("n1");
        assert_ne!(m.get("qty"), json!(1), "it waits for the word");
        yes(&mut m);
        m.press("n1");
        m.press("n1");
        assert_eq!((m.get("qty"), m.calls().len()), (json!(3), 1), "asked once");
    }

    #[test]
    fn keys_reach_it_from_anywhere() {
        let jot = "col\n  input #q \"Search\" +shortcut key:\"mod+k\"\n  button \"Send\" +shortcut key:\"mod+enter\" !send\n  col +shortcut keys:\"shift+?\" !help\n    text \"Help\"\n";
        let mut m = Made::of(jot);
        assert_eq!(m.at("n2").on.shortcut, "mod+k");
        let Part::Field(f) = m.at("n2").part else { panic!() };
        assert!(f.placeholder.ends_with("⌘K"), "{}", f.placeholder);
        assert_eq!(sent(&m.press("n2")), ["n2"]);
        assert_eq!(says(&m.at("n3.k")), "⌘↵");
        m.press("n3");
        assert_eq!(m.calls()[0].0, "send");
        assert!(!m.at("n4").on.press, "only its keys");
        m.press("n4");
        assert_eq!(value(&m), json!("shift+?"));
        let mut m = Made::on(Env { keys: Keys::Other, ..Env::default() }, jot, json!({}));
        assert_eq!(says(&m.at("n3.k")), "Ctrl+Enter");
        assert!(!Made::phone(jot, json!({})).there("n3.k"));
        assert_eq!(spelled("mod+shift+z", Keys::Mac), "⇧⌘Z");
        assert_eq!(spelled("mod+shift+z", Keys::Other), "Ctrl+Shift+Z");
        assert_eq!((spelled("⌘N", Keys::Mac), spelled("F2", Keys::Mac), spelled("n", Keys::Mac)), ("⌘N".into(), "F2".into(), "N".into()));
    }

    #[test]
    fn a_line_is_run_and_brought_back() {
        let mut m = Made::of("input #cmd \"Command\" +history !run\n");
        let shown = |m: &mut Made| match m.at("n1").part { Part::Field(f) => f.value, p => panic!("{p:?}") };
        for line in ["  build ", "test", "test"] {
            m.change("n1", json!(line));
            m.commit("n1", json!(line));
            m.answer(Ok(json!({})));
        }
        assert_eq!((m.calls().len(), value(&m), shown(&mut m)), (3, json!("test"), String::new()));
        m.commit("n1", json!(" "));
        assert_eq!(m.calls().len(), 3, "nothing is no line");
        m.change("n1", json!("dep"));
        m.key("n1", "ArrowUp");
        assert_eq!(shown(&mut m), "test");
        m.key("n1", "ArrowUp");
        m.key("n1", "ArrowUp");
        assert_eq!(shown(&mut m), "build", "the same one twice is once");
        m.key("n1", "ArrowDown");
        m.key("n1", "ArrowDown");
        assert_eq!(shown(&mut m), "dep", "what was being typed is still there");
    }

    #[test]
    fn a_change_is_undone() {
        let jot = "card +undo !undo\n  switch #bold \"Bold\"\n  slider #size 10..32 =16 \"Size\"\n  button \"Left\" set:#side to:left\n";
        let mut m = Made::of(jot);
        m.press("n2.line");
        m.wait(1000.);
        m.change("n3", json!(20));
        m.wait(900.);
        m.change("n3", json!(24));
        m.commit("n3", json!(25));
        m.press("n4");
        assert_eq!(m.get("side"), json!("left"));
        m.key("n1", "mod+z");
        assert_eq!((m.get("side") == json!("left"), value(&m)), (false, json!("undo")));
        m.key("n1", "mod+z");
        assert_eq!((m.get("size"), m.get("bold")), (json!(16), json!(true)), "a drag is one change, however long");
        m.key("n1", "mod+z");
        assert_eq!(m.get("bold"), json!(false));
        let asked = m.key("n1", "mod+z");
        assert!(asked.iter().any(|e| matches!(e, Effect::Say { text, .. } if text == "Nothing to undo.")));
        m.key("n1", "mod+shift+z");
        m.key("n1", "mod+y");
        assert_eq!((m.get("bold"), m.get("size")), (json!(true), json!(25)));
        m.wait(1000.);
        m.press("n2.line");
        m.key("n1", "mod+shift+z");
        assert_ne!(m.get("side"), json!("left"), "a new change leaves nothing to redo");
        let told = m.wait(500.);
        assert!(told.iter().any(|e| matches!(e, Effect::State { values } if values.get("bold").is_some())), "the core hears of it");

        let mut m = Made::phone(jot, json!({}));
        assert!(!m.there("n1.undone"));
        m.press("n2.line");
        m.press("n1.undone");
        assert_eq!(m.get("bold"), json!(false));
        m.press("n1.redone");
        assert_eq!(m.get("bold"), json!(true));
    }

    #[test]
    fn a_new_count_is_said() {
        let mut m = Made::of("col\n  text \"{#n} items\" #n =0 +announce\n  text \"{#n} left\" +announce tone:danger\n  switch #kept \"Kept\" +persist\n  row +avoidkeyboard\n    text \"Foot\"\n");
        assert_eq!((m.at("n2").said.live, m.at("n3").said.live), (Some(false), Some(true)));
        m.press("n4.line");
        assert_eq!(m.get("kept"), json!(true));
    }

    #[test]
    fn an_option_is_tried_first() {
        let mut m = Made::of("col\n  row #tone =accent +preview accent | positive | danger !tone label:Tone\n  text \"{#tone}\"\n");
        let on = |m: &mut Made| ["accent", "positive", "danger"].map(|o| m.at(&format!("n2.{o}")).said.checked == Some(true));
        assert_eq!(m.at("n2.keys").said.role, Some(Role::RadioGroup));
        m.send("n2.danger", Event::Hover { on: true });
        assert_eq!((m.get("tone"), on(&mut m)), (json!("danger"), [true, false, false]), "seen, not chosen");
        m.send("n2.danger", Event::Hover { on: false });
        assert_eq!((m.get("tone"), m.calls().len()), (json!("accent"), 0));
        assert_eq!(sent(&m.key("n2.accent", "ArrowRight")), ["n2.positive"]);
        m.send("n2.accent", Event::Focus { on: false });
        m.send("n2.positive", Event::Focus { on: true });
        assert_eq!(m.get("tone"), json!("positive"));
        m.key("n2.positive", "Escape");
        assert_eq!(m.get("tone"), json!("accent"));
        assert!(!m.wait(1000.).iter().any(|e| matches!(e, Effect::State { .. })), "what's only tried is told to no one");
        m.send("n2.danger", Event::Hover { on: true });
        m.press("n2.danger");
        m.send("n2.danger", Event::Hover { on: false });
        assert_eq!((m.get("tone"), value(&m), on(&mut m)), (json!("danger"), json!("danger"), [false, false, true]));
        assert!(m.wait(1000.).iter().any(|e| matches!(e, Effect::State { .. })));
        let mut m = Made::phone("row #tone =accent +preview accent | danger\n", json!({}));
        assert!(!m.at("n1.danger").on.hover);
        m.press("n1.danger");
        assert_eq!(m.get("tone"), json!("danger"));
    }
}
