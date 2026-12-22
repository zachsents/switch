//! What a form is made of: long words, secrets, numbers, codes, tags, files, colors, days and times, and the
//! labels round them, with what's wrong said once a control's been left or sent.

use std::collections::HashSet;

use jiff::ToSpan;
use jiff::civil::Date;
use jot_runtime::store::Opt as Choice;
use jot_runtime::value::{num, text};
use serde_json::json;

use super::data::wide;
use super::words::spaced;
use super::*;
use crate::color::{Rgb, named};
use crate::event::Effect;
use crate::ui::{Ink, Op};

/// Words on a control's line that say how it is, never one of its options.
const FLAGS: [&str; 17] = ["multiple", "required", "disabled", "readonly", "row", "vertical", "horizontal", "range", "new", "letters", "alphanumeric", "circle", "frame", "time", "seconds", "swatches", "custom"];

/// Controls whose value a form checks before it's sent.
const CONTROLS: [&str; 18] = ["input", "textarea", "password", "number", "otp", "tokens", "file", "color", "radio", "checks", "date", "dateinput", "time", "calendar", "select", "segmented", "checkbox", "switch"];

/// How long a value stepped by its keys rests before its actions hear it, ms.
const REST: f64 = 400.;

/// Jot's own colors, for a picker that lists none.
const PALETTE: [&str; 9] = ["#e5484d", "#f97316", "#d97706", "#16a34a", "#0b8fb3", "#3a63f0", "#7c3aed", "#db2777", "#18181a"];

const MODS: [&str; 2] = ["", "shift+"];
const ARROWS: [&str; 4] = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];

/// Arrow keys, plain and with Shift.
fn arrows() -> Vec<String> {
    MODS.iter().flat_map(|m| ARROWS.map(|k| format!("{m}{k}"))).collect()
}

/// Which way an arrow goes, across and down, ten times as far with Shift.
fn way(key: &str) -> Option<(f64, f64)> {
    let (k, key) = key.strip_prefix("shift+").map_or((1., key), |key| (10., key));
    Some(match key {
        "ArrowLeft" => (-k, 0.),
        "ArrowRight" => (k, 0.),
        "ArrowUp" => (0., -k),
        "ArrowDown" => (0., k),
        _ => return None,
    })
}

/// What a control holds as a list of words: a list, or "a,b".
fn list_of(v: &Value) -> Vec<String> {
    match v {
        Value::Array(a) => a.iter().map(|v| text(v).into_owned()).collect(),
        Value::Null | Value::Bool(false) => vec![],
        v => text(v).split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect(),
    }
}

/// What a control of one thing holds, in words: the first, when it's a list.
fn one_of(v: &Value) -> String {
    text(v.as_array().map_or(v, |a| a.first().unwrap_or(&Value::Null))).into_owned()
}

fn written(words: impl IntoIterator<Item = String>) -> Value {
    Value::Array(words.into_iter().map(Value::String).collect())
}

fn focus(ui: &mut Ui, view: String) {
    ui.effect(Effect::Focus { view });
}

// ---------------------------------------------------------------- values on their way

/// A value starts to move under a hand: where it was is kept until it settles.
fn moving(ui: &mut Ui, id: &str, n: &Node, at: &At) {
    let key = format!("{id}.was");
    if ui.held(&key).value.is_null() {
        let now = ui.value(n, at).into_owned();
        ui.hold(&key).value = json!([now]);
    }
}

fn moves(ui: &Ui, id: &str) -> bool {
    !ui.held(&format!("{id}.was")).value.is_null()
}

/// It's settled: its actions hear where, if that's somewhere new. Refused, it goes back.
fn settled(ui: &mut Ui, id: &str, n: &Rc<Node>, at: &At) {
    ui.cancel(&format!("rest {id}"));
    if !moves(ui, id) {
        return;
    }
    let was = ui.hold(&format!("{id}.was")).value.take()[0].take();
    let value = ui.value(n, at).into_owned();
    if value == was {
        return;
    }
    let (k, a) = (n.clone(), at.clone());
    let then: Then = Rc::new(move |ui, got| {
        if got.is_err() && k.before() {
            ui.put(&k, &a, was.clone());
        }
    });
    ui.fire(n, at, Press { value, then: Some(then), ..Press::default() });
}

/// The same once it has rested: a key held down is one change.
fn rests(ui: &mut Ui, id: &str, n: &Rc<Node>, at: &At) {
    let (key, n, at) = (id.to_string(), n.clone(), at.clone());
    ui.later(&format!("rest {id}"), REST, move |ui| settled(ui, &key, &n, &at));
}

/// The move is called off: it goes back, and no one hears of it.
fn undone(ui: &mut Ui, id: &str, n: &Node, at: &At) {
    if moves(ui, id) {
        let was = ui.hold(&format!("{id}.was")).value.take()[0].take();
        ui.put(n, at, was);
    }
}

/// What a field shows: the words typed in it, while they still stand for the value it holds, else the value's.
fn draft(ui: &Ui, id: &str, now: &str) -> String {
    let h = ui.held(&format!("{id}.typed"));
    h.at.clone().filter(|_| h.words == now).unwrap_or_else(|| now.into())
}

/// Words are typed that aren't its value yet (or are, spelled another way).
fn typing(ui: &mut Ui, id: &str, words: &str, now: &str) {
    ui.typed(id, words);
    let h = ui.hold(&format!("{id}.typed"));
    (h.at, h.words) = (Some(words.into()), now.into());
}

/// What was typed and not yet taken, taken: the field shows its value again.
fn typed(ui: &mut Ui, id: &str) -> Option<String> {
    let key = format!("{id}.typed");
    ui.held(&key).at.as_ref()?;
    ui.hold(&key).at.take()
}

// ---------------------------------------------------------------- numbers

/// What a number may be: from the least, a step at a time.
struct Steps {
    least: f64,
    most: f64,
    step: f64,
}

impl Steps {
    fn of(ui: &Ui, n: &Node, at: &At) -> Steps {
        let of = |k: &str| number(&ui.store.prop(n, k, at));
        let least = n.range.map(|r| r.0).or_else(|| of("min")).unwrap_or(f64::NEG_INFINITY);
        let most = n.range.map(|r| r.1).or_else(|| of("max")).unwrap_or(f64::INFINITY).max(least);
        Steps { least, most, step: of("step").filter(|s| *s > 0.).unwrap_or(1.) }
    }

    fn base(&self) -> f64 {
        if self.least.is_finite() { self.least } else { 0. }
    }

    /// The most a step lands on.
    fn last(&self) -> f64 {
        if self.most.is_finite() { self.base() + ((self.most - self.base()) / self.step + 1e-9).floor() * self.step } else { self.most }
    }

    /// The nearest a step lands on.
    fn snap(&self, v: f64) -> f64 {
        let on = self.base() + ((v - self.base()) / self.step).round() * self.step;
        let k = 10f64.powi(decimals(self.step).max(decimals(self.base())));
        ((on * k).round() / k).max(self.least).min(self.last())
    }

    /// So many steps from it; one that's between two goes to the next first.
    fn from(&self, v: f64, by: f64) -> f64 {
        let k = (v - self.base()) / self.step;
        let k = if by > 0. { (k + 1e-9).floor() } else { (k - 1e-9).ceil() } + by;
        self.snap(self.base() + k * self.step)
    }
}

fn figure(v: Option<f64>) -> String {
    v.map(|v| jot_runtime::format::grouped(v, 0, 6)).unwrap_or_default()
}

/// A number as a person types one: "1,200", "-3.5".
fn read(words: &str) -> Option<f64> {
    let s: String = words.chars().filter(|c| !matches!(c, ',' | ' ' | '\u{a0}')).collect();
    s.chars().all(|c| c.is_ascii_digit() || "+-.".contains(c)).then(|| s.parse().ok()).flatten().filter(|v: &f64| v.is_finite())
}

/// Steps a number from what it holds, or from what's typed in it.
fn stepped(ui: &mut Ui, id: &str, n: &Rc<Node>, at: &At, by: f64) {
    let from = typed(ui, id).and_then(|words| read(&words)).or_else(|| number(&ui.value(n, at))).unwrap_or(0.);
    let to = Steps::of(ui, n, at).from(from, by);
    moving(ui, id, n, at);
    ui.put(n, at, num(to));
    rests(ui, id, n, at);
}

// ---------------------------------------------------------------- choices

/// A choice is pressed: the one there is, or one more (or fewer) of them, in the choices' own order.
fn picked(ui: &mut Ui, n: &Rc<Node>, at: &At, all: &[(String, Value, bool)], k: usize, one: bool) {
    let this = text(&all[k].1).into_owned();
    if one {
        if one_of(&ui.value(n, at)) != this {
            elect(ui, n, at, all[k].1.clone());
        }
        return;
    }
    let now = list_of(&ui.value(n, at));
    let stays = |v: &Value| {
        let name = text(v);
        if *name == this { !now.contains(&this) } else { now.iter().any(|w| *w == *name) }
    };
    let next = all.iter().map(|(_, v, _)| v).filter(|v| stays(v)).cloned().collect();
    elect(ui, n, at, Value::Array(next));
}

/// The next choice that isn't off, round from the last to the first.
fn next_on(all: &[(String, Value, bool)], k: usize, forward: bool) -> usize {
    let count = all.len();
    (1..count).map(|by| if forward { (k + by) % count } else { (k + count - by) % count }).find(|k| !all[*k].2).unwrap_or(k)
}

/// The `#id` a `label for:` names.
fn aim(n: &Node) -> Option<String> {
    match n.prop("for")? {
        Expr::Data(id) => Some(id.clone()),
        e => e.word().map(|w| w.trim_start_matches('#').to_string()),
    }
}

/// The tags it holds; those written on its line until it holds any.
fn tags_of(ui: &Ui, n: &Node, at: &At) -> Vec<String> {
    match ui.value(n, at).as_ref() {
        Value::Null => n.options.iter().filter(|o| !FLAGS.contains(&o.as_str())).cloned().collect(),
        v => list_of(v),
    }
}

// ---------------------------------------------------------------- files

fn files_of(ui: &Ui, n: &Node, at: &At) -> Vec<Value> {
    ui.value(n, at).as_array().cloned().unwrap_or_default()
}

/// A file's name on the screen: two of one name differ by their size.
fn file_key(f: &Value) -> String {
    format!("{}.{}", text(&f["name"]), text(&f["size"]))
}

/// An `accept` in words: "image/*,.pdf" is "images, .pdf".
fn listed(accept: &str) -> String {
    let word = |s: &str| match s {
        "image/*" => "images".into(),
        "video/*" => "videos".into(),
        "audio/*" => "sounds".into(),
        s => s.to_string(),
    };
    accept.split(',').map(str::trim).filter(|s| !s.is_empty()).map(word).collect::<Vec<_>>().join(", ")
}

/// Whether a file is one HTML's `accept` takes.
fn accepts(accept: &str, name: &str, kind: &str) -> bool {
    let (name, kind) = (name.to_lowercase(), kind.to_lowercase());
    let mut any = accept.split(',').map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()).peekable();
    any.peek().is_none()
        || any.any(|s| match s.strip_suffix("/*") {
            Some(family) => kind.split('/').next() == Some(family),
            None if s.starts_with('.') => name.ends_with(&s),
            None => kind == s,
        })
}

/// A file's size as the system says it: "1.2 MB".
fn bytes(n: f64) -> String {
    let (mut n, mut unit) = (n.max(0.), "B");
    for next in ["KB", "MB", "GB"] {
        if n < 1000. {
            break;
        }
        (n, unit) = (n / 1000., next);
    }
    format!("{} {unit}", jot_runtime::format::grouped(n, 0, 1))
}

// ---------------------------------------------------------------- colors

/// The colors a picker lists, or Jot's. An all-digit hex reads as a number in Jot, and gets its zeros back.
fn palette(n: &Node) -> Vec<String> {
    let listed: Vec<String> = n.options.iter().filter(|o| !FLAGS.contains(&o.as_str())).map(|o| zeros(o)).collect();
    if listed.is_empty() { PALETTE.map(str::to_string).into() } else { listed }
}

fn zeros(s: &str) -> String {
    if s.len() < 6 && s.len() != 3 && !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) { format!("{s:0>6}") } else { s.into() }
}

/// Six (or eight) upper-case digits, to compare two colors however each is written; none when it isn't hex.
fn hex_of(s: &str) -> Option<String> {
    let s = zeros(s.trim().trim_start_matches('#'));
    if !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    match s.len() {
        3 | 4 => Some(s.chars().flat_map(|c| [c, c]).collect::<String>().to_uppercase()),
        6 | 8 => Some(s.to_uppercase()),
        _ => None,
    }
}

fn css(s: &str) -> String {
    hex_of(s).map_or_else(|| s.into(), |hex| format!("#{hex}"))
}

/// A typed color as its picker writes one: among swatches, as the list has it or in the list's spelling.
fn as_listed(n: &Node, s: &str) -> String {
    let Some(hex) = hex_of(s) else { return s.into() };
    if !n.flag("swatches") && !n.options.iter().any(|o| o == "swatches") {
        return format!("#{}", hex.to_lowercase());
    }
    let all: Vec<String> = palette(n).into_iter().filter(|p| hex_of(p).is_some()).collect();
    let has = |what: &dyn Fn(char) -> bool| all.iter().any(|p| p.contains(what));
    let lower = has(&|c| c.is_ascii_lowercase()) && !has(&|c| c.is_ascii_uppercase());
    let spelled = || format!("{}{}", if has(&|c| c == '#') { "#" } else { "" }, if lower { hex.to_lowercase() } else { hex.clone() });
    all.iter().find(|p| hex_of(p).as_ref() == Some(&hex)).cloned().unwrap_or_else(spelled)
}

/// Hue (0 to 360), saturation and brightness (0 to 1).
type Hsv = (f32, f32, f32);

/// The color a picker is on. Its hue is kept beside it: grey and black have none, and it'd be lost through them.
fn hsv(ui: &Ui, id: &str, n: &Node, at: &At) -> Hsv {
    let now = one_of(&ui.value(n, at));
    let kept = ui.held(&format!("{id}.hsv"));
    let part = |k: usize| number(&kept.value[k]).map(|v| v as f32);
    match (part(0), part(1), part(2)) {
        (Some(h), Some(s), Some(v)) if kept.words == now => (h, s, v),
        _ => Rgb::of(&css(&now)).or_else(|| Rgb::of(PALETTE[5])).map_or((0., 0., 0.), Rgb::hsv),
    }
}

fn mix(ui: &mut Ui, id: &str, n: &Node, at: &At, (h, s, v): Hsv) {
    let (h, s, v) = (h.clamp(0., 359.9), s.clamp(0., 1.), v.clamp(0., 1.));
    let hex = Rgb::from_hsv(h, s, v).hex();
    let kept = ui.hold(&format!("{id}.hsv"));
    (kept.value, kept.words) = (json!([h, s, v]), hex.clone());
    ui.put(n, at, Value::String(hex));
}

// ---------------------------------------------------------------- shapes the house paints

const STILL: [f32; 6] = [1., 0., 0., 1., 0., 0.];
const WHITE: &str = "#ffffff";

/// A box's outline, or a hole's in another when `back`.
fn boxed(x: f32, y: f32, w: f32, h: f32, back: bool) -> Vec<f32> {
    let (a, b) = if back { ((x, y + h), (x + w, y)) } else { ((x + w, y), (x, y + h)) };
    vec![0., x, y, 1., a.0, a.1, 1., x + w, y + h, 1., b.0, b.1, 3.]
}

/// An oval's outline in a box, or a hole's.
fn oval(x: f32, y: f32, w: f32, h: f32, back: bool) -> Vec<f32> {
    let (rx, ry) = (w / 2., h / 2. * if back { -1. } else { 1. });
    let (cx, cy) = (x + rx, y + h / 2.);
    // How far a quarter circle's handles are along its sides.
    let k = 0.552_3;
    let mut d = vec![0., cx + rx, cy];
    for (px, py, qx, qy) in [(1., 0., 0., 1.), (0., 1., -1., 0.), (-1., 0., 0., -1.), (0., -1., 1., 0.)] {
        d.extend([2., cx + rx * (px + qx * k), cy + ry * (py + qy * k), cx + rx * (qx + px * k), cy + ry * (qy + py * k), cx + rx * qx, cy + ry * qy]);
    }
    d.push(3.);
    d
}

fn fill(d: Vec<f32>, ink: Ink) -> Op {
    Op::Fill { d: d.into(), ink, alpha: None }
}

/// The thumb on an area or a track: a white ring, dark round it so it shows on white.
fn thumb(f: &Frame, x: f32, y: f32) -> Vec<Op> {
    let r = 7f32.min(f.h / 2.);
    let (x, y) = (x.clamp(r, (f.w - r).max(r)), y.clamp(r, (f.h - r).max(r)));
    let ring = |out: f32, inn: f32, ink: &str| {
        let mut d = oval(x - out, y - out, out * 2., out * 2., false);
        d.extend(oval(x - inn, y - inn, inn * 2., inn * 2., true));
        fill(d, Ink::Flat(ink.into()))
    };
    vec![ring(r, r - 3., "#00000066"), ring(r - 0.5, r - 2.5, WHITE)]
}

/// A hue, whiter to the left and blacker down.
fn area_of(f: &Frame, (h, s, v): Hsv) -> Drawing {
    let over = |line: [f32; 4], from: &str, to: &str| fill(boxed(0., 0., f.w, f.h, false), Ink::Linear { linear: line, stops: [(0., from.into()), (1., to.into())].into(), m: STILL });
    let mut ops = vec![
        fill(boxed(0., 0., f.w, f.h, false), Ink::Flat(Rgb::from_hsv(h, 1., 1.).hex().into())),
        over([0., 0., f.w, 0.], WHITE, "#ffffff00"),
        over([0., 0., 0., f.h], "#00000000", "#000000"),
    ];
    ops.extend(thumb(f, s * f.w, (1. - v) * f.h));
    Drawing { ops, again: None }
}

/// Every hue, from red round to red.
fn hues_of(f: &Frame, h: f32) -> Drawing {
    let stops = (0..=6u8).map(|k| (f32::from(k) / 6., Rgb::from_hsv(f32::from(k % 6) * 60., 1., 1.).hex().into())).collect();
    let mut ops = vec![fill(boxed(0., 0., f.w, f.h, false), Ink::Linear { linear: [0., 0., f.w, 0.], stops, m: STILL })];
    ops.extend(thumb(f, h / 360. * f.w, f.h / 2.));
    Drawing { ops, again: None }
}

// ---------------------------------------------------------------- what's wrong with a value

fn nothing_in(v: &Value) -> bool {
    blank(v) || *v == Value::Bool(false) || v.as_array().is_some_and(Vec::is_empty)
}

/// An address as a browser takes one: words, an @, and a host's names.
fn email(s: &str) -> bool {
    s.split_once('@').is_some_and(|(who, host)| {
        let name = |p: &str| !p.is_empty() && p.chars().all(|c| c.is_alphanumeric() || c == '-') && !p.starts_with('-') && !p.ends_with('-');
        !who.is_empty() && !who.contains(char::is_whitespace) && host.split('.').all(name)
    })
}

fn url(s: &str) -> bool {
    s.split_once(':').is_some_and(|(scheme, rest)| {
        let named = scheme.starts_with(char::is_alphabetic) && scheme.chars().all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c));
        named && !rest.trim_start_matches('/').is_empty() && !s.contains(char::is_whitespace)
    })
}

fn counted(n: usize, word: &str) -> String {
    format!("{n} {word}{}", if n == 1 { "" } else { "s" })
}

/// How long a code is.
fn long(ui: &Ui, n: &Node, at: &At) -> usize {
    ["length", "max"].iter().find_map(|k| number(&ui.store.prop(n, k, at))).unwrap_or(6.).clamp(1., 12.) as usize
}

fn flagged(ui: &Ui, n: &Node, at: &At, name: &str) -> bool {
    n.options.iter().any(|o| o == name) || truthy(&ui.store.prop(n, name, at))
}

/// What Jot files as style and a control means as its own: a file's `size:`, a cut's `aspect:`.
fn sized(ui: &Ui, n: &Node, at: &At, name: &str) -> Value {
    n.prop(name).or_else(|| n.style.get(name)).map(|e| ui.store.eval(e, at).into_owned()).unwrap_or_default()
}

/// What's wrong with what a control holds, in a few words.
fn flaw(ui: &Ui, n: &Node, at: &At, required: bool) -> Option<String> {
    let value = ui.value(n, at);
    if nothing_in(&value) {
        return (required || flagged(ui, n, at, "required")).then(|| "Required".into());
    }
    let words = text(&value);
    let count = words.chars().count();
    let of = |k: &str| number(&ui.store.prop(n, k, at)).map(|n| n.max(0.) as usize);
    match n.kind.as_str() {
        "input" | "textarea" | "password" => {
            let kind = ["kind", "type"].iter().map(|k| ui.store.said(n, k, at)).find(|k| !k.is_empty()).unwrap_or_default();
            match kind.as_str() {
                "email" if !email(&words) => Some("Not an email address".into()),
                "url" if !url(&words) => Some("Not a web address".into()),
                _ => match (of("min"), of("max")) {
                    (Some(least), _) if count < least => Some(format!("At least {}", counted(least, "character"))),
                    (_, Some(most)) if count > most => Some(format!("At most {}", counted(most, "character"))),
                    _ => None,
                },
            }
        }
        "otp" => Some(long(ui, n, at)).filter(|all| count < *all).map(|all| format!("All {all} characters")),
        _ => None,
    }
}

/// A value that's wrong: the control that holds it (none: a `field` with nothing to write in).
struct Wrong {
    /// The view that says so.
    said: String,
    control: String,
}

/// What a control in a `field` takes from it.
#[derive(Clone, Default)]
struct Asked {
    field: Option<String>,
    required: bool,
}

/// Whether an element is drawn, and not off.
fn used(ui: &Ui, n: &Node, at: &At) -> bool {
    let holds = |k: &str| n.prop(k).map(|e| truthy(&ui.store.eval(e, at)));
    holds("when") != Some(false) && holds("unless") != Some(true) && !flagged(ui, n, at, "disabled")
}

/// The controls a `field` is round, as they are now.
fn controls_in(ui: &Ui, n: &Rc<Node>, at: &At, out: &mut Vec<(Rc<Node>, At)>) {
    let mut each = |at: &At| {
        for k in n.kids.iter().filter(|k| k.kind != "field" && used(ui, k, at)) {
            if CONTROLS.contains(&k.kind.as_str()) {
                out.push((k.clone(), at.clone()));
            } else {
                controls_in(ui, k, at, out);
            }
        }
    };
    match ui.store.items(n, at) {
        Some(rows) => rows.iter().for_each(|row| each(&row.at)),
        None => each(at),
    }
}

/// Goes through a widget's controls as they are now, and says which are wrong.
fn wrongs(ui: &Ui, n: &Rc<Node>, at: &At, asked: &Asked, out: &mut Vec<Wrong>, scopes: &mut HashSet<String>) {
    if !used(ui, n, at) {
        return;
    }
    let id = at.name(&n.key);
    let mut asked = asked.clone();
    match n.kind.as_str() {
        "card" | "section" | "fieldset" | "dialog" | "drawer" | "popover" => {
            scopes.insert(id);
        }
        "field" => {
            if !blank_error(ui, n, at) {
                out.push(Wrong { said: id.clone(), control: String::new() });
            }
            asked = Asked { field: Some(id), required: flagged(ui, n, at, "required") };
        }
        // A bare `input` is checked only in a field, as Jot has it.
        kind if CONTROLS.contains(&kind) && (asked.field.is_some() || drawn_here(kind)) => {
            if flaw(ui, n, at, asked.required).is_some() {
                out.push(Wrong { said: asked.field.unwrap_or_else(|| id.clone()), control: id });
            }
            return;
        }
        _ => {}
    }
    match ui.store.items(n, at) {
        Some(rows) => rows.iter().for_each(|row| n.kids.iter().for_each(|k| wrongs(ui, k, &row.at, &asked, out, scopes))),
        None => n.kids.iter().for_each(|k| wrongs(ui, k, at, &asked, out, scopes)),
    }
}

/// The controls this file draws: they say themselves what's wrong with them.
fn drawn_here(kind: &str) -> bool {
    !matches!(kind, "input" | "select" | "segmented" | "checkbox" | "switch")
}

fn blank_error(ui: &Ui, n: &Node, at: &At) -> bool {
    nothing_in(&ui.store.prop(n, "error", at))
}

/// Whether a key sends the form it's in.
fn sends(ui: &Ui, n: &Node, at: &At) -> bool {
    ui.store.said(n, "type", at) == "submit" || n.events.iter().any(|e| e.name.starts_with("submit"))
}

/// The views on the way to one, itself last.
fn trail<'v>(v: &'v View, id: &str, way: &mut Vec<&'v View>) -> bool {
    way.push(v);
    if v.id == id || v.kids.iter().any(|k| trail(k, id, way)) {
        return true;
    }
    way.pop();
    false
}

/// What's drawn in a view, but for what's in something shut.
fn seen<'v>(v: &'v View, out: &mut HashSet<&'v str>) {
    out.insert(&v.id);
    let kids = match v.part {
        Part::Modal { open: false, .. } | Part::Toast { open: false, .. } => 0,
        Part::Popup { open: false, .. } => 1,
        _ => v.kids.len(),
    };
    v.kids.iter().take(kids).for_each(|k| seen(k, out));
}

/// A `!submit` key is held back while a control in its card, section or fieldset (else the widget) is wrong:
/// each says what's wrong with it, and the first takes the keyboard.
pub(crate) fn held_back(ui: &mut Ui, n: &Node, at: &At) -> bool {
    let Some(root) = ui.tree.root.clone().filter(|_| sends(ui, n, at)) else { return false };
    let (mut wrong, mut scopes) = (vec![], HashSet::new());
    wrongs(ui, &root, &At::default(), &Asked::default(), &mut wrong, &mut scopes);
    let view = ui.view();
    let mut way = vec![];
    trail(&view, &at.name(&n.key), &mut way);
    let scope = way.iter().rev().find(|v| scopes.contains(&v.id)).copied().unwrap_or(&view);
    let mut here = HashSet::new();
    seen(scope, &mut here);
    wrong.retain(|w| here.contains(w.said.as_str()));
    for w in wrong.iter().filter(|w| !w.control.is_empty()) {
        ui.hold(&format!("{}.left", w.control)).open = true;
    }
    if let Some(w) = wrong.iter().find(|w| !w.control.is_empty()) {
        enters(ui, &w.control);
    }
    !wrong.is_empty()
}

/// The first view in a control that takes the keyboard.
fn lands(v: &View) -> Option<&str> {
    let takes = match v.part {
        Part::Field(_) | Part::Select { .. } | Part::Segmented { .. } | Part::Slider { .. } | Part::When { .. } | Part::Switch { .. } | Part::Check { .. } | Part::Key { .. } => true,
        _ => v.on.press || v.on.files.is_some(),
    };
    // Quiet ones are only reached by the arrows, from the one that's a stop.
    if (takes || v.on.focus.is_some()) && v.on.focus != Some(Focus::Quiet) && !v.said.off { Some(&v.id) } else { v.kids.iter().find_map(lands) }
}

/// The keyboard goes to a control: to the part of it that takes one. Whether it's drawn.
fn enters(ui: &mut Ui, id: &str) -> bool {
    let view = ui.view();
    let mut way = vec![];
    let there = trail(&view, id, &mut way);
    if let Some(to) = way.last().filter(|_| there).and_then(|v| lands(v)) {
        focus(ui, to.to_string());
    }
    there
}

/// A view in another, however deep.
fn within<'v>(v: &'v mut View, id: &str) -> Option<&'v mut View> {
    if v.id == id {
        return Some(v);
    }
    v.kids.iter_mut().find_map(|k| within(k, id))
}

// ---------------------------------------------------------------- days

fn day(s: &str) -> Option<Date> {
    s.get(..10)?.parse().ok()
}

/// Today, where the widget is shown.
fn today(ui: &Ui) -> Date {
    jiff::Timestamp::from_millisecond(ui.now as i64).unwrap_or_default().to_zoned(ui.env.time_zone()).date()
}

/// `min:` or `max:` of a day or a time, "today" as its date.
fn bound(ui: &Ui, n: &Node, at: &At, name: &str) -> String {
    match ui.store.said(n, name, at).as_str() {
        "today" => today(ui).to_string(),
        words => words.into(),
    }
}

/// The two ends of a range of days: those it holds, else what's chosen of them so far.
fn ends_of(ui: &Ui, id: &str, n: &Node, at: &At) -> [String; 2] {
    let two = |v: &Value| <[String; 2]>::try_from(list_of(v)).ok();
    two(&ui.value(n, at)).or_else(|| two(&ui.held(&format!("{id}.ends")).value)).unwrap_or_default()
}

/// One end of a range is chosen. It holds the two once it has both; the other follows one that passes it.
fn ends(ui: &mut Ui, id: &str, n: &Rc<Node>, at: &At, k: usize, to: String) {
    let mut both = ends_of(ui, id, n, at);
    if both[k] == to {
        return;
    }
    both[k] = to;
    if both.iter().all(|e| !e.is_empty()) {
        if both[0] > both[1] {
            both[1 - k] = both[k].clone();
        }
        ui.hold(&format!("{id}.ends")).value = Value::Null;
        choose(ui, n, at, written(both));
    } else {
        ui.hold(&format!("{id}.ends")).value = written(both);
        ui.put(n, at, json!([]));
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    One,
    Range,
    Many,
}

/// How a calendar is set: what it chooses, how much it shows, and the days it lets be chosen.
struct Cal {
    mode: Mode,
    months: i32,
    /// The weekday its weeks start on, from Sunday.
    week: i32,
    min: Option<Date>,
    max: Option<Date>,
}

impl Cal {
    fn of(ui: &Ui, n: &Node, at: &At) -> Cal {
        let is = |name: &str| ui.store.said(n, "mode", at) == name || flagged(ui, n, at, name);
        let of = |k: &str| number(&ui.store.prop(n, k, at)).map(|v| v as i32);
        Cal {
            mode: if is("range") { Mode::Range } else if is("multiple") { Mode::Many } else { Mode::One },
            months: of("months").unwrap_or(1).clamp(1, 3),
            week: of("week").unwrap_or(0).rem_euclid(7),
            min: day(&bound(ui, n, at, "min")),
            max: day(&bound(ui, n, at, "max")),
        }
    }

    fn blocks(&self, d: Date) -> bool {
        self.min.is_some_and(|min| d < min) || self.max.is_some_and(|max| d > max)
    }

    fn within(&self, d: Date) -> Date {
        let d = self.min.map_or(d, |min| d.max(min));
        self.max.map_or(d, |max| d.min(max))
    }

    fn chosen(&self, ui: &Ui, n: &Node, at: &At) -> Vec<Date> {
        let v = ui.value(n, at);
        let mut days: Vec<Date> = if self.mode == Mode::One { day(&one_of(&v)).into_iter().collect() } else { list_of(&v).iter().filter_map(|s| day(s)).collect() };
        days.sort();
        if self.mode == Mode::Range && days.len() != 2 { vec![] } else { days }
    }

    /// The first day of the first month it shows: where it was turned to, else `month:`, what's chosen, or today.
    fn month(&self, ui: &Ui, id: &str, n: &Node, at: &At) -> Date {
        let turned = ui.held(&format!("{id}.month")).at.as_deref().and_then(day);
        let first = turned.or_else(|| day(&format!("{}-01", ui.store.said(n, "month", at)))).or_else(|| self.chosen(ui, n, at).first().copied());
        first.unwrap_or_else(|| self.within(today(ui))).first_of_month()
    }

    fn end(&self, month: Date) -> Date {
        month.saturating_add((self.months - 1).months()).last_of_month()
    }

    /// The day the keyboard is on: the one it was moved to, else one that's chosen, today, or the first there is.
    fn lit(&self, ui: &Ui, id: &str, n: &Node, at: &At) -> Date {
        let month = self.month(ui, id, n, at);
        let shows = |d: &Date| *d >= month && *d <= self.end(month) && !self.blocks(*d);
        let moved = ui.held(&format!("{id}.lit")).at.as_deref().and_then(day);
        moved.into_iter().chain(self.chosen(ui, n, at)).chain([today(ui)]).find(shows).unwrap_or_else(|| self.within(month))
    }

    /// The days a range covers now, while its end is still to be chosen too.
    fn covers(&self, ui: &Ui, id: &str, n: &Node, at: &At) -> Option<(Date, Date)> {
        let Some(from) = begun(ui, id) else {
            return match self.chosen(ui, n, at).as_slice() {
                [a, b] if self.mode == Mode::Range => Some((*a, *b)),
                _ => None,
            };
        };
        let to = ui.held(&format!("{id}.to")).at.as_deref().and_then(day).filter(|d| !self.blocks(*d)).unwrap_or(from);
        Some((from.min(to), from.max(to)))
    }
}

/// The day a range starts at, while its end is still to be chosen.
fn begun(ui: &Ui, id: &str) -> Option<Date> {
    ui.held(&format!("{id}.from")).at.as_deref().and_then(day)
}

/// The keyboard goes to a day, its month brought into sight.
fn go_to(ui: &mut Ui, id: &str, n: &Node, at: &At, to: Date) {
    let cal = Cal::of(ui, n, at);
    let (to, month) = (cal.within(to), cal.month(ui, id, n, at));
    let turn = if to < month { Some(to.first_of_month()) } else { (to > cal.end(month)).then(|| to.first_of_month().saturating_sub((cal.months - 1).months())) };
    if let Some(month) = turn {
        ui.hold(&format!("{id}.month")).at = Some(month.to_string());
    }
    ui.hold(&format!("{id}.lit")).at = Some(to.to_string());
    if begun(ui, id).is_some() {
        ui.hold(&format!("{id}.to")).at = Some(to.to_string());
    }
    focus(ui, format!("{id}.{to}"));
}

/// A day is pressed: chosen, added or taken away, or one end of a range.
fn day_picked(ui: &mut Ui, id: &str, n: &Rc<Node>, at: &At, d: Date) {
    let cal = Cal::of(ui, n, at);
    // The month stays where it is as what's chosen changes.
    let month = cal.month(ui, id, n, at);
    let shown = d >= month && d <= cal.end(month);
    ui.hold(&format!("{id}.month")).at = Some(if shown { month } else { d.first_of_month() }.to_string());
    ui.hold(&format!("{id}.lit")).at = Some(d.to_string());
    let days = cal.chosen(ui, n, at);
    match cal.mode {
        Mode::One if days == [d] => {}
        Mode::One => choose(ui, n, at, Value::String(d.to_string())),
        Mode::Many => {
            let mut days: Vec<Date> = if days.contains(&d) { days.into_iter().filter(|x| *x != d).collect() } else { days.into_iter().chain([d]).collect() };
            days.sort();
            choose(ui, n, at, written(days.iter().map(Date::to_string)));
        }
        Mode::Range => {
            let from = begun(ui, id);
            ui.hold(&format!("{id}.to")).at = None;
            ui.hold(&format!("{id}.from")).at = from.is_none().then(|| d.to_string());
            if let Some(from) = from {
                choose(ui, n, at, written([from.min(d), from.max(d)].map(|d| d.to_string())));
            }
        }
    }
}

/// A day as it's drawn.
struct Day {
    /// Of the month before, or the next.
    out: bool,
    on: bool,
    between: bool,
    lit: bool,
    off: bool,
}

// ---------------------------------------------------------------- a cut of a picture

/// What's kept of a picture, in its own pixels as it lies turned.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Crop {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    turn: Turn,
}

impl Crop {
    fn of(v: &Value) -> Option<Crop> {
        let of = |k: &str| number(&v[k]);
        let turn = Turn { by: (of("rotation").unwrap_or(0.) / 90.).round().rem_euclid(4.) as u16 * 90, across: truthy(&v["flipX"]), down: truthy(&v["flipY"]) };
        Some(Crop { x: of("x")?, y: of("y")?, w: of("width")?, h: of("height")?, turn }).filter(|c| c.w > 0. && c.h > 0.)
    }

    fn value(self) -> Value {
        json!({ "x": num(self.x), "y": num(self.y), "width": num(self.w), "height": num(self.h), "rotation": self.turn.by, "flipX": self.turn.across, "flipY": self.turn.down })
    }

    /// To whole pixels, so big about a point, kept in what's `shown`.
    fn about(self, (x, y): (f64, f64), (w, h): (f64, f64), shown: (f64, f64)) -> Crop {
        let (w, h) = (w.round().max(1.), h.round().max(1.));
        Crop { x: (x - w / 2.).round().clamp(0., (shown.0 - w).max(0.)), y: (y - h / 2.).round().clamp(0., (shown.1 - h).max(0.)), w, h, ..self }
    }

    fn middle(self) -> (f64, f64) {
        (self.x + self.w / 2., self.y + self.h / 2.)
    }
}

/// The largest a picture may be drawn over what's kept of it.
const DEEPEST: f64 = 10.;

/// A picture and how it may be cut: its own size, the shape its cut keeps, and whether it moves under a frame that
/// doesn't.
struct Cut {
    pic: (f64, f64),
    ratio: Option<f64>,
    frame: bool,
}

impl Cut {
    /// None until the picture has loaded.
    fn of(ui: &Ui, id: &str, n: &Node, at: &At) -> Option<Cut> {
        let pic = ui.held(&format!("{id}.pic"));
        let size = |k: usize| number(&pic.value[k]).filter(|v| *v >= 1.);
        let said = |k: &str| ratio(&text(&sized(ui, n, at, k))).map(f64::from);
        if pic.words != ui.store.said(n, "src", at) {
            return None;
        }
        Some(Cut {
            pic: (size(0)?, size(1)?),
            ratio: said("aspect").or_else(|| said("ratio")).or_else(|| flagged(ui, n, at, "circle").then_some(1.)),
            frame: flagged(ui, n, at, "frame"),
        })
    }

    /// The picture's size as it lies turned.
    fn shown(&self, turn: Turn) -> (f64, f64) {
        if turn.by.is_multiple_of(180) { self.pic } else { (self.pic.1, self.pic.0) }
    }

    /// The most of it a cut of a shape can keep.
    fn whole(&self, turn: Turn, ratio: Option<f64>) -> (f64, f64) {
        let (w, h) = self.shown(turn);
        ratio.map_or((w, h), |r| (w.min(h * r), w.min(h * r) / r))
    }

    /// The least: a tenth, and never under a pixel.
    fn least(&self, turn: Turn, ratio: Option<f64>) -> (f64, f64) {
        let (w, h) = self.whole(turn, ratio);
        match ratio {
            None => ((w / DEEPEST).max(1.), (h / DEEPEST).max(1.)),
            Some(r) => {
                let w = (w / DEEPEST).max(1.).max(r);
                (w, w / r)
            }
        }
    }

    /// Where a cut starts: the middle of the picture, most of it, or all that fits in a `frame`.
    fn first(&self) -> Crop {
        let turn = Turn::default();
        let (w, h) = self.whole(turn, self.ratio);
        let k = if self.frame { 1. } else { 0.8 };
        Crop::default().about((self.pic.0 / 2., self.pic.1 / 2.), (w * k, h * k), self.pic)
    }

    /// What it holds now, brought inside the picture; where it starts while it holds nothing.
    fn crop(&self, ui: &Ui, n: &Node, at: &At) -> Crop {
        let Some(c) = Crop::of(&ui.value(n, at)) else { return self.first() };
        let (whole, least) = (self.whole(c.turn, self.ratio), self.least(c.turn, self.ratio));
        let mut size = (c.w.clamp(least.0, whole.0), c.h.clamp(least.1, whole.1));
        if let Some(r) = self.ratio.filter(|r| (c.w / r - c.h).abs() > 1. || size.0 != c.w) {
            let w = size.0.min(size.1 * r);
            size = (w, w / r);
        }
        let shown = self.shown(c.turn);
        let (w, h) = (size.0.round().max(1.), size.1.round().max(1.));
        Crop { x: c.x.round().clamp(0., (shown.0 - w).max(0.)), y: c.y.round().clamp(0., (shown.1 - h).max(0.)), w, h, turn: c.turn }
    }

    fn moved(&self, c: Crop, dx: f64, dy: f64) -> Crop {
        let (w, h) = self.shown(c.turn);
        Crop { x: (c.x + dx).round().clamp(0., (w - c.w).max(0.)), y: (c.y + dy).round().clamp(0., (h - c.h).max(0.)), ..c }
    }

    /// Pulled by an edge or a corner ("n", "se"), the side across from it staying where it is.
    fn pulled(&self, c: Crop, grip: &str, dx: f64, dy: f64, keep: bool) -> Crop {
        let ratio = self.ratio.or(keep.then_some(c.w / c.h));
        let (all, least) = (self.shown(c.turn), self.least(c.turn, ratio));
        let (west, east, north, south) = (grip.contains('w'), grip.contains('e'), grip.contains('n'), grip.contains('s'));
        // The room there is to grow into: to the picture's edge, or both ways from the middle.
        let room = |least_side: bool, most_side: bool, x: f64, w: f64, all: f64| if least_side { x + w } else if most_side { all - x } else { 2. * (x + w / 2.).min(all - x - w / 2.) };
        let (room_w, room_h) = (room(west, east, c.x, c.w, all.0), room(north, south, c.y, c.h, all.1));
        let mut w = if west { c.w - dx } else if east { c.w + dx } else { c.w };
        let mut h = if north { c.h - dy } else if south { c.h + dy } else { c.h };
        match ratio {
            Some(r) => {
                // At a corner, the way it's pulled the most leads.
                let across = (west || east) && !((north || south) && (h / c.h - 1.).abs() > (w / c.w - 1.).abs());
                w = if across { w } else { h * r };
                w = w.min(room_w).min(room_h * r).max(least.0);
                h = w / r;
            }
            None => {
                w = w.min(room_w).max(least.0);
                h = h.min(room_h).max(least.1);
            }
        }
        let place = |back: bool, on: bool, x: f64, was: f64, now: f64| if back { x + was - now } else if on { x } else { x + (was - now) / 2. };
        let (x, y) = (place(west, east, c.x, c.w, w), place(north, south, c.y, c.h, h));
        let (w, h) = (w.round(), h.round());
        Crop { x: x.round().clamp(0., (all.0 - w).max(0.)), y: y.round().clamp(0., (all.1 - h).max(0.)), w, h, ..c }
    }

    fn zoom(&self, c: Crop) -> f64 {
        let (w, h) = self.shown(c.turn);
        (w / c.w).min(h / c.h).max(1.)
    }

    /// The most it zooms to.
    fn deepest(&self, c: Crop) -> f64 {
        let ratio = Some(self.ratio.unwrap_or(c.w / c.h));
        let (whole, least) = (self.whole(c.turn, ratio), self.least(c.turn, ratio));
        (whole.0 / least.0).min(whole.1 / least.1).max(1.)
    }

    /// Zoomed so far, what's at a point staying under it.
    fn zoomed(&self, c: Crop, to: f64, (x, y): (f64, f64)) -> Crop {
        let whole = self.whole(c.turn, Some(self.ratio.unwrap_or(c.w / c.h)));
        let to = to.clamp(1., self.deepest(c));
        let (w, h) = (whole.0 / to, whole.1 / to);
        let middle = (x - (x - c.x) / c.w * w + w / 2., y - (y - c.y) / c.h * h + h / 2.);
        c.about(middle, (w, h), self.shown(c.turn))
    }

    /// The picture turned a quarter, what's kept of it turned with it.
    fn turned(&self, c: Crop, back: bool) -> Crop {
        let (w, h) = self.shown(c.turn);
        let (x, y) = if back { (c.y, w - c.x - c.w) } else { (h - c.y - c.h, c.x) };
        let turn = Turn { by: (c.turn.by + if back { 270 } else { 90 }) % 360, across: c.turn.down, down: c.turn.across };
        let next = Crop { x, y, w: c.h, h: c.w, turn };
        let Some(r) = self.ratio else { return next };
        let whole = self.whole(turn, Some(r));
        let zoom = self.zoom(c).min(self.deepest(next));
        next.about(next.middle(), (whole.0 / zoom, whole.1 / zoom), self.shown(turn))
    }

    fn flipped(&self, c: Crop) -> Crop {
        Crop { x: self.shown(c.turn).0 - c.x - c.w, turn: Turn { across: !c.turn.across, ..c.turn }, ..c }
    }
}

/// How many points a pixel of the picture takes on the screen.
fn scale(ui: &Ui, id: &str, cut: &Cut, c: Crop) -> f64 {
    let wide = ui.held(&format!("{id}.box")).size.map_or(0., |b| f64::from(b[2]));
    let over = if cut.frame { c.w } else { cut.shown(c.turn).0 };
    if wide > 0. { wide / over } else { 1. }
}

/// What's cut is moved, zoomed or turned: seen at once, and told to its actions once it settles.
fn cuts(ui: &mut Ui, id: &str, n: &Rc<Node>, at: &At, to: impl Fn(&Cut, Crop) -> Crop) {
    if let Some(cut) = Cut::of(ui, id, n, at) {
        let next = to(&cut, cut.crop(ui, n, at));
        moving(ui, id, n, at);
        ui.put(n, at, next.value());
    }
}

/// The same by a key or a pinch, settled once it rests. `k` pixels make a point, so a key moves what's seen.
fn nudges(ui: &mut Ui, id: &str, n: &Rc<Node>, at: &At, to: impl Fn(&Cut, Crop, f64) -> Crop) {
    let k = Cut::of(ui, id, n, at).map_or(1., |cut| (1. / scale(ui, id, &cut, cut.crop(ui, n, at))).round().max(1.));
    cuts(ui, id, n, at, |cut, c| to(cut, c, k));
    rests(ui, id, n, at);
}

fn share(of: f64) -> Option<Len> {
    Some(Len::Of { of: of as f32 })
}

/// What's kept is dragged: whole, or by one of its grips. Reckoned from where the drag began, so nothing's lost to
/// whole pixels on the way.
fn drags(ui: &mut Ui, id: &str, n: &Rc<Node>, at: &At, grip: &str, e: &Event) {
    let Event::Drag { phase, dx, dy, mods, .. } = e else { return };
    let key = format!("{id}.grip");
    match phase {
        Phase::Start => {
            let now = Cut::of(ui, id, n, at).map(|cut| cut.crop(ui, n, at).value());
            ui.hold(&key).value = now.unwrap_or_default();
        }
        Phase::Cancel => return undone(ui, id, n, at),
        Phase::Move | Phase::End => {}
    }
    let Some(from) = Crop::of(&ui.held(&key).value) else { return };
    let keep = mods.iter().any(|m| m == "shift");
    let (dx, dy) = (f64::from(*dx), f64::from(*dy));
    let k = Cut::of(ui, id, n, at).map_or(1., |cut| scale(ui, id, &cut, from));
    cuts(ui, id, n, at, |cut, _| match grip {
        "" if cut.frame => cut.moved(from, -dx / k, -dy / k),
        "" => cut.moved(from, dx / k, dy / k),
        grip => cut.pulled(from, grip, dx / k, dy / k, keep),
    });
    if *phase == Phase::End {
        ui.hold(&key).value = Value::Null;
        settled(ui, id, n, at);
    }
}

/// Dark over what's cut away, an outline round what's kept, and thirds across it while it moves.
fn shade_of(f: &Frame, place: [f32; 4], circle: bool, thirds: bool) -> Drawing {
    let [x, y, w, h] = [place[0] * f.w, place[1] * f.h, place[2] * f.w, place[3] * f.h];
    let line = |x: f32, y: f32, w: f32, h: f32| boxed(x, y, w, h, false);
    let mut dark = line(0., 0., f.w, f.h);
    dark.extend(if circle { oval(x, y, w, h, true) } else { boxed(x, y, w, h, true) });
    let mut edge = line(x, y, w, h);
    edge.extend(boxed(x + 1., y + 1., w - 2., h - 2., true));
    let mut ops = vec![fill(dark, Ink::Flat("#00000080".into())), fill(edge, Ink::Flat(WHITE.into()))];
    if thirds {
        let mut d = vec![];
        for k in [1. / 3., 2. / 3.] {
            d.extend(line(x + w * k, y, 1., h));
            d.extend(line(x, y + h * k, w, 1.));
        }
        ops.push(Op::Fill { d: d.into(), ink: Ink::Flat(WHITE.into()), alpha: Some(0.5) });
    }
    // Its corners, heavier: where it's pulled by.
    let long = 14f32.min(w / 3.).min(h / 3.);
    let mut marks = vec![];
    for (cx, cy, sx, sy) in [(x, y, 1., 1.), (x + w, y, -1., 1.), (x, y + h, 1., -1.), (x + w, y + h, -1., -1.)] {
        for (w, h) in [(long, 3.), (3., long)] {
            marks.extend(line(if sx > 0. { cx } else { cx - w }, if sy > 0. { cy } else { cy - h }, w, h));
        }
    }
    ops.push(fill(marks, Ink::Flat(WHITE.into())));
    Drawing { ops, again: None }
}

/// The grips of a cut, and what each is called. Corners last: they're over the edges.
const GRIPS: [(&str, &str); 8] = [
    ("n", "Top edge"),
    ("e", "Right edge"),
    ("s", "Bottom edge"),
    ("w", "Left edge"),
    ("nw", "Top left corner"),
    ("ne", "Top right corner"),
    ("sw", "Bottom left corner"),
    ("se", "Bottom right corner"),
];

impl Cx<'_> {
    // ---------------------------------------------------------------- round a control

    /// Off, or only to be read.
    fn still(&self, n: &Node, i: &In) -> bool {
        self.off(n, i) || self.on(n, "readonly", i)
    }

    /// What the `label for:#id` elsewhere in the widget calls a control.
    pub fn labelled_by(&self, n: &Node, i: &In) -> Option<String> {
        let id = n.id.as_ref()?;
        let mut out = None;
        self.ui.tree.root.as_ref()?.each(&mut |k| {
            if k.kind == "label" && out.is_none() && aim(k).as_ref() == Some(id) {
                out = Some(self.label(k, i));
            }
        });
        out
    }

    /// Keeps that a control was left, so that what's wrong with it can be said: an empty one waits to be sent.
    fn leaves(&mut self, n: &Rc<Node>, i: &In) {
        let (id, n, at) = (self.id(n, i), n.clone(), i.at.clone());
        self.hand(&id.clone(), move |ui, e| {
            let key = format!("{id}.left");
            if matches!(e, Event::Focus { on: false }) && !ui.held(&key).open && !nothing_in(&ui.value(&n, &at)) {
                ui.hold(&key).open = true;
            }
        });
    }

    /// What's wrong with a control that's been left, or sent.
    fn flawed(&self, n: &Node, i: &In, required: bool) -> Option<String> {
        self.ui.held(&format!("{}.left", self.id(n, i))).open.then(|| flaw(self.ui, n, &i.at, required)).flatten()
    }

    /// Under a control: what it's for, what its last call said went wrong, and what's wrong with its value (its
    /// `field` says that, when it's in one).
    fn ended(&mut self, n: &Rc<Node>, i: &In, mut v: View) -> View {
        let id = self.id(n, i);
        let s = self.sizes();
        let mut under = vec![];
        let sub = self.second(n, i);
        if !sub.is_empty() {
            let v = self.words(format!("{id}.sub"), sub, s.small, Some(&self.look.ink2));
            under.push(if i.alone() { v.style(|st| st.pad = [0., s.inset, 4., s.inset]) } else { v });
        }
        if !self.ui.error(&id).is_empty() {
            under.push(self.wrong(&id, self.ui.error(&id), i));
        }
        if !i.fielded {
            self.leaves(n, i);
            under.extend(self.flawed(n, i, false).map(|words| self.wrong(&format!("{id}.value"), &words, i)));
        }
        if under.is_empty() {
            return v;
        }
        // Its line goes under all of it.
        let line = v.style.paint.lines[2].take();
        let grow = v.style.grow;
        under.insert(0, v);
        View::down(format!("{id}.told"), 0., under).style(|st| (st.paint.lines[2], st.grow) = (line, grow))
    }

    /// A control taller than a line, its label over it.
    pub(super) fn beneath(&self, i: &In, label: &str, control: View) -> View {
        if label.is_empty() && !i.alone() {
            return control;
        }
        let id = control.id.clone();
        let mut kids = vec![control];
        if !label.is_empty() {
            let (kind, ink) = self.named_over();
            kids.insert(0, self.words(format!("{id}.label"), label, kind, Some(ink)));
        }
        self.stood(i, View::down(format!("{id}.line"), self.under_label(), kids))
    }

    /// Between a label and the control under it.
    fn under_label(&self) -> f32 {
        if self.phone() { 5. } else { 4. }
    }

    /// Room round a control and the label over it, where they're down the widget.
    fn stood(&self, i: &In, v: View) -> View {
        if !i.alone() {
            return v;
        }
        let (x, y) = (self.sizes().inset, if self.phone() { 8. } else { self.sizes().gap / 2. });
        self.line_under(i, v.style(|st| st.pad = [y, x, y, x]))
    }

    /// A control no wider than itself: at its line's end after its label, else at its start.
    fn beside(&self, i: &In, label: &str, control: View) -> View {
        if label.is_empty() { self.placed(i, control) } else { self.labelled(i, label, control, false) }
    }

    /// A day's or a time's pickers after their label, or under it where the widget is too narrow for both.
    fn pickers(&self, i: &In, label: &str, control: View) -> View {
        let (s, phone) = (self.sizes(), self.phone());
        let day = |v: &View| match v.part {
            Part::When { date, time, seconds, .. } => f32::from(u8::from(date)) * if phone { 122. } else { 90. } + f32::from(u8::from(time)) * if phone { 90. } else { 84. } + f32::from(u8::from(seconds)) * 22.,
            Part::Key { .. } => s.row,
            _ => s.gap,
        };
        let its = control.kids.iter().map(day).sum::<f32>();
        let words = wide(label, s.body).max(if phone { 72. } else { 64. });
        if self.ui.env.width.is_some_and(|w| w < words + s.gap + its + s.inset * 2.) { self.beneath(i, label, control) } else { self.beside(i, label, control) }
    }

    /// The field at the heart of a control, as `Field` says, its words from `draft` or its value.
    fn typist(&mut self, n: &Rc<Node>, i: &In, id: &str, words: String, f: Field) -> View {
        let still = self.still(n, i);
        let seq = self.seq(id, &words);
        let placeholder = if f.placeholder.is_empty() { self.said(n, "placeholder", i) } else { f.placeholder.clone() };
        let lines = if f.lines == (0, 0) { (1, 1) } else { f.lines };
        let fixed = still && !self.off(n, i);
        View::new(id, Part::Field(Field { value: words, seq, placeholder, lines, fixed, ..f })).said(|s| (s.label, s.off) = (self.name(n, i), still && !fixed))
    }

    // ---------------------------------------------------------------- words

    /// Keeps words as they're typed; its actions hear them when they're sent.
    fn keeps_words(&mut self, n: &Rc<Node>, i: &In) {
        if self.still(n, i) {
            return;
        }
        let (id, n, at) = (self.id(n, i), n.clone(), i.at.clone());
        self.hand(&id.clone(), move |ui, e| match e {
            Event::Change { value } => {
                ui.typed(&id, &text(value));
                ui.put(&n, &at, value.clone());
            }
            Event::Commit { value } => ui.fire(&n, &at, Press { value: value.clone(), ..Press::default() }),
            _ => {}
        });
    }

    /// A box that grows with its words; with `max:` it says how many are left.
    pub fn textarea(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let s = self.sizes();
        let words = text(&self.first(n, i)).into_owned();
        let count = words.chars().count();
        let most = self.num(n, "max", i).filter(|m| *m >= 1.).map(|m| m as u32);
        let rows = self.num(n, "rows", i).unwrap_or(3.).clamp(1., 40.) as u16;
        let mut v = self.typist(n, i, &id, words, Field { lines: (rows, 0), long: true, most, bare: self.bare(i), ..Field::default() });
        self.keeps_words(n, i);
        if let Some(most) = most {
            let left = (most as usize).saturating_sub(count);
            let ink = if left * 10 <= most as usize { &self.look.ink } else { &self.look.ink3 };
            let left = self.words(format!("{id}.count"), format!("{left} left"), s.figure, Some(ink)).style(|s| s.align = Some(Align::End));
            v = View::down(format!("{id}.both"), 2., vec![v, left]);
        }
        let label = self.label(n, i);
        let v = self.beneath(i, &label, v);
        Some(self.ended(n, i, v))
    }

    /// A secret, and a key that shows it.
    pub fn password(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let show = format!("{id}.show");
        let shown = self.ui.held(&show).open;
        let words = text(&self.first(n, i)).into_owned();
        let fills = if self.on(n, "new", i) { "new-password" } else { "current-password" };
        let field = self.typist(n, i, &id, words, Field { kind: if shown { FieldKind::Words } else { FieldKind::Secret }, fills: fills.into(), bare: i.alone() || self.phone(), ..Field::default() });
        self.keeps_words(n, i);
        let (glyph, name) = if shown { ("eye-off", "Hide password") } else { ("eye", "Show password") };
        let off = self.off(n, i);
        let key = self.only(&show, glyph, name).said(|s| s.off = off);
        if !off {
            self.on_press(&show.clone(), move |ui| {
                let h = ui.hold(&show);
                h.open = !h.open;
            });
        }
        let mut both = View::across(format!("{id}.both"), 4., vec![field.style(|s| s.grow = 1.), key]);
        if self.phone() {
            both = self.in_a_box(both).style(|s| s.pad[1] = 4.);
        }
        let label = self.label(n, i);
        let v = self.labelled(i, &label, both, true);
        Some(self.ended(n, i, v))
    }

    /// A one-time code: one field, so the system can fill it, that sends itself once it's full.
    pub fn otp(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let all = long(self.ui, n, &i.at);
        let (letters, any) = (self.on(n, "letters", i), self.on(n, "alphanumeric", i));
        let words = text(&self.first(n, i)).into_owned();
        let placeholder = Some(self.said(n, "placeholder", i)).filter(|p| !p.is_empty()).unwrap_or_else(|| "·".repeat(all));
        // A phone's keyboard for a code has only digits.
        let fills = if letters || any { "" } else { "one-time-code" };
        let wide = all as f32 * self.sizes().body.size + 24.;
        let v = self.typist(n, i, &id, words, Field { placeholder, most: Some(all as u32), mono: true, align: TextAlign::Center, fills: fills.into(), ..Field::default() }).style(|s| (s.w, s.keep) = (Some(Len::Pt(wide)), true));
        if !self.still(n, i) {
            let (id, n, at) = (id.clone(), n.clone(), i.at.clone());
            let fits = move |c: &char| if letters { c.is_alphabetic() } else if any { c.is_alphanumeric() } else { c.is_ascii_digit() };
            self.hand(&id.clone(), move |ui, e| {
                let (Event::Change { value } | Event::Commit { value }) = e else { return };
                let typed = text(value);
                let code: String = typed.chars().filter(fits).take(all).collect();
                let new = *text(&ui.value(&n, &at)) != code;
                ui.typed(&id, &typed);
                if new {
                    ui.put(&n, &at, Value::String(code.clone()));
                } else if *typed != code {
                    ui.touch();
                }
                if code.chars().count() == all && (new || matches!(e, Event::Commit { .. })) {
                    ui.fire(&n, &at, Press { value: Value::String(code), ..Press::default() });
                }
            });
        }
        let label = self.label(n, i);
        let v = self.beside(i, &label, v);
        Some(self.ended(n, i, v))
    }

    // ---------------------------------------------------------------- numbers

    /// A number to type, or step with its keys; dragging its label steps it too.
    pub fn number(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let still = self.still(n, i);
        let steps = Steps::of(self.ui, n, &i.at);
        let value = number(&self.first(n, i));
        let words = draft(self.ui, &id, &figure(value));
        let wide = if self.phone() { 72. } else { 56. };
        let mut field = self.typist(n, i, &id, words, Field { kind: FieldKind::Number, align: TextAlign::Center, ..Field::default() }).style(|s| (s.w, s.keep) = (Some(Len::Pt(wide)), true));
        let mut kids = vec![];
        for (key, glyph, name, by) in [("less", "minus", "Decrease", -1.), ("more", "plus", "Increase", 1.)] {
            let key = format!("{id}.{key}");
            let end = still || value.is_some_and(|v| if by < 0. { v <= steps.least } else { v >= steps.last() });
            kids.push(self.only(&key, glyph, name).on(|o| o.again = true).said(|s| s.off = end));
            if !end {
                let (id, n, at) = (id.clone(), n.clone(), i.at.clone());
                self.hand(&key, move |ui, e| {
                    if let Event::Press { mods } = e {
                        stepped(ui, &id, &n, &at, if mods.iter().any(|m| m == "shift") { by * 10. } else { by });
                    }
                });
            }
        }
        if !still {
            field.on.keys = MODS.iter().flat_map(|m| ["ArrowUp", "ArrowDown"].map(|k| format!("{m}{k}"))).chain(["PageUp".into(), "PageDown".into()]).collect();
            self.types_number(n, i);
        }
        kids.insert(1, field);
        let unit = self.said(n, "unit", i);
        if !unit.is_empty() {
            kids.insert(2, self.words(format!("{id}.unit"), spaced(&unit).trim(), self.sizes().body, Some(&self.look.ink2)).style(|s| s.keep = true));
        }
        let label = self.label(n, i);
        let both = View::across(format!("{id}.both"), 4., kids);
        let mut v = self.beside(i, &label, both);
        if !label.is_empty() && !still {
            let name = format!("{id}.both.label");
            own(&mut v, &name).on.drag = Some(Axis::Across);
            self.scrubs(n, i, &name);
        }
        Some(self.ended(n, i, v))
    }

    /// Typed, a number is left as it's written until it's sent or left; its arrows step it.
    fn types_number(&mut self, n: &Rc<Node>, i: &In) {
        let (id, n, at) = (self.id(n, i), n.clone(), i.at.clone());
        self.hand(&id.clone(), move |ui, e| match e {
            Event::Change { value } => {
                let words = text(value);
                let steps = Steps::of(ui, &n, &at);
                moving(ui, &id, &n, &at);
                if words.trim().is_empty() {
                    ui.put(&n, &at, Value::Null);
                } else if let Some(v) = read(&words).filter(|v| (steps.least..=steps.most).contains(v)) {
                    ui.put(&n, &at, num(v));
                }
                let now = figure(number(&ui.value(&n, &at)));
                typing(ui, &id, &words, &now);
            }
            Event::Commit { .. } | Event::Focus { on: false } => {
                if let Some(v) = typed(ui, &id).and_then(|words| read(&words)) {
                    let v = Steps::of(ui, &n, &at).snap(v);
                    ui.put(&n, &at, num(v));
                }
                settled(ui, &id, &n, &at);
            }
            Event::Key { key } => match key.as_str() {
                "PageUp" => stepped(ui, &id, &n, &at, 10.),
                "PageDown" => stepped(ui, &id, &n, &at, -10.),
                key => {
                    if let Some((_, down)) = way(key) {
                        stepped(ui, &id, &n, &at, -down);
                    }
                }
            },
            _ => {}
        });
    }

    /// Dragged along, a label steps its number.
    fn scrubs(&mut self, n: &Rc<Node>, i: &In, label: &str) {
        let (id, n, at) = (self.id(n, i), n.clone(), i.at.clone());
        let key = label.to_string();
        self.hand(label, move |ui, e| {
            let Event::Drag { phase, dx, .. } = e else { return };
            match phase {
                Phase::Start => ui.hold(&key).n = 0.,
                Phase::Cancel => return undone(ui, &id, &n, &at),
                Phase::Move | Phase::End => {}
            }
            // Four points a step.
            let (gone, now) = (ui.held(&key).n, f64::from(dx / 4.).trunc());
            if now != gone {
                stepped(ui, &id, &n, &at, now - gone);
                ui.hold(&key).n = now;
            }
            if *phase == Phase::End {
                settled(ui, &id, &n, &at);
            }
        });
    }

    // ---------------------------------------------------------------- choices, each on a line

    /// Its choices, without the words on its line that only say how it is.
    fn field_choices(&mut self, n: &Node, i: &In) -> Vec<Choice> {
        let written = n.bind.is_none() && n.prop("options").is_none();
        let mut choices = self.choices(n, i);
        choices.retain(|c| !written || !FLAGS.contains(&c.name().as_str()) || n.kids.iter().any(|k| k.kind == "item"));
        choices
    }

    /// One of a few, each on a line.
    pub fn radio(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let choices = self.field_choices(n, i);
        let now = text(&self.first(n, i)).into_owned();
        self.lines(n, i, choices, &[now], true)
    }

    /// Any of a few, each on a line. What's chosen stays in the choices' own order.
    pub fn checks(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let choices = self.field_choices(n, i);
        let now = list_of(&self.value(n, i));
        self.lines(n, i, choices, &now, false)
    }

    fn lines(&mut self, n: &Rc<Node>, i: &In, choices: Vec<Choice>, now: &[String], one: bool) -> Option<View> {
        if choices.is_empty() {
            return None;
        }
        let id = self.id(n, i);
        let still = self.still(n, i);
        let across = self.on(n, "row", i) || self.on(n, "horizontal", i);
        let names: Vec<String> = choices.iter().map(Choice::name).collect();
        let is_on = |name: &String| now.contains(name);
        // One stop for the keyboard: the chosen one, else the first that can be.
        let stop = names.iter().position(|name| one && is_on(name)).or_else(|| choices.iter().position(|c| !c.off));
        let ways: Vec<(String, Value, bool)> = choices.iter().map(|c| (format!("{id}.{}", c.name()), c.value.clone(), c.off)).collect();
        let ways = Rc::new(ways);
        let mut kids: Vec<View> = choices.iter().enumerate().map(|(k, c)| {
            let off = still || c.off;
            let on = is_on(&names[k]);
            let v = self.pickable(&ways[k].0, c, on, one, off, i, across, &self.chosen_look(n, i, on));
            if off {
                return v;
            }
            self.picks_line(n, i, &ways, k, one);
            v.on(|o| {
                o.keys = ARROWS.map(str::to_string).into();
                o.focus = Some(if !one || Some(k) == stop { Focus::Tab } else { Focus::Quiet });
            })
        }).collect();
        if i.alone() && !across && !self.phone() {
            self.ruled(&mut kids, Weight::Hair);
        }
        let group = if across {
            let mut v = View::new(&id, Part::Flow { dir: Dir::Across, gap: 14., line_gap: 0., align: Align::Center, justify: Justify::Start, wrap: true });
            v.kids = kids;
            v
        } else {
            View::down(&id, 0., kids)
        }
        .said(|s| (s.role, s.label) = (Some(if one { Role::RadioGroup } else { Role::Group }), self.name(n, i)));
        let label = self.label(n, i);
        let v = if across {
            self.labelled(i, &label, group, false)
        } else if label.is_empty() {
            self.line_under(i, group)
        } else {
            let (kind, ink) = self.named_over();
            let head = self.inset(i, self.words(format!("{id}.label"), label, kind, Some(ink)), if self.phone() { 8. } else { self.room(kind.line) });
            // A phone's lines have room enough of their own under it.
            let head = if self.phone() { head.style(|st| st.pad[2] = 0.) } else { head };
            self.line_under(i, View::down(format!("{id}.line"), 0., vec![head, group]))
        };
        Some(self.ended(n, i, v))
    }

    /// A choice's line is pressed, or the arrows go on from it: among one of a few, they choose as they go.
    fn picks_line(&mut self, n: &Rc<Node>, i: &In, all: &Rc<Vec<(String, Value, bool)>>, k: usize, one: bool) {
        let (n, at) = (n.clone(), i.at.clone());
        let (all, own) = (all.clone(), all[k].0.clone());
        let hand = move |ui: &mut Ui, e: &Event| match e {
            Event::Press { .. } | Event::Change { .. } => picked(ui, &n, &at, &all, k, one),
            Event::Key { key } => {
                if let Some((x, y)) = way(key) {
                    let next = next_on(&all, k, x + y > 0.);
                    focus(ui, all[next].0.clone());
                    if one {
                        picked(ui, &n, &at, &all, next, one);
                    }
                }
            }
            _ => {}
        };
        // A press on the box itself is its own.
        let box_ = hand.clone();
        self.hand(&own, hand);
        self.hand(&format!("{own}.box"), box_);
    }

    /// One choice: its box, its words as its state's `look` has them and what's under them, the whole line pressed.
    #[allow(clippy::too_many_arguments)]
    fn pickable(&self, id: &str, c: &Choice, on: bool, round: bool, off: bool, i: &In, across: bool, look: &Tokens) -> View {
        let s = self.sizes();
        let mut mark = View::new(format!("{id}.box"), Part::Check { value: on, mixed: false, round }).style(|s| s.keep = true).said(|s| (s.off, s.hidden) = (off, true));
        mark.on.focus = Some(Focus::Quiet);
        let mut words = vec![self.lettered(format!("{id}.t"), vec![Run { t: c.label.clone(), ..Run::default() }], look, s.body, off.then(|| self.look.ink3.clone()))];
        if !c.sub.is_empty() {
            words.push(self.words(format!("{id}.s"), &c.sub, s.small, Some(if off { &self.look.ink3 } else { &self.look.ink2 })));
        }
        let mut kids = vec![mark];
        if !c.icon.is_empty() {
            kids.push(self.glyph(format!("{id}.i"), &c.icon, None));
        }
        kids.push(View::down(format!("{id}.w"), 1., words).style(|s| s.grow = if across { 0. } else { 1. }).said(|s| s.hidden = true));
        View::across(id, if across { 6. } else { s.gap }, kids)
            .style(|st| {
                // Its ink is its words' own.
                st.paint = Paint { fg: None, ..look.paint(&self.look, Paint::default()) };
                st.min_h = Some(Len::Pt(s.row));
                if i.alone() && !across {
                    st.pad = [0., s.inset, 0., s.inset];
                }
            })
            .on(|o| o.press = !off)
            .said(|a| {
                (a.role, a.label, a.hint) = (Some(if round { Role::Radio } else { Role::CheckBox }), c.label.clone(), c.sub.clone());
                (a.checked, a.off) = (Some(on), off);
            })
    }

    // ---------------------------------------------------------------- tags

    /// Words kept as a list: typed and taken with Enter or a comma, each with a key that removes it.
    pub fn tags(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let still = self.still(n, i);
        let tags = tags_of(self.ui, n, &i.at);
        if let Some(own) = n.id.clone().filter(|own| blank(self.ui.store.get(own))) {
            self.out.seeds.push((own, written(tags.clone())));
        }
        let mut kids: Vec<View> = vec![];
        for tag in &tags {
            let name = format!("{id}.{tag}");
            kids.push(self.chip(&name, tag, still));
            if !still {
                let (n, at, tag) = (n.clone(), i.at.clone(), tag.clone());
                self.on_press(&format!("{name}.x"), move |ui| {
                    let left = tags_of(ui, &n, &at).into_iter().filter(|t| *t != tag);
                    choose(ui, &n, &at, written(left));
                });
            }
        }
        let words = draft(self.ui, &id, "");
        let placeholder = Some(self.said(n, "placeholder", i)).filter(|p| !p.is_empty()).unwrap_or_else(|| "Add a tag…".into());
        let empty = words.is_empty();
        let mut field = self.typist(n, i, &id, words, Field { placeholder, bare: true, ..Field::default() });
        if !still {
            // With nothing typed, Backspace takes the last one back.
            if empty && !tags.is_empty() {
                field.on.keys = vec!["Backspace".into()];
            }
            self.types_tags(n, i);
        }
        let all = self.chips(format!("{id}.tags"), kids, field);
        let label = self.label(n, i);
        let v = self.labelled(i, &label, all, true);
        Some(self.ended(n, i, v))
    }

    /// Words that are kept, and the field more of them are typed in after them: on a phone, in its box.
    pub(super) fn chips(&self, id: String, mut kids: Vec<View>, field: View) -> View {
        let phone = self.phone();
        kids.push(field.style(|s| {
            (s.grow, s.min_w) = (1., Some(Len::Pt(90.)));
            if phone {
                // As tall as they are: its own room to press reaches past them.
                (s.margin[0], s.margin[2]) = (-6., -6.);
            }
        }));
        let mut all = View::new(id, Part::Flow { dir: Dir::Across, gap: 4., line_gap: 4., align: Align::Center, justify: Justify::Start, wrap: true });
        all.kids = kids;
        all.said.role = Some(Role::List);
        if phone { self.in_a_box(all).style(|s| s.pad = [6., 8., 6., 8.]) } else { all }
    }

    fn types_tags(&mut self, n: &Rc<Node>, i: &In) {
        let (id, n, at) = (self.id(n, i), n.clone(), i.at.clone());
        self.hand(&id.clone(), move |ui, e| {
            let words = match e {
                Event::Change { value } => {
                    let words = text(value).into_owned();
                    typing(ui, &id, &words, "");
                    if !words.contains([',', '\n']) {
                        return;
                    }
                    words
                }
                Event::Commit { value } => text(value).into_owned(),
                Event::Focus { on: false } => ui.held(&format!("{id}.typed")).at.clone().unwrap_or_default(),
                Event::Key { key } if key == "Backspace" => {
                    let mut tags = tags_of(ui, &n, &at);
                    if tags.pop().is_some() {
                        choose(ui, &n, &at, written(tags));
                    }
                    return;
                }
                _ => return,
            };
            let mut tags = tags_of(ui, &n, &at);
            let was = tags.len();
            for tag in words.split([',', '\n']).map(str::trim).filter(|t| !t.is_empty()) {
                if !tags.iter().any(|t| t == tag) {
                    tags.push(tag.into());
                }
            }
            typed(ui, &id);
            if tags.len() > was {
                choose(ui, &n, &at, written(tags));
            }
        });
    }

    // ---------------------------------------------------------------- files

    /// A line to press or drop files on, and those chosen under it, each with a key that removes it.
    pub fn file(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let (s, l) = (self.sizes(), self.look());
        let still = self.still(n, i);
        let many = self.on(n, "multiple", i);
        let accept = self.said(n, "accept", i);
        if let Some(own) = n.id.clone().filter(|own| blank(self.ui.store.get(own))) {
            self.out.seeds.push((own, json!([])));
        }
        let words = Some(self.said(n, "button", i)).filter(|w| !w.is_empty()).unwrap_or_else(|| match (self.phone(), many) {
            (true, true) => "Choose files".into(),
            (true, false) => "Choose a file".into(),
            (false, true) => "Drop files, or choose them".into(),
            (false, false) => "Drop a file, or choose one".into(),
        });
        let hint = Some(self.said(n, "hint", i)).filter(|w| !w.is_empty()).unwrap_or_else(|| listed(&accept));
        let mut kids = vec![self.glyph(format!("{id}.i"), "upload", Some(&l.ink2)), self.words(format!("{id}.t"), &words, s.body, None).style(|s| s.keep = true)];
        if !hint.is_empty() {
            kids.push(self.words(format!("{id}.hint"), &hint, s.small, Some(&l.ink3)));
        }
        let name = self.name(n, i);
        let mut drop = View::across(&id, 6., kids).style(|st| st.min_h = Some(Len::Pt(s.row))).said(|a| {
            a.role = Some(Role::Button);
            (a.label, a.hint, a.off) = (if name.is_empty() { words } else { format!("{words}, {name}") }, hint, still);
        });
        if self.phone() {
            // There it's only pressed: a key as wide as a field, in its box.
            drop = self.in_a_box(drop);
            if let Part::Flow { justify, .. } = &mut drop.part {
                *justify = Justify::Center;
            }
        }
        if !still {
            drop.on.files = Some(Files { accept, many });
            self.takes_files(n, i);
        }
        let label = self.label(n, i);
        let mut all = vec![self.labelled(i, &label, drop, true)];
        for f in self.value(n, i).as_array().into_iter().flatten() {
            all.push(self.chosen_file(n, i, f, still));
        }
        let refused = self.ui.held(&format!("{id}.refused")).at.clone();
        all.extend(refused.map(|words| self.wrong(&format!("{id}.refused"), &words, i)));
        let v = if all.len() == 1 { all.remove(0) } else { View::down(format!("{id}.all"), 0., all) };
        Some(self.ended(n, i, v))
    }

    /// A file that's chosen: its name, its size, and a key that removes it.
    fn chosen_file(&mut self, n: &Rc<Node>, i: &In, f: &Value, still: bool) -> View {
        let s = self.sizes();
        let name = text(&f["name"]).into_owned();
        let id = format!("{}.{}", self.id(n, i), file_key(f));
        let mut words = self.words(format!("{id}.t"), &name, s.body, None).style(|s| s.grow = 1.);
        if let Part::Text(t) = &mut words.part {
            t.lines = 1;
        }
        let mut kids = vec![self.glyph(format!("{id}.i"), "file", Some(&self.look.ink2)), words, self.words(format!("{id}.size"), bytes(number(&f["size"]).unwrap_or(0.)), s.figure, Some(&self.look.ink3)).style(|s| s.keep = true)];
        if !still {
            let key = format!("{id}.x");
            kids.push(self.only(&key, "x", &format!("Remove {name}")));
            let (whole, n, at, gone) = (self.id(n, i), n.clone(), i.at.clone(), f.clone());
            self.on_press(&key, move |ui| {
                let left = files_of(ui, &n, &at).into_iter().filter(|f| *f != gone).collect();
                ui.hold(&format!("{whole}.refused")).at = None;
                choose(ui, &n, &at, Value::Array(left));
            });
        }
        let v = View::across(&id, 6., kids).style(|st| st.min_h = Some(Len::Pt(s.row))).said(|a| a.role = Some(Role::ListItem));
        self.lined_off(i, v)
    }

    fn takes_files(&mut self, n: &Rc<Node>, i: &In) {
        let (id, n, at) = (self.id(n, i), n.clone(), i.at.clone());
        self.hand(&id.clone(), move |ui, e| {
            let Event::Files { files } = e else { return };
            let many = flagged(ui, &n, &at, "multiple");
            let accept = ui.store.said(&n, "accept", &at);
            let most = if many { number(&ui.store.prop(&n, "max", &at)).filter(|m| *m >= 1.).map_or(usize::MAX, |m| m as usize) } else { 1 };
            let largest = number(&sized(ui, &n, &at, "size")).filter(|v| *v > 0.);
            let was = files_of(ui, &n, &at);
            let mut now = if many { was.clone() } else { vec![] };
            let mut refused = vec![];
            for f in files {
                let new = json!({ "name": f.name, "size": num(f.size), "type": f.kind });
                if !accepts(&accept, &f.name, &f.kind) {
                    refused.push(format!("{} isn't {}", f.name, listed(&accept)));
                } else if let Some(largest) = largest.filter(|most| f.size > *most) {
                    refused.push(format!("{} is over {}", f.name, bytes(largest)));
                } else if now.len() >= most {
                    refused.push(format!("{} is one too many: {} at most", f.name, counted(most, "file")));
                } else if !now.contains(&new) {
                    now.push(new);
                }
            }
            ui.hold(&format!("{id}.refused")).at = (!refused.is_empty()).then(|| refused.join(". "));
            if !now.is_empty() && now != was {
                choose(ui, &n, &at, Value::Array(now));
            }
        });
    }

    // ---------------------------------------------------------------- colors

    /// A color: the colors listed, 8 a row, with `swatches`; else any, on an area and a track the house paints,
    /// or typed as hex.
    pub fn color(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let swatches = self.on(n, "swatches", i);
        let still = self.still(n, i);
        let mut kids = vec![];
        if !swatches {
            kids.extend(self.mixer(n, i, still));
        }
        let listed = self.presets(n, i, still);
        if !swatches || self.on(n, "custom", i) {
            let typed = self.hex_line(n, i, still);
            kids.push(typed);
            kids.insert(if swatches { 0 } else { kids.len() }, listed);
        } else {
            kids.push(listed);
        }
        let room = if self.phone() { 360. } else { 240. };
        let v = View::down(&id, 6., kids).style(|s| (s.max_w, s.align) = (Some(Len::Pt(room)), if swatches { Some(Align::Start) } else { None })).said(|s| {
            (s.role, s.label, s.value) = (Some(Role::Group), self.name(n, i), text(&self.first(n, i)).into_owned());
        });
        let label = self.label(n, i);
        let v = self.beneath(i, &label, v);
        Some(self.ended(n, i, v))
    }

    fn presets(&mut self, n: &Rc<Node>, i: &In, still: bool) -> View {
        let id = self.id(n, i);
        let now = hex_of(&text(&self.first(n, i)));
        let all = Rc::new(palette(n));
        let at_now = all.iter().position(|p| now.is_some() && hex_of(p) == now);
        // A finger's worth each on a phone.
        let (size, room) = if self.phone() { (28., 8.) } else { (16., 4.) };
        let cells: Vec<View> = all.iter().enumerate().map(|(k, p)| {
            let name = format!("{id}.{p}");
            let dot = Part::Swatch { color: named(&css(p), &self.look), size, chosen: at_now == Some(k), square: false };
            let v = View::down(&name, 0., vec![View::new(format!("{name}.dot"), dot)]).style(|s| (s.pad, s.keep) = ([room; 4], true)).said(|s| {
                (s.role, s.label, s.checked, s.off) = (Some(Role::Radio), p.clone(), Some(at_now == Some(k)), still);
            });
            if still {
                return v;
            }
            let (n, at, all, id) = (n.clone(), i.at.clone(), all.clone(), id.clone());
            self.hand(&name, move |ui, e| {
                let to = match e {
                    Event::Press { .. } => Some(k),
                    Event::Key { key } => way(key).map(|(x, y)| (k as f64 + x + y * 8.).clamp(0., all.len() as f64 - 1.) as usize),
                    _ => None,
                };
                let Some(to) = to else { return };
                if to != k {
                    focus(ui, format!("{id}.{}", all[to]));
                }
                if hex_of(&text(&ui.value(&n, &at))) != hex_of(&all[to]) || hex_of(&all[to]).is_none() {
                    choose(ui, &n, &at, Value::String(all[to].clone()));
                }
            });
            v.on(|o| {
                o.press = true;
                o.keys = ARROWS.map(str::to_string).into();
                o.focus = Some(if at_now.unwrap_or(0) == k { Focus::Tab } else { Focus::Quiet });
            })
        }).collect();
        let mut rows = vec![];
        let mut cells = cells.into_iter().peekable();
        while cells.peek().is_some() {
            rows.push(View::across(format!("{id}.row{}", rows.len()), 0., cells.by_ref().take(8).collect()));
        }
        View::down(format!("{id}.presets"), 0., rows).style(|s| s.margin = [-room, 0., -room, -room]).said(|s| (s.role, s.label) = (Some(Role::RadioGroup), "Presets".into()))
    }

    /// What it is, and the same as hex to type.
    fn hex_line(&mut self, n: &Rc<Node>, i: &In, still: bool) -> View {
        let id = self.id(n, i);
        let hex = format!("{id}.hex");
        let now = text(&self.first(n, i)).into_owned();
        let words = draft(self.ui, &hex, &now);
        let field = self.typist(n, i, &hex, words, Field { placeholder: "#3a63f0".into(), mono: true, most: Some(9), ..Field::default() }).style(|s| s.w = Some(Len::Pt(if self.phone() { 130. } else { 96. }))).said(|s| s.label = "Hex".into());
        if !still {
            let (id, n, at) = (id.clone(), n.clone(), i.at.clone());
            self.hand(&hex.clone(), move |ui, e| match e {
                Event::Change { value } => {
                    let now = text(&ui.value(&n, &at)).into_owned();
                    typing(ui, &hex, &text(value), &now);
                }
                Event::Commit { .. } | Event::Focus { on: false } => {
                    // Words that are no color go back to the one there is.
                    if let Some(new) = typed(ui, &hex).filter(|w| hex_of(w).is_some()) {
                        moving(ui, &id, &n, &at);
                        ui.put(&n, &at, Value::String(as_listed(&n, &new)));
                        settled(ui, &id, &n, &at);
                    }
                }
                _ => {}
            });
        }
        let size = if self.phone() { 24. } else { 18. };
        let dot = View::new(format!("{id}.now"), Part::Swatch { color: named(&css(&now), &self.look), size, chosen: false, square: true }).said(|s| s.hidden = true);
        View::across(format!("{id}.typed"), 8., vec![dot, field])
    }

    /// The area (across: how strong, down: how dark) and the track of hues.
    fn mixer(&mut self, n: &Rc<Node>, i: &In, still: bool) -> [View; 2] {
        let id = self.id(n, i);
        let (h, s, v) = hsv(self.ui, &id, n, &i.at);
        let (area, track) = (format!("{id}.area"), format!("{id}.track"));
        let seq = (h * 10.) as u32 * 1_000_000 + (s * 999.) as u32 * 1000 + (v * 999.) as u32;
        let dress = |view: View, tall: f32, name: &str, value: String| {
            view.style(|st| {
                (st.h, st.radius, st.clip) = (Some(Len::Pt(tall)), 4., true);
                st.paint.opacity = still.then_some(0.4);
            })
            .said(|a| (a.role, a.label, a.value, a.off) = (Some(Role::Slider), name.into(), value, still))
            .on(|o| {
                if !still {
                    (o.drag, o.size, o.focus) = (Some(Axis::Both), true, Some(Focus::Tab));
                    o.keys = arrows();
                }
            })
        };
        let field = self.painted(&area, seq, move |_, f| area_of(f, (h, s, v)));
        let hues = self.painted(&track, seq, move |_, f| hues_of(f, h));
        if !still {
            self.mixes(n, i, &area, |(h, ..), x, y| (h, x, 1. - y), |(h, s, v), x, y| (h, s + x / 100., v - y / 100.));
            self.mixes(n, i, &track, |(_, s, v), x, _| (x * 360., s, v), |(h, s, v), x, y| (h + x - y, s, v));
        }
        let percent = |v: f32| (v * 100.).round();
        [
            dress(field, 132., "Saturation and brightness", format!("{}% saturated, {}% bright", percent(s), percent(v))),
            dress(hues, if self.phone() { 28. } else { 14. }, "Hue", format!("{}°", h.round())),
        ]
    }

    /// Dragged, pressed or moved by its arrows, a painted area sets the color.
    fn mixes(&mut self, n: &Rc<Node>, i: &In, view: &str, to: fn(Hsv, f32, f32) -> Hsv, by: fn(Hsv, f32, f32) -> Hsv) {
        let (id, view, n, at) = (self.id(n, i), view.to_string(), n.clone(), i.at.clone());
        self.hand(&view.clone(), move |ui, e| {
            let now = hsv(ui, &id, &n, &at);
            let size = ui.held(&view).size;
            let shares = |x: f32, y: f32, w: f32, h: f32| (w > 0. && h > 0.).then(|| ((x / w).clamp(0., 1.), (y / h).clamp(0., 1.)));
            let (spot, done) = match e {
                Event::Size { x, y, w, h } => return ui.boxed(&view, [*x, *y, *w, *h]),
                Event::Drag { phase: Phase::Cancel, .. } => return undone(ui, &id, &n, &at),
                Event::Drag { phase, x, y, w, h, .. } => (shares(*x, *y, *w, *h), *phase == Phase::End),
                Event::Pointer { kind, x, y } if kind == "down" || (kind == "up" && moves(ui, &id)) => (size.and_then(|b| shares(*x, *y, b[2], b[3])), kind == "up"),
                Event::Key { key } => {
                    if let Some((x, y)) = way(key) {
                        moving(ui, &id, &n, &at);
                        mix(ui, &id, &n, &at, by(now, x as f32, y as f32));
                        rests(ui, &id, &n, &at);
                    }
                    return;
                }
                _ => return,
            };
            // Its first press starts it; what ends twice (a drag, and the pointer up) ends once.
            if let Some((x, y)) = spot.filter(|_| !done || moves(ui, &id)) {
                moving(ui, &id, &n, &at);
                mix(ui, &id, &n, &at, to(now, x, y));
            }
            if done {
                settled(ui, &id, &n, &at);
            }
        });
    }

    // ---------------------------------------------------------------- the labels round them

    /// A label over its control, what it's for, and what's wrong with it, once it's been left or sent.
    pub fn field(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let (label, sub, required) = (self.label(n, i), self.second(n, i), self.on(n, "required", i));
        let mut kids = self.kids(n, &In { fielded: true, off: self.off(n, i), ..i.boxed() });
        if kids.is_empty() && label.is_empty() {
            return None;
        }
        let mut controls = vec![];
        controls_in(self.ui, n, &i.at, &mut controls);
        let mut wrong = Some(self.said(n, "error", i)).filter(|e| !e.trim().is_empty());
        for (k, at) in &controls {
            let i = i.at(at);
            self.leaves(k, &i);
            wrong = wrong.or_else(|| self.flawed(k, &i, required));
            let own = !self.label(k, &i).is_empty() || k.prop("label").is_some();
            let control = self.id(k, &i);
            if let Some(v) = kids.iter_mut().find_map(|v| within(v, &control)) {
                if !own && !label.is_empty() {
                    v.said.label = label.clone();
                }
                if v.said.hint.is_empty() {
                    v.said.hint = sub.clone();
                }
            }
        }
        if !label.is_empty() {
            let (kind, ink) = self.named_over();
            let mut head = self.words(format!("{id}.label"), label.clone(), kind, Some(ink));
            let needed = required || controls.iter().any(|(k, at)| flagged(self.ui, k, at, "required"));
            if needed && let Part::Text(t) = &mut head.part {
                t.runs.push(Run { t: " *".into(), ink: Some(Tone::Danger.ink(&self.look)), ..Run::default() });
                head.said.label = format!("{label}, required");
            }
            let head = match controls.first() {
                Some((k, at)) => self.leads(head, k, &i.at(at)),
                None => head,
            };
            kids.insert(0, head);
        }
        if !sub.is_empty() {
            kids.push(self.words(format!("{id}.sub"), sub, self.sizes().small, Some(&self.look.ink2)));
        }
        if let Some(words) = wrong {
            if self.phone() && let [(k, at)] = controls.as_slice() {
                let (control, ink) = (self.id(k, &i.at(at)), Tone::Danger.ink(&self.look));
                kids.iter_mut().for_each(|v| _ = boxed_in(v, &control, &ink));
            }
            kids.push(self.wrong(&id, &words, &i.boxed()));
        }
        let v = View::down(&id, self.under_label(), kids).said(|a| (a.role, a.label) = (Some(Role::Group), if controls.len() == 1 { String::new() } else { label }));
        Some(self.stood(i, v))
    }

    /// Fields under a name; `disabled:` turns them all off.
    pub fn fieldset(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let s = self.sizes();
        let inner = In { off: self.off(n, i), ..i.clone() };
        let mut kids = if t.has("cols") {
            self.grid(n, &inner, t).into_iter().map(|v| View { id: format!("{id}.body"), ..v }).collect()
        } else {
            self.kids(n, &In { lay: Lay::Down, ..inner })
        };
        self.regions(&mut kids, false);
        let (label, sub) = (self.label(n, i), self.second(n, i));
        if kids.is_empty() && label.is_empty() {
            return None;
        }
        let mut head = vec![];
        if !label.is_empty() {
            head.push(self.words(format!("{id}.label"), label.clone(), s.heading, None).said(|a| (a.role, a.level) = (Some(Role::Heading), Some(3))));
        }
        if !sub.is_empty() {
            head.push(self.words(format!("{id}.sub"), sub, s.small, Some(&self.look.ink2)));
        }
        if !head.is_empty() {
            let head = View::down(format!("{id}.head"), 1., head);
            kids.insert(0, self.inset(i, head, self.room(s.heading.line)));
        }
        self.regions.insert(id.clone(), Region::Section);
        let gap = self.apart(&mut kids, t.space("gap").unwrap_or(0.), i.flush);
        Some(View::down(id, gap, kids).said(|a| (a.role, a.label) = (Some(Role::Group), label)))
    }

    /// Words that name a control somewhere else, and press it.
    pub fn label_for(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let (_, runs) = self.runs(n, i, false);
        if runs.iter().all(|r| r.t.trim().is_empty()) {
            return None;
        }
        let body = self.sizes().body;
        let v = self.lettered(self.id(n, i), runs, t, body, None);
        let v = match aim(n).and_then(|id| self.ids.get(&id).cloned()) {
            Some(target) => self.leads(v, &target, i),
            None => v,
        };
        Some(self.inset(i, v, self.room(body.line)))
    }

    /// Pressed, a control's label flips it, or takes the keyboard to it.
    fn leads(&mut self, v: View, control: &Rc<Node>, i: &In) -> View {
        if self.off(control, i) {
            return v;
        }
        if matches!(control.kind.as_str(), "switch" | "checkbox" | "toggle") {
            self.flips(control, i, &[&v.id]);
        } else {
            // One in a row is there first; one the whole widget has, by its own name.
            let names = [self.id(control, i), control.key.clone()];
            self.on_press(&v.id, move |ui| {
                let _ = enters(ui, &names[0]) || enters(ui, &names[1]);
            });
        }
        v.on(|o| (o.press, o.quiet, o.focus) = (true, true, Some(Focus::Quiet)))
    }

    // ---------------------------------------------------------------- days and times

    /// A day, a time or both, in the app's own picker; two of them for a `range` of days.
    pub fn when(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        if n.kind == "date" && (self.on(n, "range", i) || self.said(n, "mode", i) == "range") {
            return Some(self.stretch(n, i));
        }
        let still = self.still(n, i);
        let timed = n.kind == "time" || (n.kind == "dateinput" && (self.on(n, "time", i) || matches!(self.said(n, "granularity", i).as_str(), "hour" | "minute" | "second")));
        let now = one_of(&self.value(n, i));
        let picker = self.picker(&id, &now, (n.kind != "time", timed), n, i).said(|s| (s.label, s.off) = (self.name(n, i), still));
        let mut kids = vec![picker];
        if !still {
            let (n, at) = (n.clone(), i.at.clone());
            self.hand(&id, move |ui, e| {
                if let Event::Change { value } = e
                    && *text(value) != one_of(&ui.value(&n, &at))
                {
                    choose(ui, &n, &at, value.clone());
                }
            });
        }
        kids.extend(self.clears(n, i, !now.is_empty(), || Value::String(String::new())));
        let label = self.label(n, i);
        let v = self.pickers(i, &label, View::across(format!("{id}.both"), 2., kids));
        Some(self.ended(n, i, v))
    }

    /// The app's picker, on what it holds as far as the picker reads one.
    fn picker(&self, id: &str, now: &str, (date, time): (bool, bool), n: &Node, i: &In) -> View {
        let seconds = time && (self.on(n, "seconds", i) || self.said(n, "granularity", i) == "second");
        let long = match (date, time) {
            (true, false) => 10,
            (false, _) => 5,
            _ => 16,
        };
        let cut = |s: String, end: &str| {
            // A day alone bounds a day and time from its first minute to its last.
            let s = if date && time && s.len() == 10 { s + end } else { s };
            match s.get(..if seconds { long + 3 } else { long }) {
                Some(s) => s.to_string(),
                None if seconds && s.len() == long => s + if end == "T23:59" { ":59" } else { ":00" },
                None => s,
            }
        };
        let (min, max) = (bound(self.ui, n, &i.at, "min"), bound(self.ui, n, &i.at, "max"));
        let cycle = self.num(n, "cycle", i).map_or(0, |c| c as u32);
        View::new(id, Part::When {
            value: cut(now.into(), "T00:00"),
            date,
            time,
            min: cut(min, "T00:00"),
            max: cut(max, "T23:59"),
            placeholder: self.said(n, "placeholder", i),
            cycle: if time && matches!(cycle, 12 | 24) { cycle } else { 0 },
            seconds,
        })
        .style(|s| s.keep = true)
    }

    /// A key that empties what a picker can't.
    fn clears(&mut self, n: &Rc<Node>, i: &In, holds: bool, empty: fn() -> Value) -> Option<View> {
        if !holds || self.still(n, i) || self.on(n, "required", i) {
            return None;
        }
        let id = self.id(n, i);
        let key = format!("{id}.clear");
        let (n, at) = (n.clone(), i.at.clone());
        self.on_press(&key, move |ui| {
            ui.hold(&format!("{id}.ends")).value = Value::Null;
            choose(ui, &n, &at, empty());
        });
        Some(self.only(&key, "x", "Clear"))
    }

    /// Two days, a start and an end.
    fn stretch(&mut self, n: &Rc<Node>, i: &In) -> View {
        let id = self.id(n, i);
        if let Some(own) = n.id.clone().filter(|own| blank(self.ui.store.get(own))) {
            self.out.seeds.push((own, json!([])));
        }
        let still = self.still(n, i);
        let now = ends_of(self.ui, &id, n, &i.at);
        let mut kids = vec![];
        for (k, (word, name)) in [("start", "Start date"), ("end", "End date")].into_iter().enumerate() {
            let end = format!("{id}.{word}");
            let mut v = self.picker(&end, &now[k], (true, false), n, i).said(|s| (s.label, s.off) = (name.into(), still));
            if let (Part::When { min, .. }, 1, false) = (&mut v.part, k, now[0].is_empty()) {
                *min = now[0].clone();
            }
            kids.push(v);
            if !still {
                let (id, n, at) = (id.clone(), n.clone(), i.at.clone());
                self.hand(&end, move |ui, e| {
                    if let Event::Change { value } = e {
                        ends(ui, &id, &n, &at, k, text(value).into_owned());
                    }
                });
            }
        }
        kids.insert(1, self.words(format!("{id}.to"), "–", self.sizes().body, Some(&self.look.ink2)).style(|s| s.keep = true).said(|s| s.hidden = true));
        kids.extend(self.clears(n, i, now.iter().any(|e| !e.is_empty()), || json!([])));
        let v = View::across(&id, 4., kids).said(|s| (s.role, s.label) = (Some(Role::Group), self.name(n, i)));
        let label = self.label(n, i);
        let v = self.pickers(i, &label, v);
        self.ended(n, i, v)
    }

    /// Months of days to choose one, several or a range from.
    pub fn calendar(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let cal = Cal::of(self.ui, n, &i.at);
        if let (Some(own), true) = (&n.id, cal.mode != Mode::One)
            && blank(self.ui.store.get(own))
        {
            self.out.seeds.push((own.clone(), json!([])));
        }
        // Today moves on at midnight.
        if let Ok(next) = today(self.ui).saturating_add(1.day()).to_zoned(self.ui.env.time_zone()) {
            self.again(next.timestamp().as_millisecond() as f64);
        }
        let first = cal.month(self.ui, &id, n, &i.at);
        let mut months: Vec<View> = (0..cal.months).map(|k| self.month(n, i, &cal, first.saturating_add(k.months()), k)).collect();
        let head = self.turns(n, i, &cal, first);
        let body = if months.len() == 1 {
            months.remove(0)
        } else {
            let mut v = View::new(format!("{id}.months"), Part::Grid { most: cal.months as u32, least: 200., gap: 16., ruled: false });
            v.kids = months;
            v
        };
        if !self.still(n, i) {
            self.walks(n, i, &format!("{id}.days"));
        }
        let days = View::down(format!("{id}.days"), 0., vec![body]).said(|s| s.role = Some(Role::ListBox)).on(|o| {
            o.keys = ARROWS.iter().chain(&["Home", "End", "PageUp", "PageDown", "shift+PageUp", "shift+PageDown"]).map(|k| k.to_string()).collect();
            if begun(self.ui, &id).is_some() {
                o.keys.push("Escape".into());
            }
        });
        let wide = if self.phone() { None } else { Some(Len::Pt(280. * cal.months as f32)) };
        let v = View::down(&id, 2., vec![head, days]).style(|s| s.max_w = wide).said(|s| (s.role, s.label) = (Some(Role::Group), self.name(n, i)));
        let label = self.label(n, i);
        let v = self.beneath(i, &label, v);
        Some(self.ended(n, i, v))
    }

    /// The months in sight, and the keys that turn to others.
    fn turns(&mut self, n: &Rc<Node>, i: &In, cal: &Cal, first: Date) -> View {
        let id = self.id(n, i);
        let last = cal.end(first);
        let title = if cal.months == 1 { first.strftime("%B %Y").to_string() } else { format!("{} – {}", first.strftime("%B %Y"), last.strftime("%B %Y")) };
        let words = self.words(format!("{id}.title"), title, self.sizes().heading, None).style(|s| s.grow = 1.).said(|s| s.live = Some(false));
        let mut kids = vec![words];
        for (key, glyph, name, by) in [("prev", "chevron-left", "Previous month", -cal.months), ("next", "chevron-right", "Next month", cal.months)] {
            let key = format!("{id}.{key}");
            let end = self.off(n, i) || if by < 0 { cal.min.is_some_and(|min| min >= first) } else { cal.max.is_some_and(|max| max <= last) };
            kids.push(self.only(&key, glyph, name).said(|s| s.off = end));
            if !end {
                let (id, n, at) = (id.clone(), n.clone(), i.at.clone());
                self.on_press(&key, move |ui| {
                    let first = Cal::of(ui, &n, &at).month(ui, &id, &n, &at);
                    ui.hold(&format!("{id}.month")).at = Some(first.saturating_add(by.months()).to_string());
                });
            }
        }
        View::across(format!("{id}.head"), 4., kids).style(|s| s.min_h = Some(Len::Pt(self.sizes().row)))
    }

    /// One month: its weekdays' letters, and six weeks of days, so it's the same height whichever it is.
    fn month(&mut self, n: &Rc<Node>, i: &In, cal: &Cal, month: Date, k: i32) -> View {
        let id = self.id(n, i);
        let s = self.sizes();
        let mut lines = vec![];
        if cal.months > 1 {
            lines.push(self.words(format!("{id}.name{k}"), month.strftime("%B").to_string(), s.body, Some(&self.look.ink2)).style(|s| s.pad = [2., 0., 2., 4.]));
        }
        let letters = (0..7).map(|d| {
            let mut v = self.words(format!("{id}.{k}.{d}"), ["S", "M", "T", "W", "T", "F", "S"][(d + cal.week) as usize % 7], s.figure, Some(&self.look.ink3)).style(|s| s.grow = 1.);
            if let Part::Text(t) = &mut v.part {
                t.align = TextAlign::Center;
            }
            v
        }).collect();
        lines.push(View::across(format!("{id}.{k}.week"), 0., letters).said(|s| s.hidden = true));
        let lead = (i32::from(month.weekday().to_sunday_zero_offset()) - cal.week).rem_euclid(7);
        let start = month.saturating_sub(lead.days());
        let (lit, covers, chosen) = (cal.lit(self.ui, &id, n, &i.at), cal.covers(self.ui, &id, n, &i.at), cal.chosen(self.ui, n, &i.at));
        for week in 0..6 {
            let mut cells = vec![];
            for d in 0..7 {
                let date = start.saturating_add((week * 7 + d).days());
                let out = date.first_of_month() != month;
                // A day out of its month is only shown where that month isn't.
                if out && !(if date < month { k == 0 } else { k == cal.months - 1 }) {
                    cells.push(View::down(format!("{id}.{k}.{week}.{d}"), 0., vec![]).style(|s| s.grow = 1.));
                    continue;
                }
                let on = match cal.mode {
                    Mode::Range => covers.is_some_and(|(a, b)| date == a || date == b),
                    _ => chosen.contains(&date),
                };
                let between = cal.mode == Mode::Range && covers.is_some_and(|(a, b)| date > a && date < b);
                cells.push(self.day(n, i, date, Day { out, on, between, lit: date == lit && !out, off: self.still(n, i) || cal.blocks(date) }));
            }
            lines.push(View::across(format!("{id}.{k}.{week}"), 0., cells).style(|s| s.margin = [0., 0., 2., 0.]));
        }
        View::down(format!("{id}.{k}"), 0., lines)
    }

    fn day(&mut self, n: &Rc<Node>, i: &In, date: Date, is: Day) -> View {
        let id = self.id(n, i);
        let cell = format!("{id}.{date}");
        let (s, l) = (self.sizes(), self.look());
        let now = date == today(self.ui);
        let ink = if is.on { l.bg.clone() } else if is.off || is.out { l.ink3.clone() } else if now { Tone::Accent.ink(&l) } else { l.ink.clone() };
        let words = self.words(format!("{cell}.t"), date.day().to_string(), if now { s.body.weight(600) } else { s.body }, Some(&ink)).said(|s| s.hidden = true);
        let mut v = View::new(&cell, Part::Flow { dir: Dir::Across, gap: 0., line_gap: 0., align: Align::Center, justify: Justify::Center, wrap: false });
        v.kids = vec![words];
        if !is.off {
            let (id, n, at) = (id.clone(), n.clone(), i.at.clone());
            self.hand(&cell, move |ui, e| match e {
                Event::Press { .. } => day_picked(ui, &id, &n, &at, date),
                Event::Hover { on: true } if begun(ui, &id).is_some() => ui.hold(&format!("{id}.to")).at = Some(date.to_string()),
                _ => {}
            });
        }
        let ranging = begun(self.ui, &id).is_some();
        v.style(|st| {
            (st.h, st.grow, st.radius) = (Some(Len::Pt(if self.phone() { 40. } else { s.row })), 1., if is.between { 0. } else { 4. });
            st.paint.bg = if is.on { Some(l.ink.clone()) } else { is.between.then(|| l.hover.clone()) };
        })
        .said(|a| {
            (a.role, a.picked, a.off) = (Some(Role::Option), Some(is.on || is.between), is.off);
            a.label = format!("{}{}", date.strftime("%A, %B %-d, %Y"), if now { ", today" } else { "" });
        })
        .on(|o| {
            if !is.off {
                (o.press, o.hover) = (true, ranging);
                o.focus = Some(if is.lit { Focus::Tab } else { Focus::Quiet });
            }
        })
    }

    /// Arrows go through the days, Home and End to a week's ends, Page Up and Down by a month (with Shift, a
    /// year). Escape starts a range over.
    fn walks(&mut self, n: &Rc<Node>, i: &In, days: &str) {
        let (id, n, at) = (self.id(n, i), n.clone(), i.at.clone());
        self.hand(days, move |ui, e| {
            let Event::Key { key } = e else { return };
            let cal = Cal::of(ui, &n, &at);
            let from = cal.lit(ui, &id, &n, &at);
            let week = (i32::from(from.weekday().to_sunday_zero_offset()) - cal.week).rem_euclid(7);
            let by = match key.as_str() {
                "ArrowLeft" => (-1).days(),
                "ArrowRight" => 1.day(),
                "ArrowUp" => (-7).days(),
                "ArrowDown" => 7.days(),
                "Home" => (-week).days(),
                "End" => (6 - week).days(),
                "PageUp" => (-1).months(),
                "PageDown" => 1.month(),
                "shift+PageUp" => (-1).years(),
                "shift+PageDown" => 1.year(),
                "Escape" => {
                    ui.hold(&format!("{id}.from")).at = None;
                    ui.hold(&format!("{id}.to")).at = None;
                    return;
                }
                _ => return,
            };
            go_to(ui, &id, &n, &at, from.saturating_add(by));
        });
    }

    // ---------------------------------------------------------------- pictures

    /// A picture and what's kept of it: dragged, pulled by its edges, zoomed, turned and flipped.
    pub fn cropper(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let src = self.said(n, "src", i);
        if src.trim().is_empty() {
            if n.prop("src").is_none_or(|e| matches!(e, Expr::Lit(_))) {
                self.fault(n, "the cropper has no picture: give it src:\"https://.../photo.jpg\"");
            }
            return None;
        }
        let alt = Some(self.said(n, "alt", i)).filter(|a| !a.is_empty()).unwrap_or_else(|| self.name(n, i));
        let mut pic = self.picture(format!("{id}.pic"), src.clone(), "fill", alt).on(|o| o.size = true);
        let key = format!("{id}.pic");
        self.hand(&key.clone(), move |ui, e| {
            if let Event::Loaded { w, h } = e
                && (ui.held(&key).value != json!([w, h]) || ui.held(&key).words != src)
            {
                let kept = ui.hold(&key);
                (kept.value, kept.words) = (json!([w, h]), src.clone());
            }
        });
        let cut = Cut::of(self.ui, &id, n, &i.at);
        let mut kids = vec![];
        if let Some(cut) = &cut {
            let crop = cut.crop(self.ui, n, &i.at);
            if let Some(own) = n.id.clone().filter(|own| blank(self.ui.store.get(own))) {
                self.out.seeds.push((own, crop.value()));
            }
            let shown = cut.shown(crop.turn);
            if let Part::Image { turn, .. } = &mut pic.part {
                *turn = crop.turn;
            }
            if cut.frame {
                pic.style = Style { w: share(shown.0 / crop.w), h: share(shown.1 / crop.h), place: Some(Place { left: share(-crop.x / crop.w), top: share(-crop.y / crop.h), ..Place::default() }), ..Style::default() };
            }
            kids = self.cutter(n, i, cut, crop);
            let bar = self.cut_keys(n, i, cut, crop);
            kids.insert(0, pic);
            let whole = if cut.frame { (crop.w, crop.h) } else { shown };
            let aspect = (whole.0 / whole.1) as f32;
            let mut stage = View::new(format!("{id}.box"), Part::Over).on(|o| (o.size, o.zoom) = (true, !self.still(n, i)));
            // As wide as there's room for, and never so tall it fills the screen.
            stage.style = Style { aspect: Some(aspect), max_w: Some(Len::Pt(360. * aspect)), w: Some(Len::Of { of: 1. }), clip: cut.frame, align: Some(Align::Start), ..Style::default() };
            stage.kids = kids;
            kids = vec![stage, bar];
        } else {
            kids.push(pic);
        }
        let v = View::down(&id, 6., kids).said(|s| (s.role, s.label) = (Some(Role::Group), self.name(n, i)));
        let label = self.label(n, i);
        let v = self.beneath(i, &label, v);
        Some(self.ended(n, i, v))
    }

    /// What lies over the picture: the shade, what's kept (dragged, and moved by its keys), and its grips.
    fn cutter(&mut self, n: &Rc<Node>, i: &In, cut: &Cut, crop: Crop) -> Vec<View> {
        let id = self.id(n, i);
        let still = self.still(n, i);
        let (w, h) = if cut.frame { (crop.w, crop.h) } else { cut.shown(crop.turn) };
        let place = if cut.frame { [0., 0., 1., 1.] } else { [crop.x / w, crop.y / h, crop.w / w, crop.h / h] };
        let circle = self.on(n, "circle", i);
        let thirds = moves(self.ui, &id);
        let small = place.map(|v| v as f32);
        let seq = small.iter().fold(u32::from(thirds), |s, v| s.wrapping_mul(8191).wrapping_add(v.to_bits()));
        let zero = Some(Len::Pt(0.));
        let shade = self.painted(&format!("{id}.shade"), seq, move |_, f| shade_of(f, small, circle, thirds)).style(|s| s.place = Some(Place { top: zero, right: zero, bottom: zero, left: zero })).said(|s| s.hidden = true);
        let over = |name: String| {
            View::new(name, Part::Over).style(|s| s.place = Some(Place { left: share(place[0]), top: share(place[1]), right: share(1. - place[0] - place[2]), bottom: share(1. - place[1] - place[3]) }))
        };
        let kept = over(format!("{id}.crop")).said(|a| {
            (a.role, a.label, a.off) = (Some(Role::Slider), "Crop".into(), still);
            a.value = format!("{} by {} pixels, at {}, {}", crop.w, crop.h, crop.x, crop.y);
        });
        if still {
            return vec![shade, kept];
        }
        let kept = kept.on(|o| {
            (o.drag, o.focus, o.keys) = (Some(Axis::Both), Some(Focus::Tab), arrows());
            o.keys.extend(["+", "=", "-", "r", "R"].map(str::to_string));
        });
        self.moves_cut(n, i);
        let mut out = vec![shade, kept];
        if !cut.frame {
            let mut grips = over(format!("{id}.grips"));
            grips.kids = GRIPS.iter().map(|(at, name)| self.grip(n, i, at, name)).collect();
            out.push(grips);
        }
        out
    }

    /// Room to take hold of one edge or corner of what's kept.
    fn grip(&mut self, n: &Rc<Node>, i: &In, side: &'static str, name: &str) -> View {
        let (id, view) = (self.id(n, i), format!("{}.{side}", self.id(n, i)));
        // Half of it in, half out.
        let wide = if self.phone() { 36. } else { 20. };
        let (edge, along) = (Some(Len::Pt(-wide / 2.)), Some(Len::Pt(wide / 2.)));
        let on = |c: char| side.contains(c);
        let corner = side.len() == 2;
        let place = Place {
            top: if on('n') { edge } else if corner || on('s') { None } else { along },
            bottom: if on('s') { edge } else if corner || on('n') { None } else { along },
            left: if on('w') { edge } else if corner || on('e') { None } else { along },
            right: if on('e') { edge } else if corner || on('w') { None } else { along },
        };
        let (tall, broad) = (corner || on('n') || on('s'), corner || on('e') || on('w'));
        let keys = arrows().into_iter().filter(|k| if k.ends_with("Up") || k.ends_with("Down") { on('n') || on('s') } else { on('e') || on('w') }).collect();
        let v = View::down(&view, 0., vec![]).style(|s| {
            (s.place, s.w, s.h) = (Some(place), broad.then_some(Len::Pt(wide)), tall.then_some(Len::Pt(wide)));
        });
        let (n, at) = (n.clone(), i.at.clone());
        self.hand(&view, move |ui, e| {
            drags(ui, &id, &n, &at, side, e);
            if let Event::Key { key } = e
                && let Some((x, y)) = way(key)
            {
                nudges(ui, &id, &n, &at, |cut, c, k| cut.pulled(c, side, x * k, y * k, false));
            }
        });
        v.said(|a| (a.role, a.label) = (Some(Role::Slider), name.into())).on(|o| (o.drag, o.focus, o.keys) = (Some(Axis::Both), Some(Focus::Tab), keys))
    }

    /// What's kept is dragged, moved by the arrows, zoomed by a pinch or + and -, and turned by R.
    fn moves_cut(&mut self, n: &Rc<Node>, i: &In) {
        let (id, n1, at) = (self.id(n, i), n.clone(), i.at.clone());
        self.hand(&format!("{id}.crop"), move |ui, e| {
            drags(ui, &id, &n1, &at, "", e);
            let Event::Key { key } = e else { return };
            match key.as_str() {
                "+" | "=" => nudges(ui, &id, &n1, &at, |cut, c, _| cut.zoomed(c, cut.zoom(c) * 1.25, c.middle())),
                "-" => nudges(ui, &id, &n1, &at, |cut, c, _| cut.zoomed(c, cut.zoom(c) * 0.8, c.middle())),
                "r" | "R" => nudges(ui, &id, &n1, &at, |cut, c, _| cut.turned(c, key == "R")),
                key => {
                    if let Some((x, y)) = way(key) {
                        // Under a frame it's the picture that moves.
                        nudges(ui, &id, &n1, &at, |cut, c, k| if cut.frame { cut.moved(c, -x * k, -y * k) } else { cut.moved(c, x * k, y * k) });
                    }
                }
            }
        });
        let (id, n, at) = (self.id(n, i), n.clone(), i.at.clone());
        let stage = format!("{id}.box");
        self.hand(&stage.clone(), move |ui, e| match e {
            Event::Size { x, y, w, h } => ui.boxed(&stage, [*x, *y, *w, *h]),
            Event::Zoom { by, x, y } => {
                let Some(cut) = Cut::of(ui, &id, &n, &at) else { return };
                let c = cut.crop(ui, &n, &at);
                // How far it's zoomed is kept between pinches: whole pixels would swallow the small ones.
                let far = if moves(ui, &id) && ui.held(&stage).n > 0. { ui.held(&stage).n } else { cut.zoom(c) };
                let far = (far * f64::from(*by)).clamp(1., cut.deepest(c));
                let k = scale(ui, &id, &cut, c);
                let from = if cut.frame { (c.x, c.y) } else { (0., 0.) };
                let spot = (from.0 + f64::from(*x) / k, from.1 + f64::from(*y) / k);
                ui.hold(&stage).n = far;
                nudges(ui, &id, &n, &at, |cut, c, _| cut.zoomed(c, far, spot));
            }
            _ => {}
        });
    }

    /// How far it's zoomed, and the keys that turn and flip it.
    fn cut_keys(&mut self, n: &Rc<Node>, i: &In, cut: &Cut, crop: Crop) -> View {
        let id = self.id(n, i);
        let still = self.still(n, i);
        let (zoom, most) = (cut.zoom(crop), cut.deepest(crop));
        let track = format!("{id}.zoom");
        let slider = View::new(&track, Part::Slider { label: String::new(), figure: format!("{zoom:.1}×"), min: 1., max: most.max(1.01), step: None, value: zoom.min(most), ticks: vec![] })
            .style(|s| s.grow = 1.)
            .said(|s| (s.label, s.off) = ("Zoom".into(), still || most <= 1.));
        let mut kids = vec![slider];
        for (name, glyph, word) in [("rotate", "rotate", "Rotate"), ("flip", "flip", "Flip")] {
            let key = format!("{id}.{name}");
            kids.push(self.only(&key, glyph, word).said(|s| s.off = still));
            if !still {
                let (id, n, at) = (id.clone(), n.clone(), i.at.clone());
                self.on_press(&key, move |ui| {
                    cuts(ui, &id, &n, &at, |cut, c| if name == "flip" { cut.flipped(c) } else { cut.turned(c, false) });
                    settled(ui, &id, &n, &at);
                });
            }
        }
        if !still {
            let (n, at, id) = (n.clone(), i.at.clone(), id.clone());
            self.hand(&track, move |ui, e| {
                let (Event::Change { value } | Event::Commit { value }) = e else { return };
                if let Some(to) = number(value) {
                    cuts(ui, &id, &n, &at, |cut, c| cut.zoomed(c, to, c.middle()));
                }
                if matches!(e, Event::Commit { .. }) {
                    settled(ui, &id, &n, &at);
                }
            });
        }
        View::across(format!("{id}.bar"), 6., kids).style(|s| s.min_h = Some(Len::Pt(self.sizes().row)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::event::Dropped;
    use crate::made::{Made, find, says};

    fn field(m: &mut Made, id: &str) -> Field {
        match m.at(id).part {
            Part::Field(f) => f,
            p => panic!("#{id} is no field: {p:?}"),
        }
    }

    fn drag(m: &mut Made, id: &str, phase: Phase, (x, y): (f32, f32), (dx, dy): (f32, f32), (w, h): (f32, f32)) {
        m.send(id, Event::Drag { phase, x, y, dx, dy, vx: 0., vy: 0., w, h, mods: vec![] });
    }

    fn size(m: &mut Made, id: &str, w: f32, h: f32) {
        m.send(id, Event::Size { x: 0., y: 0., w, h });
    }

    fn leave(m: &mut Made, id: &str) {
        m.send(id, Event::Focus { on: false });
    }

    /// The views the keyboard was sent to, in order.
    fn sent(m: &Made) -> Vec<String> {
        m.asked.iter().filter_map(|e| match e { Effect::Focus { view } => Some(view.clone()), _ => None }).collect()
    }

    /// What each call of an action said was the value.
    fn told(m: &Made) -> Vec<Value> {
        m.asked.iter().filter_map(|e| match e { Effect::Act { value, .. } | Effect::Ask { value, .. } => Some(value.clone()), _ => None }).collect()
    }

    fn on(v: &View) -> bool {
        v.said.checked == Some(true)
    }

    #[test]
    fn a_field_to_fill_in_is_something_to_show() {
        assert!(!Made::of("card\n  fieldset \"Address\"\n    field \"Street\"\n      input #street\n").ui.empty());
        assert!(!Made::of("input #name \"Name\"\n").ui.empty());
        assert!(Made::of("col\n  heading \"Steps\"\n  input placeholder:\"Add a step\" args:list=a field:label !add\n").ui.empty(), "a list's own box, with no lines over it");
    }

    #[test]
    fn a_phones_fields_are_in_a_box_under_their_label() {
        let jot = "col\n  input #name \"Name\"\n  input #q \"Find\" icon:search\n  password #pw \"Password\"\n  tokens #t \"Tags\" red\n  combobox #c \"Who\" a | b creatable multiple =a\n";
        let mut m = Made::phone(jot, json!({}));
        assert!(!field(&mut m, "n2").bare, "alone, its box is its own");
        for (whole, control) in [("n3.glyphed", "n3"), ("n4.both", "n4"), ("n5.tags", "n5"), ("n6.chosen", "n6")] {
            let v = m.at(whole);
            assert!(field(&mut m, control).bare && v.style.radius > 0. && v.style.paint.lines.iter().all(Option::is_some), "{whole}");
        }
        for id in ["n2", "n3.glyphed", "n4.both", "n5.tags", "n6.pop"] {
            let line = m.at(&format!("{id}.line"));
            assert_eq!((line.kids[0].id.clone(), line.style.pad[0], line.style.paint.lines[2].is_some()), (format!("{id}.label"), 8., false));
        }
        // A desk's are lines of their own, their label beside them.
        let mut m = Made::of(jot);
        assert!(field(&mut m, "n2").bare && field(&mut m, "n3").bare && m.at("n3.glyphed").style.radius == 0.);
        assert!(matches!(m.at("n2.line").part, Part::Flow { dir: Dir::Across, .. }) && m.at("n2.line").style.paint.lines[2].is_some());
    }

    #[test]
    fn a_field_says_its_needed_and_a_phones_box_is_red_when_its_wrong() {
        let jot = "col\n  field \"Email\" required\n    input #email kind:email\n  field \"Tags\" error:\"One at least\"\n    tokens #t\n";
        let ink = |m: &mut Made, id: &str| m.at(id).style.paint.lines[0].as_ref().and_then(|e| e.ink.clone());
        let red = Some(Tone::Danger.ink(&Look::default()));
        let mut m = Made::phone(jot, json!({}));
        assert_eq!((says(&m.at("n2.label")), m.at("n2.label").said.label.as_str()), ("Email *".into(), "Email, required"));
        assert_eq!((ink(&mut m, "n3"), ink(&mut m, "n5.tags")), (None, red.clone()));
        m.change("n3", json!("nope"));
        leave(&mut m, "n3");
        assert_eq!(ink(&mut m, "n3"), red);
        let mut m = Made::of(jot);
        assert_eq!(ink(&mut m, "n5.tags"), None, "a desk's has no box");
        // Its control may be the one that says so.
        let mut m = Made::of("col\n  field \"Password\"\n    password #pw new required\n  field \"Nickname\"\n    input #nick\n");
        assert_eq!((says(&m.at("n2.label")), says(&m.at("n4.label"))), ("Password *".into(), "Nickname".into()));
    }

    // ---------------------------------------------------------------- words

    #[test]
    fn a_textarea_grows_and_counts_down() {
        let mut m = Made::of("col\n  textarea #note \"Note\" rows:4 max:10 placeholder:\"Anything\" !save\n");
        let f = field(&mut m, "n2");
        assert_eq!((f.lines, f.long, f.most, f.placeholder.as_str()), ((4, 0), true, Some(10), "Anything"));
        assert_eq!(m.words(), "Note\n10 left");
        m.change("n2", json!("héllo"));
        assert_eq!((m.get("note"), m.words()), (json!("héllo"), "Note\n5 left".into()));
        // What's typed isn't handed back to the one typing it.
        assert_eq!((field(&mut m, "n2").seq, m.calls().len()), (f.seq, 0));
        m.commit("n2", json!("héllo"));
        assert_eq!((m.calls()[0].0.as_str(), told(&m)), ("save", vec![json!("héllo")]));
    }

    #[test]
    fn a_password_is_shown_by_its_key() {
        let mut m = Made::of("col\n  password #pw \"Password\" new\n  password #old \"Now\"\n");
        let f = field(&mut m, "n2");
        assert_eq!((f.kind, f.fills.as_str(), field(&mut m, "n3").fills.as_str()), (FieldKind::Secret, "new-password", "current-password"));
        assert_eq!((m.at("n2.show").said.label.as_str(), m.get("pw")), ("Show password", json!("")));
        m.change("n2", json!("hunter2"));
        m.press("n2.show");
        let f = field(&mut m, "n2");
        assert_eq!((f.kind, f.value.as_str(), m.at("n2.show").said.label.as_str()), (FieldKind::Words, "hunter2", "Hide password"));
        m.press("n2.show");
        assert_eq!(field(&mut m, "n2").kind, FieldKind::Secret);
    }

    #[test]
    fn a_code_sends_itself_once_full() {
        let mut m = Made::of("col\n  otp #code \"Code\" length:4 !check\n  otp #any alphanumeric\n");
        let f = field(&mut m, "n2");
        assert_eq!((f.most, f.mono, f.align, f.fills.as_str(), f.placeholder.as_str()), (Some(4), true, TextAlign::Center, "one-time-code", "····"));
        // A phone's keyboard for a code has no letters.
        assert_eq!((field(&mut m, "n3").fills.as_str(), field(&mut m, "n3").most), ("", Some(6)));
        m.change("n2", json!("12a"));
        assert_eq!((m.get("code"), field(&mut m, "n2").value.as_str(), m.calls().len()), (json!("12"), "12", 0));
        m.change("n2", json!("1234"));
        assert_eq!((m.calls().len(), told(&m)), (1, vec![json!("1234")]));
        m.change("n3", json!("a1-b2"));
        assert_eq!(m.get("any"), json!("a1b2"));
    }

    // ---------------------------------------------------------------- numbers

    #[test]
    fn a_number_steps_and_its_actions_hear_it_rest() {
        let mut m = Made::of("col\n  number #qty \"Quantity\" 0..3 =1 unit:box !set\n");
        assert_eq!((field(&mut m, "n2").value.as_str(), m.words().as_str()), ("1", "Quantity\nbox"));
        assert!(m.at("n2.more").on.again);
        m.press("n2.more");
        m.press("n2.more");
        assert_eq!((m.get("qty"), m.calls().len(), m.at("n2.more").said.off, m.at("n2.less").said.off), (json!(3), 0, true, false));
        m.wait(500.);
        assert_eq!(told(&m), vec![json!(3)]);
        m.answer(Ok(json!(null)));
        m.press("n2.more");
        m.wait(500.);
        assert_eq!((m.get("qty"), m.calls().len()), (json!(3), 1));
        m.key("n2", "ArrowDown");
        assert_eq!(m.get("qty"), json!(2));
        m.key("n2", "shift+ArrowDown");
        assert_eq!(m.get("qty"), json!(0));
    }

    #[test]
    fn a_number_is_typed_in_peace() {
        let mut m = Made::of("col\n  number #n 5..50 step:5 =10 !set\n");
        m.change("n2", json!("4"));
        assert_eq!((field(&mut m, "n2").value.as_str(), m.get("n")), ("4", json!(10)));
        m.change("n2", json!("4x"));
        assert_eq!(field(&mut m, "n2").value, "4x");
        m.change("n2", json!("42"));
        assert_eq!((m.get("n"), m.calls().len()), (json!(42), 0));
        m.commit("n2", json!("42"));
        assert_eq!((m.get("n"), field(&mut m, "n2").value.as_str(), told(&m)), (json!(40), "40", vec![json!(40)]));
        m.answer(Ok(json!(null)));
        m.change("n2", json!("words"));
        leave(&mut m, "n2");
        assert_eq!((m.get("n"), field(&mut m, "n2").value.as_str(), m.calls().len()), (json!(40), "40", 1));
        // Emptied, it holds nothing.
        m.change("n2", json!(""));
        m.commit("n2", json!(""));
        assert_eq!((m.get("n"), told(&m).len()), (json!(null), 2));
        // Steps go on from what's typed.
        let mut m = Made::of("col\n  number #n step:0.1 =0.2\n");
        m.change("n2", json!("1,000"));
        m.press("n2.more");
        assert_eq!((m.get("n"), field(&mut m, "n2").value.as_str()), (json!(1000.1), "1,000.1"));
    }

    #[test]
    fn a_numbers_label_drags_it() {
        let mut m = Made::of("col\n  number #n \"Width\" 0..100 =10 !set\n");
        let label = m.saying("Width");
        assert_eq!(label.on.drag, Some(Axis::Across));
        let pull = |m: &mut Made, phase, dx| drag(m, &label.id, phase, (0., 0.), (dx, 0.), (60., 16.));
        pull(&mut m, Phase::Start, 0.);
        pull(&mut m, Phase::Move, 9.);
        pull(&mut m, Phase::Move, 21.);
        assert_eq!((m.get("n"), m.calls().len()), (json!(15), 0));
        pull(&mut m, Phase::End, 21.);
        assert_eq!(told(&m), vec![json!(15)]);
        m.answer(Ok(json!(null)));
        pull(&mut m, Phase::Start, 0.);
        pull(&mut m, Phase::Move, 40.);
        pull(&mut m, Phase::Cancel, 40.);
        assert_eq!((m.get("n"), m.calls().len()), (json!(15), 1));
    }

    // ---------------------------------------------------------------- choices

    #[test]
    fn one_of_a_few_lines_is_pressed_whole() {
        let mut m = Made::of("col\n  radio #plan \"Plan\" Free | Pro | Team !pick\n");
        let v = m.at("n2");
        assert_eq!((v.said.role, v.kids.len()), (Some(Role::RadioGroup), 3));
        assert_eq!((m.get("plan"), on(&m.at("n2.Free")), m.at("n2.Pro").on.press), (json!("Free"), true, true));
        assert!(matches!(m.at("n2.Pro.box").part, Part::Check { value: false, round: true, .. }));
        m.press("n2.Pro");
        assert_eq!((m.get("plan"), on(&m.at("n2.Pro")), on(&m.at("n2.Free")), told(&m)), (json!("Pro"), true, false, vec![json!("Pro")]));
        m.answer(Ok(json!(null)));
        m.press("n2.Pro");
        assert_eq!(m.calls().len(), 1);
        // One stop for the keyboard, and arrows go round.
        assert_eq!((m.at("n2.Pro").on.focus, m.at("n2.Team").on.focus), (Some(Focus::Tab), Some(Focus::Quiet)));
        m.key("n2.Pro", "ArrowDown");
        m.answer(Ok(json!(null)));
        m.key("n2.Team", "ArrowDown");
        assert_eq!((m.get("plan"), sent(&m)), (json!("Free"), vec!["n2.Team".to_string(), "n2.Free".into()]));
    }

    #[test]
    fn several_stay_in_the_choices_order() {
        let mut m = Made::of("col\n  checks #days Mon | Tue | Wed row\n");
        assert!(matches!(m.at("n2").part, Part::Flow { dir: Dir::Across, wrap: true, .. }));
        m.press("n2.Wed");
        m.change("n2.Mon.box", json!(true));
        assert_eq!(m.get("days"), json!(["Mon", "Wed"]));
        assert!(on(&m.at("n2.Wed")) && !on(&m.at("n2.Tue")));
        m.key("n2.Mon", "ArrowRight");
        assert_eq!((m.get("days"), sent(&m)), (json!(["Mon", "Wed"]), vec!["n2.Tue".to_string()]));
        m.press("n2.Mon");
        assert_eq!(m.get("days"), json!(["Wed"]));
    }

    #[test]
    fn a_choice_looks_as_its_state_says() {
        let mut m = Made::of("checks #packed Passport | Charger =Passport :checked strike tone:muted :unchecked weight:bold\n");
        let look = |m: &mut Made, id: &str| match m.at(id).part {
            Part::Text(t) => (t.runs[0].strike, t.ink.is_some(), t.weight),
            p => panic!("{p:?}"),
        };
        assert_eq!((look(&mut m, "n1.Passport.t"), look(&mut m, "n1.Charger.t")), ((true, true, 400), (false, false, 700)));
        m.press("n1.Charger");
        assert_eq!(look(&mut m, "n1.Charger.t"), (true, true, 400));
    }

    #[test]
    fn choices_that_are_off_are_passed_by() {
        let mut m = Made::with("col\n  radio #r @plans\n  checks #c a | b disabled\n", json!({ "plans": [{ "value": "a", "label": "A" }, { "value": "b", "label": "B", "disabled": true }, { "value": "c", "label": "C" }] }));
        assert!(m.at("n2.b").said.off && !m.at("n2.b").on.press);
        m.press("n2.b");
        assert_eq!(m.get("r"), json!("a"));
        m.key("n2.a", "ArrowDown");
        assert_eq!(m.get("r"), json!("c"));
        assert!(m.at("n3.a").said.off);
        m.press("n3.a");
        assert_eq!(m.get("c"), json!([]));
    }

    // ---------------------------------------------------------------- tags and files

    #[test]
    fn tags_are_typed_and_taken_away() {
        let mut m = Made::of("col\n  tokens #tags \"Tags\" red | blue !save\n");
        assert_eq!((m.get("tags"), m.words()), (json!(["red", "blue"]), "Tags\nred\nblue".into()));
        m.change("n2", json!("gre"));
        assert_eq!((field(&mut m, "n2").value.as_str(), m.calls().len()), ("gre", 0));
        m.commit("n2", json!("green"));
        assert_eq!((m.get("tags"), field(&mut m, "n2").value.as_str(), told(&m)), (json!(["red", "blue", "green"]), "", vec![json!(["red", "blue", "green"])]));
        m.answer(Ok(json!(null)));
        // A comma takes what's before it; one there already isn't added again.
        m.change("n2", json!("red, pink,"));
        m.answer(Ok(json!(null)));
        assert_eq!(m.get("tags"), json!(["red", "blue", "green", "pink"]));
        assert_eq!(m.at("n2.blue.x").said.label, "Remove blue");
        m.press("n2.blue.x");
        m.answer(Ok(json!(null)));
        assert_eq!(m.at("n2").on.keys, ["Backspace"]);
        m.key("n2", "Backspace");
        assert_eq!(m.get("tags"), json!(["red", "green"]));
        // With words in it, Backspace is theirs.
        m.change("n2", json!("x"));
        assert!(m.at("n2").on.keys.is_empty());
        leave(&mut m, "n2");
        assert_eq!(m.get("tags"), json!(["red", "green", "x"]));
    }

    #[test]
    fn files_are_chosen_refused_and_removed() {
        let jot = "col\n  file #docs \"Papers\" multiple accept:\"image/*,.pdf\" max:2 size:1000000 !add\n";
        let mut m = Made::of(jot);
        let v = m.at("n2");
        assert_eq!((v.on.files.as_ref().unwrap().many, v.on.files.unwrap().accept.as_str(), m.get("docs")), (true, "image/*,.pdf", json!([])));
        assert_eq!(m.words(), "Papers\nDrop files, or choose them\nimages, .pdf");
        assert!(Made::phone(jot, json!({})).words().contains("Choose files"));
        let f = |name: &str, size: f64, kind: &str| Dropped { name: name.into(), size, kind: kind.into() };
        m.send("n2", Event::Files { files: vec![f("a.png", 1200., "image/png"), f("b.zip", 5., "application/zip"), f("c.PDF", 2e6, "application/pdf")] });
        assert_eq!(m.get("docs"), json!([{ "name": "a.png", "size": 1200, "type": "image/png" }]));
        assert_eq!(told(&m), vec![m.get("docs")]);
        assert_eq!(says(&m.at("n2.refused.wrong")), "b.zip isn't images, .pdf. c.PDF is over 1 MB");
        assert!(m.words().contains("a.png\n1.2 KB"));
        m.answer(Ok(json!(null)));
        m.send("n2", Event::Files { files: vec![f("d.pdf", 5., ""), f("e.pdf", 5., "")] });
        m.answer(Ok(json!(null)));
        assert_eq!(says(&m.at("n2.refused.wrong")), "e.pdf is one too many: 2 files at most");
        m.press("n2.a.png.1200.x");
        assert_eq!((m.get("docs"), m.there("n2.refused.wrong")), (json!([{ "name": "d.pdf", "size": 5, "type": "" }]), false));
        // Just one: the next takes its place.
        let mut m = Made::of("col\n  file #doc\n");
        for name in ["a", "b"] {
            m.send("n2", Event::Files { files: vec![f(name, 1., "")] });
        }
        assert_eq!(m.get("doc"), json!([{ "name": "b", "size": 1, "type": "" }]));
    }

    // ---------------------------------------------------------------- colors

    #[test]
    fn swatches_are_eight_a_row_in_the_lists_spelling() {
        let mut m = Made::of("col\n  color #c \"Ink\" swatches custom 000000 | FFFFFF | 1E5AC8 !set\n");
        assert_eq!(m.at("n2.presets").kids[0].kids.len(), 3);
        m.press("n2.1E5AC8");
        assert_eq!((m.get("c"), told(&m)), (json!("1E5AC8"), vec![json!("1E5AC8")]));
        m.answer(Ok(json!(null)));
        assert!(matches!(m.at("n2.1E5AC8.dot").part, Part::Swatch { chosen: true, .. }));
        m.key("n2.1E5AC8", "ArrowLeft");
        m.answer(Ok(json!(null)));
        assert_eq!((m.get("c"), sent(&m)), (json!("FFFFFF"), vec!["n2.FFFFFF".to_string()]));
        // Typed, a color is the list's own, or written as the list writes them.
        for (typed, kept) in [("#000", "000000"), ("#ab12cd", "AB12CD"), ("nope", "AB12CD")] {
            m.change("n2.hex", json!(typed));
            m.commit("n2.hex", json!(typed));
            assert_eq!((m.get("c"), field(&mut m, "n2.hex").value), (json!(kept), kept.into()));
            if typed != "nope" {
                m.answer(Ok(json!(null)));
            }
        }
        let mut m = Made::of("col\n  color #c swatches\n");
        let rows: Vec<usize> = m.at("n2.presets").kids.iter().map(|r| r.kids.len()).collect();
        assert_eq!((rows, m.there("n2.area"), m.there("n2.hex")), (vec![8, 1], false, false));
    }

    #[test]
    fn any_color_is_mixed_on_the_area_and_the_track() {
        let mut m = Made::of("col\n  color #c \"Brand\" =\"#ff0000\" !set\n");
        size(&mut m, "n2.area", 200., 100.);
        drag(&mut m, "n2.area", Phase::Start, (100., 0.), (0., 0.), (200., 100.));
        assert_eq!((m.get("c"), m.calls().len()), (json!("#ff8080"), 0));
        // Down at the foot it's black; the hue is still red on the way back.
        drag(&mut m, "n2.area", Phase::Move, (100., 100.), (0., 100.), (200., 100.));
        assert_eq!(m.get("c"), json!("#000000"));
        drag(&mut m, "n2.track", Phase::Start, (100., 5.), (0., 0.), (200., 10.));
        drag(&mut m, "n2.track", Phase::End, (100., 5.), (0., 0.), (200., 10.));
        m.answer(Ok(json!(null)));
        drag(&mut m, "n2.area", Phase::Start, (200., 0.), (0., 0.), (200., 100.));
        drag(&mut m, "n2.area", Phase::End, (200., 0.), (0., 0.), (200., 100.));
        assert_eq!((m.get("c"), told(&m).last().cloned()), (json!("#00ffff"), Some(json!("#00ffff"))));
        m.answer(Ok(json!(null)));
        // A click is a press and a let go, no drag.
        let calls = m.calls().len();
        m.send("n2.area", Event::Pointer { kind: "down".into(), x: 0., y: 0. });
        m.send("n2.area", Event::Pointer { kind: "up".into(), x: 0., y: 0. });
        assert_eq!((m.get("c"), m.calls().len()), (json!("#ffffff"), calls + 1));
        m.answer(Ok(json!(null)));
        for _ in 0..3 {
            m.key("n2.area", "shift+ArrowDown");
        }
        assert_eq!((m.get("c"), m.calls().len()), (json!("#b2b2b2"), calls + 1));
        m.wait(500.);
        assert_eq!(m.calls().len(), calls + 2);
        m.answer(Ok(json!(null)));
        m.change("n2.hex", json!("abc"));
        m.commit("n2.hex", json!("abc"));
        assert_eq!(m.get("c"), json!("#aabbcc"));
        assert_eq!((m.at("n2.track").said.value.as_str(), m.there("n2.#e5484d")), ("210°", true));
        // It's painted: the hue, white across it, black down it, and the thumb's two rings.
        let d = m.ui.canvas("n2.area", Frame { w: 200., h: 100., scale: 2., t: 0. });
        assert_eq!(d.ops.len(), 5);
        assert!(matches!(&d.ops[2], Op::Fill { ink: Ink::Linear { linear: [_, _, x, y], stops, .. }, .. } if (*x, *y) == (0., 100.) && &*stops[1].1 == "#000000"));
    }

    // ---------------------------------------------------------------- fields

    #[test]
    fn a_field_says_whats_wrong_once_its_left() {
        let mut m = Made::of("col\n  field \"Email\" \"We never share it\"\n    input #email kind:email required\n");
        assert_eq!(m.words(), "Email *\nWe never share it");
        let v = m.at("n3");
        assert_eq!((v.said.label.as_str(), v.said.hint.as_str()), ("Email", "We never share it"));
        // An empty one waits to be sent; one being typed isn't wrong yet.
        leave(&mut m, "n3");
        m.change("n3", json!("ada"));
        assert!(!m.there("n2.wrong"));
        leave(&mut m, "n3");
        assert_eq!(says(&m.at("n2.wrong")), "Not an email address");
        m.change("n3", json!("ada@example.com"));
        assert!(!m.there("n2.wrong"));
        m.press("n2.label");
        assert_eq!(sent(&m), ["n3"]);
    }

    #[test]
    fn a_form_isnt_sent_while_a_field_is_wrong() {
        let jot = "col\n  card \"Join\"\n    field \"Name\" required\n      input #name\n    field \"Password\"\n      password #pw min:8 required\n    field \"Plan\" error:@taken\n      input #plan\n    button \"Join\" !submit\n  card \"Other\"\n    button \"Go\" !submit\n    button \"Close\" !close\n";
        let mut m = Made::with(jot, json!({ "taken": "" }));
        m.press("n9");
        assert!(m.calls().is_empty());
        assert_eq!((says(&m.at("n3.wrong")), says(&m.at("n5.wrong")), sent(&m)), ("Required".into(), "Required".into(), vec!["n4".to_string()]));
        m.change("n4", json!("Ada"));
        m.change("n6", json!("short"));
        m.press("n9");
        assert_eq!((says(&m.at("n5.wrong")), m.there("n3.wrong"), sent(&m).last().cloned()), ("At least 8 characters".into(), false, Some("n6".into())));
        m.change("n6", json!("long enough"));
        // What the widget's own data says is wrong holds it back too.
        let asked = m.ui.data("/taken", json!("That plan is full"));
        m.asked.extend(asked);
        assert_eq!(says(&m.at("n7.wrong")), "That plan is full");
        m.press("n9");
        assert!(m.calls().is_empty());
        // Another card's keys, and ones that don't send, are none of its business.
        m.press("n11");
        m.press("n12");
        assert_eq!(m.calls().len(), 2);
        m.ui.data("/taken", json!(""));
        m.press("n9");
        assert_eq!(m.calls().len(), 3);
    }

    #[test]
    fn a_control_on_its_own_says_whats_wrong_too() {
        let mut m = Made::of("col\n  password #pw \"Password\" min:8\n  radio #r a | b\n  file #f required\n  tokens #t required\n  button \"Go\" !submit\n");
        m.change("n2", json!("short"));
        leave(&mut m, "n2");
        assert_eq!(says(&m.at("n2.value.wrong")), "At least 8 characters");
        m.change("n2", json!("long enough"));
        m.press("n6");
        assert!(m.calls().is_empty() && !m.there("n2.value.wrong"));
        assert_eq!((says(&m.at("n4.value.wrong")), says(&m.at("n5.value.wrong")), sent(&m)), ("Required".into(), "Required".into(), vec!["n4".to_string()]));
    }

    #[test]
    fn a_control_that_isnt_shown_holds_nothing_back() {
        let mut m = Made::with("col\n  field \"Name\" when:@more\n    input #name required\n  field \"Age\"\n    input #age required disabled\n  button \"Go\" !submit\n", json!({ "more": false }));
        m.press("n6");
        assert_eq!(m.calls().len(), 1);
    }

    #[test]
    fn a_fieldset_turns_off_whats_in_it() {
        let mut m = Made::with("col\n  fieldset \"Shipping\" \"Where we send it\" disabled:@same\n    input #street \"Street\"\n    number #floor \"Floor\"\n", json!({ "same": true }));
        assert_eq!((m.at("n2").said.label.as_str(), m.at("n2.label").said.role), ("Shipping", Some(Role::Heading)));
        assert!(m.words().starts_with("Shipping\nWhere we send it\nStreet"));
        assert!(m.at("n3").said.off && m.at("n4.more").said.off);
        m.press("n4.more");
        assert_eq!(m.get("floor"), json!(0));
        m.ui.data("/same", json!(false));
        assert!(!m.at("n3").said.off);
        m.press("n4.more");
        assert_eq!(m.get("floor"), json!(1));
        let mut m = Made::of("col\n  fieldset \"Two\" cols:2\n    input #a\n    input #b\n");
        let body = m.at("n2.body");
        assert!(body.kids.len() == 2 && within(&mut body.kids[1].clone(), "n4").is_some() && matches!(body.part, Part::Flow { dir: Dir::Across, .. }));
    }

    #[test]
    fn a_label_names_its_control_and_presses_it() {
        let mut m = Made::of("col\n  label \"Plan\" for:#plan\n  select #plan Free | Pro\n  label \"Loud\" for:#loud\n  switch #loud\n");
        assert_eq!((m.at("n3").said.label.as_str(), m.at("n5").said.label.as_str()), ("Plan", "Loud"));
        m.press("n2");
        assert_eq!(sent(&m), ["n3"]);
        m.press("n4");
        assert_eq!(m.get("loud"), json!(true));
        // In a row, it's the row's own control.
        let mut m = Made::with("list @people key:id\n  row\n    label \"Name\" for:#name\n    input #name\n", json!({ "people": [{ "id": "a" }, { "id": "b" }] }));
        let id = find(&m.view(), &|v| says(v) == "Name" && v.id.contains("/b/")).unwrap().id.clone();
        m.press(&id);
        assert_eq!(sent(&m), ["n1/b/n4"]);
    }

    // ---------------------------------------------------------------- days and times

    #[test]
    fn days_and_times_are_iso() {
        let mut m = Made::of("col\n  date #due \"Due\" =2026-12-24 min:today !set\n  time #at \"Starts\" =09:30\n  dateinput #when time max:2026-12-31\n  date #must required =2026-12-24\n");
        let when = |value: &str, date: bool, time: bool, min: &str, max: &str| Part::When { value: value.into(), date, time, min: min.into(), max: max.into(), placeholder: String::new(), cycle: 0, seconds: false };
        assert_eq!(m.at("n2").part, when("2026-12-24", true, false, "2026-12-19", ""));
        assert_eq!(m.at("n3").part, when("09:30", false, true, "", ""));
        assert_eq!(m.at("n4").part, when("", true, true, "", "2026-12-31T23:59"));
        m.change("n2", json!("2026-12-24"));
        assert!(m.calls().is_empty());
        m.change("n2", json!("2026-12-25"));
        assert_eq!((m.get("due"), told(&m)), (json!("2026-12-25"), vec![json!("2026-12-25")]));
        m.answer(Ok(json!(null)));
        m.press("n2.clear");
        assert_eq!((m.get("due"), m.there("n2.clear"), m.there("n4.clear"), m.there("n5.clear")), (json!(""), false, false, false));
        m.change("n4", json!("2026-12-24T09:30"));
        assert_eq!(m.get("when"), json!("2026-12-24T09:30"));
    }

    #[test]
    fn a_clock_of_24_hours_and_to_the_second() {
        let mut m = Made::of("col\n  time #at cycle:24 =17:00\n  time #lap seconds =\"00:01\" max:01:00\n  dateinput #when granularity:second max:2026-12-31\n  date #day cycle:24 seconds\n");
        let when = |m: &mut Made, id: &str| match m.at(id).part {
            Part::When { value, max, cycle, seconds, .. } => (value, max, cycle, seconds),
            p => panic!("{p:?}"),
        };
        assert_eq!(when(&mut m, "n2"), ("17:00".into(), String::new(), 24, false));
        assert_eq!(when(&mut m, "n3"), ("00:01:00".into(), "01:00:59".into(), 0, true));
        assert_eq!(when(&mut m, "n4"), (String::new(), "2026-12-31T23:59:59".into(), 0, true));
        assert_eq!(when(&mut m, "n5"), (String::new(), String::new(), 0, false), "a day has no clock");
        m.change("n3", json!("00:01:30"));
        assert_eq!(m.get("lap"), json!("00:01:30"));
        assert_eq!(when(&mut m, "n3").0, "00:01:30");
    }

    #[test]
    fn a_range_of_days_holds_both_its_ends() {
        let mut m = Made::of("col\n  date #stay \"Stay\" range !book\n");
        assert_eq!(m.get("stay"), json!([]));
        m.change("n2.start", json!("2026-12-20"));
        assert_eq!((m.get("stay"), m.calls().len()), (json!([]), 0));
        assert!(matches!(m.at("n2.start").part, Part::When { value, .. } if value == "2026-12-20"));
        assert!(matches!(m.at("n2.end").part, Part::When { value, min, .. } if value.is_empty() && min == "2026-12-20"));
        m.change("n2.end", json!("2026-12-24"));
        assert_eq!((m.get("stay"), told(&m)), (json!(["2026-12-20", "2026-12-24"]), vec![json!(["2026-12-20", "2026-12-24"])]));
        m.answer(Ok(json!(null)));
        m.change("n2.start", json!("2026-12-28"));
        assert_eq!(m.get("stay"), json!(["2026-12-28", "2026-12-28"]));
        m.answer(Ok(json!(null)));
        m.press("n2.clear");
        assert_eq!(m.get("stay"), json!([]));
        assert!(matches!(m.at("n2.start").part, Part::When { value, .. } if value.is_empty()));
    }

    #[test]
    fn a_picker_with_no_room_beside_its_label_goes_under_it() {
        let day = |width| {
            let mut m = Made::on(crate::Env { width: Some(width), ..crate::Env::default() }, "col\n  dateinput #when \"Arrival\" time =2026-12-28T15:00\n", json!({}));
            m.at("n2.both.line").part
        };
        assert!(matches!(day(400.), Part::Flow { dir: Dir::Across, .. }));
        assert!(matches!(day(260.), Part::Flow { dir: Dir::Down, .. }));
    }

    #[test]
    fn a_calendar_is_a_month_to_choose_from() {
        let mut m = Made::of("col\n  calendar #day \"Day\" min:2026-12-05 max:2027-01-20 !set\n");
        assert_eq!(says(&m.at("n2.title")), "December 2026");
        // Six weeks of seven, from the Sunday before the 1st.
        assert_eq!((m.at("n2.0").kids.len(), m.at("n2.0").kids[1].kids[0].id.as_str()), (7, "n2.2026-11-29"));
        let now = m.at("n2.2026-12-19");
        assert_eq!((now.said.label.as_str(), now.on.focus), ("Saturday, December 19, 2026, today", Some(Focus::Tab)));
        assert!(m.at("n2.2026-12-04").said.off && !m.at("n2.2026-12-05").said.off && m.at("n2.prev").said.off);
        m.press("n2.2026-12-04");
        assert_eq!(m.get("day"), json!(""));
        m.press("n2.2026-12-24");
        assert_eq!((m.get("day"), told(&m), m.at("n2.2026-12-24").said.picked), (json!("2026-12-24"), vec![json!("2026-12-24")], Some(true)));
        m.answer(Ok(json!(null)));
        m.press("n2.next");
        assert_eq!((says(&m.at("n2.title")), m.at("n2.next").said.off, m.at("n2.2027-01-21").said.off), ("January 2027".into(), true, true));
        m.press("n2.prev");
        // The arrows go on into the next month, and no further than there are days.
        m.key("n2.days", "ArrowDown");
        assert_eq!((sent(&m), says(&m.at("n2.title"))), (vec!["n2.2026-12-31".to_string()], "December 2026".into()));
        m.key("n2.days", "ArrowRight");
        m.key("n2.days", "End");
        m.key("n2.days", "PageDown");
        assert_eq!((sent(&m)[1..].to_vec(), says(&m.at("n2.title"))), (vec!["n2.2027-01-01".to_string(), "n2.2027-01-02".into(), "n2.2027-01-20".into()], "January 2027".into()));
        assert_eq!(m.calls().len(), 1);
    }

    #[test]
    fn a_calendar_opens_where_its_told_and_today_moves_on() {
        let mut m = Made::of("col\n  calendar #a month:2027-03\n  calendar #b =2027-05-06\n  calendar #c\n");
        assert_eq!((says(&m.at("n2.title")), says(&m.at("n3.title"))), ("March 2027".into(), "May 2027".into()));
        assert_eq!(m.at("n3.2027-05-06").said.picked, Some(true));
        m.wait(23. * 3_600_000.);
        assert!(m.at("n4.2026-12-20").said.label.ends_with(", today") && !m.at("n4.2026-12-19").said.label.ends_with(", today"));
    }

    #[test]
    fn a_calendar_takes_a_range() {
        let mut m = Made::of("col\n  calendar #stay mode:range months:2 !book\n");
        assert_eq!((m.get("stay"), says(&m.at("n2.title"))), (json!([]), "December 2026 – January 2027".into()));
        assert_eq!((says(&m.at("n2.name0")), says(&m.at("n2.name1"))), ("December".into(), "January".into()));
        m.press("n2.2026-12-30");
        assert_eq!((m.get("stay"), m.calls().len(), m.at("n2.2026-12-30").said.picked), (json!([]), 0, Some(true)));
        // The days to where the pointer is, before it's chosen.
        m.send("n2.2027-01-02", Event::Hover { on: true });
        assert_eq!((m.at("n2.2026-12-31").said.picked, m.at("n2.2027-01-03").said.picked), (Some(true), Some(false)));
        m.key("n2.days", "Escape");
        assert_eq!(m.at("n2.2026-12-30").said.picked, Some(false));
        m.press("n2.2027-01-02");
        m.press("n2.2026-12-30");
        assert_eq!((m.get("stay"), told(&m)), (json!(["2026-12-30", "2027-01-02"]), vec![json!(["2026-12-30", "2027-01-02"])]));
        m.press("n2.next");
        assert_eq!(says(&m.at("n2.title")), "February 2027 – March 2027");
    }

    #[test]
    fn a_calendar_takes_several_days() {
        let mut m = Made::phone("col\n  calendar #off mode:multiple week:1\n", json!({}));
        assert_eq!(m.at("n2.0").kids[1].kids[0].id, "n2.2026-11-30");
        m.press("n2.2026-12-24");
        m.press("n2.2026-12-10");
        assert_eq!(m.get("off"), json!(["2026-12-10", "2026-12-24"]));
        m.press("n2.2026-12-24");
        // A day of the next month brings that month.
        m.press("n2.2027-01-01");
        assert_eq!((m.get("off"), says(&m.at("n2.title"))), (json!(["2026-12-10", "2027-01-01"]), "January 2027".into()));
    }

    // ---------------------------------------------------------------- pictures

    const PIC: &str = "https://example.com/a.jpg";

    fn cropper(flags: &str, w: f32, h: f32) -> Made {
        let mut m = Made::of(&format!("col\n  cropper #crop \"Photo\" src:\"{PIC}\" {flags} !cut\n"));
        assert!(m.at("n2.pic").on.size && !m.there("n2.crop"));
        m.send("n2.pic", Event::Loaded { w, h });
        m
    }

    fn crop(m: &Made) -> [i64; 5] {
        let v = m.get("crop");
        ["x", "y", "width", "height", "rotation"].map(|k| v[k].as_i64().unwrap_or_else(|| panic!("{k} in {v}")))
    }

    #[test]
    fn a_picture_starts_mostly_kept() {
        let mut m = cropper("", 1000., 500.);
        assert_eq!(m.get("crop"), json!({ "x": 100, "y": 50, "width": 800, "height": 400, "rotation": 0, "flipX": false, "flipY": false }));
        assert_eq!((m.at("n2.box").style.aspect, m.at("n2").style.aspect), (Some(2.), None));
        assert_eq!(m.at("n2.crop").style.place.unwrap().left, share(0.1));
        assert_eq!(m.at("n2.shade").style.place, Some(Place { top: Some(Len::Pt(0.)), right: Some(Len::Pt(0.)), bottom: Some(Len::Pt(0.)), left: Some(Len::Pt(0.)) }), "all of it is under the shade");
        assert_eq!(crop(&cropper("aspect:1", 1000., 500.)), [300, 50, 400, 400, 0]);
        assert_eq!(crop(&cropper("circle", 1000., 500.)), [300, 50, 400, 400, 0]);
        assert_eq!(cropper("aspect:1", 1000., 500.).at("n2").style.aspect, None);
        assert_eq!(crop(&cropper("aspect:1 frame", 1000., 500.)), [250, 0, 500, 500, 0]);
    }

    #[test]
    fn whats_kept_is_dragged_and_pulled() {
        let mut m = cropper("", 1000., 500.);
        size(&mut m, "n2.box", 500., 250.);
        drag(&mut m, "n2.crop", Phase::Start, (0., 0.), (0., 0.), (400., 200.));
        drag(&mut m, "n2.crop", Phase::Move, (0., 0.), (20., 10.), (400., 200.));
        assert_eq!((crop(&m), m.calls().len()), ([140, 70, 800, 400, 0], 0));
        drag(&mut m, "n2.crop", Phase::End, (0., 0.), (500., -500.), (400., 200.));
        assert_eq!((crop(&m), m.calls().len(), told(&m)[0]["x"].clone()), ([200, 0, 800, 400, 0], 1, json!(200)));
        m.answer(Ok(json!(null)));
        for (grip, by, kept) in [("se", (-100., -50.), [200, 0, 600, 300, 0]), ("w", (50., 90.), [300, 0, 500, 300, 0]), ("n", (0., 25.), [300, 50, 500, 250, 0])] {
            let id = format!("n2.{grip}");
            drag(&mut m, &id, Phase::Start, (0., 0.), (0., 0.), (20., 20.));
            drag(&mut m, &id, Phase::End, (0., 0.), by, (20., 20.));
            m.answer(Ok(json!(null)));
            assert_eq!(crop(&m), kept, "{grip}");
        }
        // Called off, it's where it was and no one hears.
        let calls = m.calls().len();
        drag(&mut m, "n2.crop", Phase::Start, (0., 0.), (0., 0.), (1., 1.));
        drag(&mut m, "n2.crop", Phase::Move, (0., 0.), (20., 20.), (1., 1.));
        drag(&mut m, "n2.crop", Phase::Cancel, (0., 0.), (20., 20.), (1., 1.));
        assert_eq!((crop(&m), m.calls().len()), ([300, 50, 500, 250, 0], calls));
        // An arrow moves it a point, ten with Shift; a grip's pulls it.
        m.key("n2.crop", "ArrowLeft");
        m.key("n2.crop", "shift+ArrowDown");
        m.key("n2.e", "ArrowRight");
        assert_eq!((crop(&m), m.calls().len()), ([298, 70, 502, 250, 0], calls));
        m.wait(500.);
        assert_eq!(m.calls().len(), calls + 1);
    }

    #[test]
    fn a_shape_is_kept_as_its_pulled() {
        let mut m = cropper("aspect:2", 1000., 1000.);
        assert_eq!(crop(&m), [100, 300, 800, 400, 0]);
        size(&mut m, "n2.box", 1000., 1000.);
        drag(&mut m, "n2.se", Phase::Start, (0., 0.), (0., 0.), (20., 20.));
        drag(&mut m, "n2.se", Phase::End, (0., 0.), (-200., 0.), (20., 20.));
        assert_eq!(crop(&m), [100, 300, 600, 300, 0]);
        m.answer(Ok(json!(null)));
        // With Shift, one with no shape of its own keeps the one it has.
        let mut free = cropper("", 1000., 1000.);
        size(&mut free, "n2.box", 1000., 1000.);
        drag(&mut free, "n2.se", Phase::Start, (0., 0.), (0., 0.), (20., 20.));
        free.send("n2.se", Event::Drag { phase: Phase::End, x: 0., y: 0., dx: -400., dy: 0., vx: 0., vy: 0., w: 20., h: 20., mods: vec!["shift".into()] });
        assert_eq!(crop(&free), [100, 100, 400, 400, 0]);
        // From an edge, it grows both ways across, and stops at the picture's.
        drag(&mut m, "n2.s", Phase::Start, (0., 0.), (0., 0.), (20., 20.));
        drag(&mut m, "n2.s", Phase::End, (0., 0.), (0., 900.), (20., 20.));
        assert_eq!(crop(&m), [0, 300, 800, 400, 0]);
    }

    #[test]
    fn a_picture_is_zoomed_turned_and_flipped() {
        let mut m = cropper("aspect:1", 1000., 500.);
        assert!(matches!(m.at("n2.zoom").part, Part::Slider { value, max, .. } if value == 1.25 && max == 10.));
        m.change("n2.zoom", json!(2));
        assert_eq!((crop(&m), m.calls().len()), ([375, 125, 250, 250, 0], 0));
        m.commit("n2.zoom", json!(2));
        assert_eq!(m.calls().len(), 1);
        m.answer(Ok(json!(null)));
        m.press("n2.rotate");
        assert_eq!((crop(&m), m.calls().len()), ([125, 375, 250, 250, 90], 2));
        assert_eq!(m.at("n2.box").style.aspect, Some(0.5));
        assert!(matches!(m.at("n2.pic").part, Part::Image { turn: Turn { by: 90, .. }, .. }));
        m.answer(Ok(json!(null)));
        m.key("n2.crop", "ArrowUp");
        m.wait(500.);
        m.answer(Ok(json!(null)));
        m.press("n2.flip");
        assert_eq!((crop(&m), m.get("crop")["flipX"].clone()), ([125, 374, 250, 250, 90], json!(true)));
        m.answer(Ok(json!(null)));
        m.key("n2.crop", "R");
        assert_eq!((crop(&m)[4], m.get("crop")["flipX"].clone(), m.get("crop")["flipY"].clone()), (0, json!(false), json!(true)));
        // Pinched, small steps add up, about the fingers.
        let mut m = cropper("aspect:1", 100., 100.);
        size(&mut m, "n2.box", 100., 100.);
        for _ in 0..20 {
            m.send("n2.box", Event::Zoom { by: 1.01, x: 50., y: 50. });
        }
        assert_eq!((crop(&m), m.calls().len()), ([17, 17, 66, 66, 0], 0));
        m.wait(500.);
        assert_eq!(m.calls().len(), 1);
    }

    #[test]
    fn under_a_frame_the_picture_moves() {
        let mut m = cropper("aspect:1 frame", 1000., 500.);
        let pic = m.at("n2.pic");
        assert_eq!((pic.style.w, pic.style.place.unwrap().left, m.there("n2.se")), (share(2.), share(-0.5), false));
        size(&mut m, "n2.box", 250., 250.);
        drag(&mut m, "n2.crop", Phase::Start, (0., 0.), (0., 0.), (250., 250.));
        drag(&mut m, "n2.crop", Phase::End, (0., 0.), (50., 0.), (250., 250.));
        assert_eq!(crop(&m), [150, 0, 500, 500, 0]);
        m.answer(Ok(json!(null)));
        m.key("n2.crop", "ArrowRight");
        assert_eq!(crop(&m)[0], 148);
        m.key("n2.crop", "+");
        assert_eq!(crop(&m)[2], 400);
    }

    #[test]
    fn a_cropper_off_or_empty() {
        let mut m = cropper("disabled", 100., 100.);
        size(&mut m, "n2.box", 100., 100.);
        drag(&mut m, "n2.crop", Phase::Start, (0., 0.), (0., 0.), (1., 1.));
        drag(&mut m, "n2.crop", Phase::End, (0., 0.), (5., 5.), (1., 1.));
        m.press("n2.rotate");
        assert_eq!((crop(&m), m.there("n2.se"), m.at("n2.rotate").said.off), ([10, 10, 80, 80, 0], false, true));
        let m = Made::of("col\n  text \"x\"\n  cropper #crop\n");
        assert_eq!(m.faults(), ["the cropper has no picture: give it src:\"https://.../photo.jpg\""]);
    }

    #[test]
    fn the_shade_is_dark_but_over_whats_kept() {
        let mut m = cropper("circle", 100., 100.);
        let at = |m: &mut Made| m.ui.canvas("n2.shade", Frame { w: 100., h: 100., scale: 2., t: 0. }).ops.len();
        assert_eq!(at(&mut m), 3);
        let still = m.at("n2.shade").part;
        m.key("n2.crop", "ArrowLeft");
        // Moving, it's drawn again with thirds across it.
        assert!(at(&mut m) == 4 && m.at("n2.shade").part != still);
    }

    // ---------------------------------------------------------------- off, asked first, and gone wrong

    #[test]
    fn whats_off_answers_nothing() {
        let mut m = Made::of("col\n  textarea #a disabled\n  password #b disabled\n  otp #c disabled\n  number #d disabled =1\n  tokens #e x | y disabled\n  file #f disabled\n  color #g disabled =\"#ff0000\"\n  date #h disabled =2026-12-24\n  calendar #i disabled\n");
        for id in ["n2", "n3", "n4", "n5", "n6"] {
            assert!(m.at(id).said.off, "{id}");
            m.change(id, json!("7"));
            m.commit(id, json!("7"));
        }
        for id in ["n3.show", "n5.more", "n10.2026-12-24"] {
            assert!(m.at(id).said.off, "{id}");
            m.press(id);
        }
        m.press("n8.#16a34a");
        m.change("n9", json!("2026-12-25"));
        m.send("n7", Event::Files { files: vec![Dropped { name: "a".into(), size: 1., kind: String::new() }] });
        assert!(m.at("n7").on.files.is_none() && !m.there("n6.x.x") && !m.there("n9.clear") && m.at("n8.area").on.drag.is_none());
        let held = ["a", "b", "c", "d", "e", "f", "g", "h", "i"].map(|id| m.get(id));
        assert_eq!(held, [json!(""), json!(""), json!(""), json!(1), json!(["x", "y"]), json!([]), json!("#ff0000"), json!("2026-12-24"), json!("")]);
    }

    #[test]
    fn refused_a_change_goes_back() {
        let mut m = Made::of("col\n  number #n =1 ?set\n  radio #r a | b ?pick\n");
        m.press("n2.more");
        m.wait(500.);
        let call = |m: &Made| m.asked.iter().rev().find_map(|e| match e { Effect::Ask { call, .. } => Some(call.clone()), _ => None }).unwrap();
        assert_eq!(m.get("n"), json!(2));
        let c = call(&m);
        m.ui.answered(&c, false, "too many");
        assert_eq!((m.get("n"), says(&m.at("n2.wrong"))), (json!(1), "too many".into()));
        // A choice waits for the yes.
        m.press("n3.b");
        assert_eq!(m.get("r"), json!("a"));
        let c = call(&m);
        m.ui.answered(&c, true, "");
        assert_eq!(m.get("r"), json!("b"));
    }

    #[test]
    fn numbers_and_colors_as_written() {
        assert_eq!((read("1,200.5"), read("-3"), read("4x"), read("inf"), read("")), (Some(1200.5), Some(-3.), None, None, None));
        assert_eq!((hex_of("0"), hex_of("#abc"), hex_of("tan")), (Some("000000".into()), Some("AABBCC".into()), None));
        assert_eq!((bytes(999.), bytes(1_234_567.), listed(" image/*, .pdf")), ("999 B".into(), "1.2 MB".into(), "images, .pdf".into()));
        assert!(email("a@b.co") && email("a@localhost") && !email("a@") && !email("a b@c.d") && url("https://a.b") && !url("a.b"));
        assert!(accepts("", "a", "") && accepts(".PDF", "x.pdf", "") && accepts("image/*", "x", "image/png") && !accepts("image/*,.pdf", "x.zip", "application/zip"));
    }
}
