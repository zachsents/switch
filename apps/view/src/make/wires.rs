//! What's drawn on by hand: a pad to put a point on, wires between ports, ranges along tracks.

use jot_runtime::value::num;
use serde_json::json;

use super::groups::within_mut;
use super::traits::{ARROWS, arrow, arrows, dragged, settle, settle_as, state, told};
use super::*;
use crate::event::Effect;
use crate::ui::{Base, Family, Ink, Op};

/// Between two tracks, in points.
const LANES: f32 = 4.;
/// How near a port's middle a wire let go of still reaches it, in points.
const NEAR: f32 = 28.;

// ---------------------------------------------------------------- shapes

fn fill(d: Vec<f32>, ink: &str) -> Op {
    Op::Fill { d: d.into(), ink: Ink::Flat(ink.into()), alpha: None }
}

fn rect(x: f32, y: f32, w: f32, h: f32) -> Vec<f32> {
    vec![0., x, y, 1., x + w, y, 1., x + w, y + h, 1., x, y + h, 3.]
}

fn round(x: f32, y: f32, r: f32) -> Vec<f32> {
    let k = r * 0.552_284_8;
    vec![0., x + r, y, 2., x + r, y + k, x + k, y + r, x, y + r, 2., x - k, y + r, x - r, y + k, x - r, y, 2., x - r, y - k, x - k, y - r, x, y - r, 2., x + k, y - r, x + r, y - k, x + r, y, 3.]
}

fn words(t: &str, x: f32, y: f32, align: TextAlign, base: Base, ink: &str) -> Op {
    Op::Text { t: t.into(), size: 11., weight: 400, family: Family::Sans, align, base, width: None, m: [1., 0., 0., 1., x, y], ink: Ink::Flat(ink.into()), alpha: None }
}

/// A wire's outline: out of one point, into another, `da` and `db` the ways it leaves them.
fn wire((ax, ay, da): (f32, f32, f32), (bx, by, db): (f32, f32, f32), wide: f32) -> Vec<f32> {
    let k = ((bx - ax).abs() / 2.).max(30.);
    let (c, d) = (ax + k * da, bx + k * db);
    let at = |t: f32| {
        let u = 1. - t;
        let of = |a: f32, b: f32, c: f32, d: f32| u * u * u * a + 3. * u * u * t * b + 3. * u * t * t * c + t * t * t * d;
        let slope = |a: f32, b: f32, c: f32, d: f32| u * u * (b - a) + 2. * u * t * (c - b) + t * t * (d - c);
        let (x, y, dx, dy) = (of(ax, c, d, bx), of(ay, ay, by, by), slope(ax, c, d, bx), slope(ay, ay, by, by));
        let long = dx.hypot(dy).max(0.001);
        (x, y, -dy / long * wide / 2., dx / long * wide / 2.)
    };
    const STEPS: usize = 24;
    let along: Vec<_> = (0..=STEPS).map(|k| at(k as f32 / STEPS as f32)).collect();
    let mut d = vec![];
    for (x, y, nx, ny) in &along {
        d.extend([if d.is_empty() { 0. } else { 1. }, x + nx, y + ny]);
    }
    for (x, y, nx, ny) in along.iter().rev() {
        d.extend([1., x - nx, y - ny]);
    }
    d.push(3.);
    d
}

/// A figure that moves whenever what a drawing's made from does.
fn stamp(of: &impl std::fmt::Debug) -> u32 {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut h = DefaultHasher::new();
    format!("{of:?}").hash(&mut h);
    h.finish() as u32
}

/// What a finger or a pointer does on a drawing, as a drag from where it came down. A client that follows a drag
/// past its edges tells it as one; a plain press is only `Pointer`'s.
fn on_drawing(e: &Event, down: bool) -> Option<(Phase, f32, f32)> {
    Some(match e {
        Event::Pointer { kind, x, y } => match kind.as_str() {
            "down" => (Phase::Start, *x, *y),
            "move" if down => (Phase::Move, *x, *y),
            "up" if down => (Phase::End, *x, *y),
            _ => return None,
        },
        Event::Drag { phase, x, y, .. } if down => (if *phase == Phase::Start { Phase::Move } else { *phase }, *x, *y),
        _ => return None,
    })
}

// ---------------------------------------------------------------- a pad

impl Cx<'_> {
    /// A field to put a point on: its `#id` is `{x, y}`, each 0 to 1, up being more.
    pub(super) fn pad(&mut self, n: &Rc<Node>, i: &In) -> View {
        let id = format!("{}.pad", self.id(n, i));
        let l = self.look();
        let (x, y) = point_of(&state(self.ui, n, &i.at));
        let axis = |cx: &Self, k: &str, or: &str| Some(cx.said(n, k, i)).filter(|s| !s.is_empty()).unwrap_or_else(|| or.into());
        let names = (axis(self, "xlabel", "X"), axis(self, "ylabel", "Y"));
        let shown = (n.prop("xlabel").map(|_| names.0.clone()), n.prop("ylabel").map(|_| names.1.clone()));
        let mut v = self.painted(&id, stamp(&(x, y, &l.ink, &shown)), move |_, f| {
            let (px, py) = (f.w * x as f32, f.h * (1. - y as f32));
            let mut ops: Vec<Op> = (1..4).flat_map(|k| [rect(f.w * k as f32 / 4., 0., 1., f.h), rect(0., f.h * k as f32 / 4., f.w, 1.)]).map(|d| fill(d, &l.hair)).collect();
            ops.extend([rect(px - 0.5, 0., 1., f.h), rect(0., py - 0.5, f.w, 1.)].map(|d| fill(d, &l.ink3)));
            ops.extend(shown.0.iter().map(|w| words(w, f.w - 6., f.h - 4., TextAlign::End, Base::Bottom, &l.ink2)));
            ops.extend(shown.1.iter().map(|w| words(w, 6., 4., TextAlign::Start, Base::Top, &l.ink2)));
            ops.extend([fill(round(px, py, 8.), &l.bg), fill(round(px, py, 6.), &l.ink)]);
            Drawing { ops, again: None }
        });
        v = v.edge(0, Weight::Section).edge(1, Weight::Section).edge(2, Weight::Section).edge(3, Weight::Section);
        (v.style.grow, v.style.min_h) = (1., Some(Len::Pt(160.)));
        if i.alone() {
            let s = self.sizes();
            v.style.margin = [s.gap / 2., s.inset, s.gap / 2., s.inset];
        }
        v.said = Said { role: Some(Role::Slider), label: self.name(n, i), value: format!("{} {}%, {} {}%", names.0, (x * 100.).round(), names.1, (y * 100.).round()), ..Said::default() };
        if self.off(n, i) {
            v.said.off = true;
            return v;
        }
        v.on.focus = Some(Focus::Tab);
        v.on.size = true;
        // On a phone the drawing tells the finger's way itself.
        v.on.drag = (!self.phone()).then_some(Axis::Both);
        v.on.keys = arrows(&["", "shift+"]);
        v.on.keys.extend(["PageUp", "PageDown", "Home", "End"].map(str::to_string));
        let step = self.num(n, "step", i).filter(|s| *s > 0.).unwrap_or(0.01);
        let snap = move |x: f64, y: f64| {
            let to = |v: f64| {
                let places = 10f64.powi(decimals(step));
                (((v / step).round() * step).clamp(0., 1.) * places).round() / places
            };
            json!({ "x": num(to(x)), "y": num(to(y)) })
        };
        let (n, at, from) = (n.clone(), i.at.clone(), format!("{}.from", self.id(n, i)));
        self.hand(&id.clone(), move |ui, e| {
            if let Event::Size { x, y, w, h } = e {
                return ui.boxed(&id, [*x, *y, *w, *h]);
            }
            if let Event::Key { key } = e {
                let was = state(ui, &n, &at);
                let (x, y) = point_of(&was);
                let to = match (arrow(key), key.as_str()) {
                    (Some((dx, dy, far)), _) => {
                        let by = if far { step * 10. } else { step };
                        snap(x + dx * by, y - dy * by)
                    }
                    (_, "Home") => snap(0., y),
                    (_, "End") => snap(1., y),
                    (_, "PageUp") => snap(x, y + 0.1),
                    _ => snap(x, y - 0.1),
                };
                if point_of(&to) != (x, y) {
                    settle(ui, &n, &at, was, to);
                }
                return;
            }
            let down = !ui.held(&from).value.is_null();
            let Some((phase, x, y)) = on_drawing(e, down) else { return };
            let [.., w, h] = ui.held(&id).size.unwrap_or([0., 0., 1., 1.]);
            let to = snap(f64::from(x / w.max(1.)), 1. - f64::from(y / h.max(1.)));
            dragged(ui, &n, &at, phase, |_| Value::Null, |_, _| to.clone());
            if phase == Phase::Start {
                dragged(ui, &n, &at, Phase::Move, |_| Value::Null, |_, _| to.clone());
            }
        });
        v
    }
}

fn point_of(v: &Value) -> (f64, f64) {
    let of = |k: &str| number(&v[k]).unwrap_or(0.);
    if v.is_object() { (of("x").clamp(0., 1.), of("y").clamp(0., 1.)) } else { (0.5, 0.5) }
}

// ---------------------------------------------------------------- wires

/// Somewhere a wire goes: its name in the links, and its view.
#[derive(Clone, Debug)]
struct Port {
    key: String,
    view: String,
}

/// The ports under an element, in its rows too.
fn ports(ui: &Ui, n: &Node, at: &At, out: &mut Vec<Port>) {
    for at in ui.store.items(n, at).map_or_else(|| vec![at.clone()], |rows| rows.into_iter().map(|it| it.at).collect()) {
        for k in &n.kids {
            if k.options.iter().any(|o| o == "port") || truthy(&ui.store.prop(k, "port", &at)) {
                let words = [k.id.clone().unwrap_or_default(), ui.store.label(k, &at), k.value.as_ref().map(|e| text(&ui.store.eval(e, &at)).into_owned()).unwrap_or_default(), k.key.clone()];
                out.push(Port { key: words.into_iter().find(|w| !w.is_empty()).unwrap_or_default(), view: at.name(&k.key) });
            }
            ports(ui, k, &at, out);
        }
    }
}

fn links(v: &Value) -> Vec<(String, String)> {
    v.as_array().into_iter().flatten().filter_map(|l| Some((l["from"].as_str()?.to_string(), l["to"].as_str()?.to_string()))).collect()
}

/// What an element's wires are made from.
struct Wires {
    n: Rc<Node>,
    at: At,
    id: String,
    ports: Vec<Port>,
}

impl Wires {
    /// A port's box, from the element's top left.
    fn place(&self, ui: &Ui, port: &str) -> Option<[f32; 4]> {
        let [bx, by, ..] = ui.held(&format!("{}.whole", self.id)).size?;
        let [x, y, w, h] = ui.held(&format!("{}.at", self.ports.iter().find(|p| p.key == port)?.view)).size?;
        Some([x - bx, y - by, w, h])
    }

    fn arm(&self) -> String {
        format!("{}.arm", self.id)
    }

    /// The nearest other port an arrow points at from one.
    fn toward(&self, ui: &Ui, from: &str, skip: &str, (dx, dy): (f32, f32)) -> Option<String> {
        let middle = |k: &str| self.place(ui, k).map(|[x, y, w, h]| (x + w / 2., y + h / 2.));
        let (x, y) = middle(from)?;
        let mut best: Option<(f32, &Port)> = None;
        for p in self.ports.iter().filter(|p| p.key != from && p.key != skip) {
            let Some((a, b)) = middle(&p.key) else { continue };
            let ahead = (a - x) * dx + (b - y) * dy;
            let aside = ((a - x) * dy + (b - y) * dx).abs();
            // What lies more to the side than ahead comes after all that's ahead.
            let far = ahead + aside * 2. + if aside > ahead { 1e6 } else { 0. };
            if ahead > 0.5 && best.is_none_or(|(least, _)| far < least) {
                best = Some((far, p));
            }
        }
        best.map(|(_, p)| p.key.clone())
    }

    /// The port a wire let go of here goes to.
    fn near(&self, ui: &Ui, from: &str, x: f32, y: f32) -> Option<String> {
        let mut found: Vec<(f32, &Port)> = self
            .ports
            .iter()
            .filter(|p| p.key != from)
            .filter_map(|p| {
                let [px, py, w, h] = self.place(ui, &p.key)?;
                let far = (px + w / 2. - x).hypot(py + h / 2. - y);
                let inside = x >= px && x <= px + w && y >= py && y <= py + h;
                (inside || far <= NEAR).then_some((if inside { 0. } else { far }, p))
            })
            .collect();
        found.sort_by(|a, b| a.0.total_cmp(&b.0));
        found.first().map(|(_, p)| p.key.clone())
    }

    /// Joins two ports; a pair that's joined already comes apart.
    fn join(&self, ui: &mut Ui, from: &str, to: &str) {
        let was = state(ui, &self.n, &self.at);
        let mut all = links(&was);
        let count = all.len();
        all.retain(|(a, b)| !(a == from && b == to || a == to && b == from));
        let joined = all.len() == count;
        if joined {
            all.push((from.into(), to.into()));
        }
        ui.say(&if joined { format!("Connected {from} to {to}.") } else { format!("Disconnected {from} from {to}.") }, false);
        self.put(ui, was, all, json!({ "from": from, "to": to, "connected": joined }));
    }

    fn unplug(&self, ui: &mut Ui, port: &str) {
        let was = state(ui, &self.n, &self.at);
        let mut all = links(&was);
        let count = all.len();
        all.retain(|(a, b)| a != port && b != port);
        if all.len() < count {
            ui.say(&format!("Unplugged {port}."), false);
            self.put(ui, was, all, json!({ "from": port, "to": null, "connected": false }));
        }
    }

    fn put(&self, ui: &mut Ui, was: Value, all: Vec<(String, String)>, value: Value) {
        let all = Value::Array(all.into_iter().map(|(from, to)| json!({ "from": from, "to": to })).collect());
        settle_as(ui, &self.n, &self.at, was, all, value);
    }

    fn drawing(&self, ui: &Ui, l: &Look) -> Drawing {
        // A wire leaves the side of its port that faces where it goes.
        let edge = |[x, y, w, h]: [f32; 4], to: f32| if to >= x + w / 2. { (x + w, y + h / 2., 1.) } else { (x, y + h / 2., -1.) };
        let between = |a: [f32; 4], b: [f32; 4]| wire(edge(a, b[0] + b[2] / 2.), edge(b, a[0] + a[2] / 2.), 1.5);
        let mut ops: Vec<Op> = links(&state(ui, &self.n, &self.at)).iter().filter_map(|(a, b)| Some(fill(between(self.place(ui, a)?, self.place(ui, b)?), &l.ink2))).collect();
        let arm = ui.held(&self.arm());
        if let Some(from) = arm.at.as_ref().and_then(|p| self.place(ui, p)) {
            if let Some(to) = arm.value["to"].as_str().and_then(|p| self.place(ui, p)) {
                ops.push(fill(between(from, to), &l.go));
            } else if let (Some(x), Some(y)) = (number(&arm.value["x"]), number(&arm.value["y"])) {
                let (x, y) = (x as f32, y as f32);
                let out = edge(from, x);
                ops.extend([fill(wire(out, (x, y, -out.2), 1.5), &l.go), fill(round(x, y, 4.), &l.go)]);
            }
        }
        Drawing { ops, again: None }
    }
}

impl Cx<'_> {
    /// Its `port` parts joined by wires: dragged from one to another, or one pressed and then the other; the
    /// same pair again comes apart. Its `#id` is `[{from, to}]`.
    pub(super) fn connects(&mut self, n: &Rc<Node>, i: &In, v: &mut View) {
        self.unpressed(n, i, v);
        let id = self.id(n, i);
        let mut found = vec![];
        ports(self.ui, n, &i.at, &mut found);
        let w = Rc::new(Wires { n: n.clone(), at: i.at.clone(), id: id.clone(), ports: found });
        let now = links(&state(self.ui, n, &i.at));
        let arm = self.ui.held(&w.arm()).clone();
        let l = self.look();
        for p in &w.ports {
            let Some(port) = within_mut(v, &p.view) else { continue };
            let to: Vec<&str> = now.iter().filter_map(|(a, b)| if *a == p.key { Some(b.as_str()) } else { (*b == p.key).then_some(a.as_str()) }).collect();
            let armed = arm.at.as_deref() == Some(&p.key);
            let aimed = arm.value["to"].as_str() == Some(&p.key);
            if port.style.pad == [0.; 4] {
                port.style.pad = if self.phone() { [12., 10., 12., 10.] } else { [4., 8., 4., 8.] };
            }
            let ink = (armed || aimed).then(|| l.go.clone());
            port.style.paint.lines = std::array::from_fn(|_| Some(Edge { weight: Weight::Section, ink: ink.clone() }));
            port.style.paint.bg.get_or_insert(if aimed { l.hover.clone() } else { l.bg.clone() });
            if let Part::Text(t) = &mut port.part {
                t.align = TextAlign::Center;
            }
            port.said.label = p.key.clone();
            port.said.role = Some(Role::Button);
            port.said.hint = if to.is_empty() { "Not connected".into() } else { format!("Connected to {}", to.join(", ")) };
            port.said.value = if armed { "Connecting".into() } else { String::new() };
            (port.on.size, port.on.press) = (true, true);
            port.on.drag = Some(Axis::Both);
            port.on.focus = Some(Focus::Tab);
            port.on.keys = if armed { ARROWS.iter().chain(&[" ", "Enter", "Escape"]).map(|k| k.to_string()).collect() } else { vec!["Delete".into(), "Backspace".into()] };
            self.out.hands.remove(&p.view);
            let (w, key) = (w.clone(), p.key.clone());
            self.hand(&p.view.clone(), move |ui, e| plugged(ui, &w, &key, e));
        }
        v.on.size = true;
        let whole = format!("{id}.whole");
        let boxes: Vec<_> = w.ports.iter().map(|p| w.place(self.ui, &p.key)).collect();
        let seq = stamp(&(&now, &boxes, &arm.at, &arm.value, &l.ink2));
        self.hand(&v.id, move |ui, e| {
            if let Event::Size { x, y, w, h } = e {
                ui.boxed(&whole, [*x, *y, *w, *h]);
                ui.touch();
            }
        });
        let zero = Some(Len::Pt(0.));
        let lines = self.painted(&format!("{id}.wires"), seq, move |ui, _| w.drawing(ui, &l)).style(|s| s.place = Some(Place { top: zero, right: zero, bottom: zero, left: zero })).said(|s| s.hidden = true);
        // Under its ports.
        v.kids.insert(0, lines);
    }
}

/// What happens to a port.
fn plugged(ui: &mut Ui, w: &Wires, key: &str, e: &Event) {
    let arm = w.arm();
    let from = ui.held(&arm).at.clone();
    let let_go = |ui: &mut Ui| {
        let h = ui.hold(&arm);
        (h.at, h.value) = (None, Value::Null);
    };
    match e {
        Event::Size { x, y, w: wide, h } => {
            let port = w.ports.iter().find(|p| p.key == key).map(|p| p.view.clone()).unwrap_or_default();
            ui.boxed(&format!("{port}.at"), [*x, *y, *wide, *h]);
            ui.touch();
        }
        Event::Drag { phase, x, y, .. } => {
            let Some([px, py, ..]) = w.place(ui, key) else { return };
            let (x, y) = (px + x, py + y);
            let to = w.near(ui, key, x, y);
            match phase {
                Phase::Start | Phase::Move => {
                    let h = ui.hold(&arm);
                    (h.at, h.value) = (Some(key.into()), to.map_or_else(|| json!({ "x": x, "y": y }), |to| json!({ "to": to })));
                }
                Phase::End => {
                    let_go(ui);
                    if let Some(to) = to {
                        w.join(ui, key, &to);
                    }
                }
                Phase::Cancel => let_go(ui),
            }
        }
        Event::Press { .. } => match from {
            Some(from) => {
                let_go(ui);
                if from != key {
                    w.join(ui, &from, key);
                }
            }
            None => {
                let h = ui.hold(&arm);
                (h.at, h.value) = (Some(key.into()), Value::Null);
                ui.say(&format!("Connecting {key}. Choose another port."), false);
            }
        },
        Event::Key { key: k } if from.is_some() => {
            let to = ui.held(&arm).value["to"].as_str().map(str::to_string);
            if let Some((dx, dy, _)) = arrow(k) {
                if let Some(next) = w.toward(ui, to.as_deref().unwrap_or(key), key, (dx as f32, dy as f32)) {
                    ui.say(&next, false);
                    ui.hold(&arm).value = json!({ "to": next });
                }
                return;
            }
            let_go(ui);
            if let (Some(to), true) = (to, k != "Escape") {
                w.join(ui, key, &to);
            }
        }
        Event::Key { .. } => w.unplug(ui, key),
        _ => {}
    }
}

// ---------------------------------------------------------------- ranges along tracks

/// A range on a track.
#[derive(Clone, Debug, PartialEq)]
struct Span {
    key: String,
    track: String,
    start: f64,
    end: f64,
    title: String,
    tone: Option<Tone>,
}

/// What an element's ranges are drawn on: its tracks, and what they run over.
struct Board {
    n: Rc<Node>,
    at: At,
    id: String,
    tracks: Vec<String>,
    least: f64,
    most: f64,
    step: f64,
    /// The shortest one, and how long a press makes one.
    short: f64,
    size: Option<f64>,
    overlap: bool,
    unit: String,
    fmt: String,
    title: String,
}

/// Which way a range changes: all of it, or one end.
#[derive(Clone, Copy, PartialEq)]
enum End {
    Whole,
    Start,
    Finish,
}

impl Board {
    fn rows(&self, ui: &Ui) -> Vec<Value> {
        let all = match &self.n.bind {
            Some(bind) => ui.store.read(bind).into_owned(),
            None => state(ui, &self.n, &self.at),
        };
        if let Value::Array(a) = all { a } else { vec![] }
    }

    fn spans(&self, ui: &Ui) -> Vec<Span> {
        let words = |v: &Value| text(v).into_owned();
        self.rows(ui)
            .iter()
            .enumerate()
            .filter(|(_, r)| !r["track"].is_null())
            .map(|(i, r)| Span { key: key(r, i), track: words(&r["track"]), start: number(&r["start"]).unwrap_or(0.), end: number(&r["end"]).unwrap_or(0.), title: words(&r["title"]), tone: Tone::of(&words(&r["tone"])) })
            .collect()
    }

    fn snap(&self, v: f64) -> f64 {
        self.on_grid(((v - self.least) / self.step).round())
    }

    /// So many steps along, to the step's own places.
    fn on_grid(&self, steps: f64) -> f64 {
        let places = 10f64.powi(decimals(self.step).max(decimals(self.least)));
        ((self.least + steps * self.step) * places).round() / places
    }

    /// The same, kept on the board and no shorter than it may be: by moving it, or by the end that's changed.
    fn fit(&self, mut s: Span, by: End) -> Span {
        match by {
            End::Whole => {
                let long = s.end - s.start;
                s.start = s.start.min(self.most - long).max(self.least);
                s.end = s.start + long;
            }
            End::Finish => s.end = s.end.max(s.start + self.short).min(self.most),
            End::Start => s.start = s.start.min(s.end - self.short).max(self.least),
        }
        s
    }

    fn free(&self, ui: &Ui, s: &Span) -> bool {
        self.overlap || self.spans(ui).iter().all(|o| o.key == s.key || o.track != s.track || o.end <= s.start || o.start >= s.end)
    }

    fn reads(&self, ui: &Ui, v: f64) -> String {
        if !self.fmt.is_empty() {
            return ui.store.shown(&num(v), &self.fmt);
        }
        if self.unit == "h" {
            let minutes = (v * 60.).round() as i64;
            return format!("{}:{:02}", minutes.div_euclid(60), minutes.rem_euclid(60));
        }
        format!("{}{}", ui.store.shown(&num((v * 100.).round() / 100.), ""), self.unit)
    }

    fn times(&self, ui: &Ui, s: &Span) -> String {
        format!("{}–{}", self.reads(ui, s.start), self.reads(ui, s.end))
    }

    fn label(&self, ui: &Ui, s: &Span) -> String {
        format!("{} {}, {}", if s.title.is_empty() { "Span" } else { &s.title }, self.times(ui, s), s.track)
    }

    /// How far along the board a value is, 0 to 1.
    fn share(&self, v: f64) -> f32 {
        ((v - self.least) / (self.most - self.least)).clamp(0., 1.) as f32
    }

    /// Where it's kept while it's drawn, moved or sized by hand.
    fn draft(&self) -> String {
        format!("{}.draft", self.id)
    }

    fn drafted(&self, ui: &Ui) -> Option<Span> {
        let h = ui.held(&self.draft());
        let v = &h.value;
        Some(Span { key: h.at.clone()?, track: v["track"].as_str()?.into(), start: number(&v["start"])?, end: number(&v["end"])?, title: text(&v["title"]).into_owned(), tone: Tone::of(&text(&v["tone"])) })
    }

    /// Holds a range as the hand has it; one with no room there stays as it was last.
    fn hold(&self, ui: &mut Ui, s: &Span) {
        if self.free(ui, s) {
            let h = ui.hold(&self.draft());
            (h.at, h.value) = (Some(s.key.clone()), json!({ "track": s.track, "start": s.start, "end": s.end, "title": s.title }));
        }
    }

    fn let_go(&self, ui: &mut Ui) -> Option<Span> {
        let s = self.drafted(ui);
        let h = ui.hold(&self.draft());
        (h.at, h.value) = (None, Value::Null);
        s
    }

    /// Writes a range as it is now (none: it's gone), and tells it.
    fn change(self: &Rc<Self>, ui: &mut Ui, action: &str, s: &Span) {
        let mut all = self.rows(ui);
        let at = all.iter().enumerate().position(|(i, r)| key(r, i) == s.key);
        let mut row = at.map_or_else(|| json!({ "id": s.key, "title": s.title }), |k| all[k].clone());
        (row["track"], row["start"], row["end"]) = (json!(s.track), num(s.start), num(s.end));
        match (at, action) {
            (Some(k), "delete") => drop(all.remove(k)),
            (Some(k), _) if all[k] == row => return,
            (Some(k), _) => all[k] = row.clone(),
            (None, _) => all.push(row.clone()),
        }
        let label = self.label(ui, s);
        ui.say(&match action {
            "draw" => format!("Added {label}."),
            "delete" => format!("Deleted {label}."),
            _ => format!("{label}."),
        }, false);
        let value = json!({ "id": s.key, "action": action, "span": if action == "delete" { Value::Null } else { row } });
        let b = self.clone();
        told(ui, &self.n, &self.at, value, move |ui| match &b.n.bind {
            Some(bind) => ui.set(bind, Value::Array(all.clone())),
            None => super::traits::put_state(ui, &b.n, &b.at, Value::Array(all.clone())),
        });
    }

    /// A new one's name, that none has.
    fn fresh(&self, ui: &Ui) -> String {
        let taken = self.spans(ui);
        let name = format!("new-{}", ui.now as u64);
        (1..).map(|k| if k == 1 { name.clone() } else { format!("{name}-{k}") }).find(|k| taken.iter().all(|s| s.key != *k)).unwrap_or(name)
    }

    fn fresh_at(&self, ui: &Ui, track: &str, start: f64, long: f64) -> Span {
        self.fit(Span { key: self.fresh(ui), track: track.into(), start, end: start + long, title: self.title.clone(), tone: None }, End::Whole)
    }

    /// The first room on a track for a new one.
    fn gap(&self, ui: &Ui, track: &str) -> Option<Span> {
        let long = self.size.unwrap_or(self.short).min(self.most - self.least);
        let count = ((self.most - self.least - long) / self.step).round().max(0.) as usize;
        (0..=count).map(|k| self.fresh_at(ui, track, self.on_grid(k as f64), long)).find(|s| self.free(ui, s))
    }
}

/// A row's name, as its list has it.
fn key(row: &Value, i: usize) -> String {
    row.get("id").filter(|v| !v.is_null()).map_or_else(|| format!("s{i}"), |v| text(v).into_owned())
}

impl Cx<'_> {
    /// Tracks with ranges on them, a scale over them and what else is in the element after them. Empty room is
    /// drawn on for a new one; one's moved by its middle and sized by its ends.
    pub(super) fn spans(&mut self, n: &Rc<Node>, i: &In) -> Vec<View> {
        let id = self.id(n, i);
        let least = self.num(n, "min", i).unwrap_or(0.);
        let step = self.num(n, "step", i).filter(|s| *s > 0.).unwrap_or(1.);
        let tracks: Vec<String> = n.options.iter().filter(|o| !matches!(o.as_str(), "readonly" | "overlap")).cloned().collect();
        let b = Rc::new(Board {
            n: n.clone(),
            at: i.at.clone(),
            id: id.clone(),
            tracks: if tracks.is_empty() { vec!["Track".into()] } else { tracks },
            least,
            most: self.num(n, "max", i).filter(|m| *m > least).unwrap_or(least + 10.),
            step,
            short: ["minSize", "minsize"].iter().find_map(|k| self.num(n, k, i)).unwrap_or(step).max(step),
            size: self.num(n, "size", i).filter(|s| *s > 0.),
            overlap: self.on(n, "overlap", i),
            unit: self.said(n, "unit", i),
            fmt: self.said(n, "fmt", i),
            title: Some(self.said(n, "title", i)).filter(|t| !t.is_empty()).unwrap_or_else(|| "New".into()),
        });
        let still = self.on(n, "readonly", i) || self.off(n, i);
        let s = self.sizes();
        // Wide enough for its longest name.
        let wide = b.tracks.iter().map(|t| t.chars().count()).max().unwrap_or(0) as f32 * s.small.size * 0.58;
        let named = |cx: &Self, name: String, words: &str| cx.words(name, words, s.small, Some(&cx.look.ink2)).style(|st| (st.w, st.keep) = (Some(Len::Pt(wide.clamp(40., 130.))), true));
        let scale = self.scale(&b, still);
        let mut rows = vec![View::across(format!("{id}.over"), s.gap, vec![named(self, format!("{id}.over.l"), "").said(|s| s.hidden = true), scale])];
        let mut spans = b.spans(self.ui);
        // One that's carried to another track is still its own track's view, only drawn over the other: a finger
        // that holds it goes on holding it.
        let mut over = 0.;
        let draft = b.drafted(self.ui);
        if let Some(d) = draft.clone() {
            match spans.iter_mut().find(|s| s.key == d.key) {
                Some(s) => {
                    let at = |t: &str| b.tracks.iter().position(|n| n == t).unwrap_or(0) as f32;
                    over = (at(&d.track) - at(&s.track)) * (self.lane() + LANES);
                    (s.start, s.end) = (d.start, d.end);
                }
                None => spans.push(d),
            }
        }
        let mark = n.prop("mark").and_then(|_| self.num(n, "mark", i)).map(|m| b.share(m));
        for (k, name) in b.tracks.iter().enumerate() {
            let mut kids = vec![self.track(&b, k, still)];
            for span in spans.iter().filter(|s| s.track == *name) {
                let held = draft.as_ref().filter(|d| d.key == span.key);
                let mut v = self.span(&b, held.unwrap_or(span), still);
                if let (Some(_), Some(at)) = (held, &mut v.style.place) {
                    (at.top, at.bottom) = (Some(Len::Pt(1. + over)), Some(Len::Pt(1. - over)));
                }
                kids.push(v);
            }
            if let Some(at) = mark {
                kids.push(View::down(format!("{id}.m{k}"), 0., vec![]).said(|s| s.hidden = true).style(|s| {
                    (s.w, s.paint.bg) = (Some(Len::Pt(2.)), Some(self.look.needs.clone()));
                    s.place = Some(Place { top: Some(Len::Pt(0.)), bottom: Some(Len::Pt(0.)), left: Some(Len::Of { of: at }), right: None });
                }));
            }
            let mut on = View::new(format!("{id}.t{k}"), Part::Over).edge(0, Weight::Hair).edge(1, Weight::Hair).edge(2, Weight::Hair).edge(3, Weight::Hair);
            on.kids = kids;
            (on.style.grow, on.style.h) = (1., Some(Len::Pt(self.lane())));
            rows.push(View::across(format!("{id}.r{k}"), s.gap, vec![named(self, format!("{id}.n{k}"), name), on]));
        }
        rows.extend(self.picked_span(&b, &spans, still));
        let name = self.name(n, i);
        let mut board = View::down(format!("{id}.board"), LANES, rows).said(|s| (s.role, s.label) = (Some(Role::Group), name));
        if i.alone() {
            board.style.pad = [s.gap / 2., s.inset, s.gap / 2., s.inset];
        }
        let mut out = vec![board];
        out.extend(self.each(&n.kids, i));
        out
    }

    fn lane(&self) -> f32 {
        if self.phone() { 44. } else { 32. }
    }

    /// The figures over the tracks: as many as there's room to read.
    fn scale(&mut self, b: &Rc<Board>, still: bool) -> View {
        let span = b.most - b.least;
        let every = if still && span > 8. { (span / 4.).ceil() } else if span <= 12. { 1. } else if span <= 24. { 2. } else { (span / 10.).ceil() };
        let ticks: Vec<(f32, String)> = (0..).map(|k| b.least.ceil() + f64::from(k) * every).take_while(|v| *v <= b.most).map(|v| (b.share(v), b.reads(self.ui, v))).collect();
        let ink = self.look.ink3.clone();
        self.painted(&format!("{}.scale", b.id), stamp(&(&ticks, &ink)), move |_, f| {
            // Where one's words start and end, and the side they're from.
            let set = |(at, w): &(f32, String)| {
                let (x, long) = (at * f.w, w.chars().count() as f32 * 6.2);
                if *at < 0.01 { (0., long, TextAlign::Start) } else if *at > 0.99 { (x - long, x, TextAlign::End) } else { (x - long / 2., x + long / 2., TextAlign::Center) }
            };
            // As many as there's room for, all as far apart.
            let clear = |every: usize| {
                let mut free = f32::NEG_INFINITY;
                ticks.iter().step_by(every).map(set).all(|(from, to, _)| from >= std::mem::replace(&mut free, to + 6.))
            };
            let every = (1..=ticks.len()).find(|k| clear(*k)).unwrap_or(1);
            let ops = ticks.iter().step_by(every).map(|t| words(&t.1, t.0 * f.w, f.h / 2., set(t).2, Base::Middle, &ink)).collect();
            Drawing { ops, again: None }
        })
        .style(|s| (s.grow, s.h) = (1., Some(Len::Pt(14.))))
        .said(|s| s.hidden = true)
    }

    /// A track's empty room: drawn along for a new range, or pressed for one of `size:`. Enter puts one in the
    /// first room there is.
    fn track(&mut self, b: &Rc<Board>, k: usize, still: bool) -> View {
        let name = format!("{}.t{k}.room", b.id);
        let hair = self.look.hair.clone();
        let mut v = self.painted(&name, stamp(&hair), move |_, f| Drawing { ops: (1..8).map(|k| fill(rect(f.w * k as f32 / 8., 0., 1., f.h), &hair)).collect(), again: None });
        v.on.size = true;
        let track = b.tracks[k].clone();
        v.said = Said { role: Some(if still { Role::List } else { Role::Button }), label: if still { track.clone() } else { format!("{track}: add") }, ..Said::default() };
        let (b, id) = (b.clone(), name.clone());
        if !still {
            v.on.focus = Some(Focus::Tab);
            v.on.keys = vec!["Enter".into(), " ".into()];
            v.on.drag = (!self.phone()).then_some(Axis::Across);
        }
        self.hand(&name, move |ui, e| {
            if let Event::Size { x, y, w, h } = e {
                return ui.boxed(&id, [*x, *y, *w, *h]);
            }
            if still {
                return;
            }
            if let Event::Key { .. } = e {
                match b.gap(ui, &track) {
                    Some(s) => {
                        b.change(ui, "draw", &s);
                        ui.effect(Effect::Focus { view: format!("{}.s.{}", b.id, s.key) });
                    }
                    None => ui.say(&format!("No room on {track}."), false),
                }
                return;
            }
            let from = ui.held(&id).value.clone();
            let Some((phase, x, _)) = on_drawing(e, !from.is_null()) else { return };
            let wide = ui.held(&id).size.map_or(1., |[.., w, _]| w.max(1.));
            let at = b.least + f64::from((x / wide).clamp(0., 1.)) * (b.most - b.least);
            let start = number(&from[0]).unwrap_or(at);
            // A few points are still a press.
            let moved = from[1] == json!(true) || f64::from((start - at).abs() as f32 * wide) / (b.most - b.least) > 3.;
            match phase {
                Phase::Start => ui.hold(&id).value = json!([at, false]),
                Phase::Cancel => {
                    ui.hold(&id).value = Value::Null;
                    b.let_go(ui);
                }
                Phase::Move if !moved => {}
                Phase::Move => {
                    ui.hold(&id).value = json!([start, true]);
                    let first = b.on_grid(((start - b.least) / b.step).floor());
                    let new = b.drafted(ui).map_or_else(|| b.fresh(ui), |s| s.key);
                    let blank = Span { key: new, track: track.clone(), start: first, end: first + b.step, title: b.title.clone(), tone: None };
                    let s = if at >= first { b.fit(Span { end: b.on_grid(((at - b.least) / b.step).ceil()), ..blank }, End::Finish) } else { b.fit(Span { start: b.on_grid(((at - b.least) / b.step).floor()), ..blank }, End::Start) };
                    b.hold(ui, &s);
                }
                Phase::End => {
                    ui.hold(&id).value = Value::Null;
                    if moved {
                        if let Some(s) = b.let_go(ui) {
                            b.change(ui, "draw", &s);
                        }
                    } else if let Some(size) = b.size {
                        let s = b.fresh_at(ui, &track, b.on_grid(((start - b.least) / b.step).floor()), size);
                        if b.free(ui, &s) {
                            b.change(ui, "draw", &s);
                        }
                    }
                }
            }
        });
        v
    }

    /// A range: its title and its times, a handle at each end.
    fn span(&mut self, b: &Rc<Board>, s: &Span, still: bool) -> View {
        let name = format!("{}.s.{}", b.id, s.key);
        let l = self.look();
        let small = self.sizes().figure;
        let (ground, lamp) = s.tone.map_or((l.hover.clone(), l.ink3.clone()), |t| (t.soft(&l), t.lamp(&l)));
        let line = |what: &str, words: &str, ink: &str| {
            let mut v = self.words(format!("{name}.{what}"), words, small, Some(ink));
            if let Part::Text(t) = &mut v.part {
                t.lines = 1;
            }
            v
        };
        let mut kids = vec![];
        if !s.title.is_empty() {
            kids.push(line("t", &s.title, &l.ink));
        }
        kids.push(line("w", &b.times(self.ui, s), &l.ink2));
        let from = b.share(s.start);
        let long = b.share(s.end) - from;
        // One too short for a word says none of them; its label has them all.
        if long * self.ui.env.width.unwrap_or(400.) * 0.7 < 28. {
            kids.clear();
        }
        // Over it, so they never make it longer than it is.
        let (none, room) = (Some(Len::Pt(0.)), Some(Len::Pt(8.)));
        let mut said = View::down(format!("{name}.in"), 0., kids).style(|s| s.place = Some(Place { top: none, bottom: none, left: room, right: None }));
        if let Part::Flow { justify, .. } = &mut said.part {
            *justify = Justify::Center;
        }
        let mut v = View::down(&name, 0., vec![said]);
        v.style = Style { w: Some(Len::Of { of: long }), clip: true, place: Some(Place { top: Some(Len::Pt(1.)), bottom: Some(Len::Pt(1.)), left: Some(Len::Of { of: from }), right: None }), ..v.style };
        v.style.paint.bg = Some(ground);
        v.style.paint.lines[3] = Some(Edge { weight: Weight::Strong, ink: Some(lamp) });
        v.said = Said { role: Some(if still { Role::ListItem } else { Role::Button }), label: b.label(self.ui, s), ..Said::default() };
        if still {
            return v;
        }
        v.said.hint = if self.phone() { String::new() } else { "Arrows move it, Shift and an arrow makes it longer or shorter, Delete takes it away".into() };
        v.on.drag = Some(Axis::Both);
        v.on.focus = Some(Focus::Tab);
        v.on.press = self.phone();
        v.on.keys = arrows(&[""]);
        v.on.keys.extend(["shift+ArrowLeft", "shift+ArrowRight", "Delete", "Backspace"].map(str::to_string));
        let (board, key, lane) = (b.clone(), s.key.clone(), f64::from(self.lane() + LANES));
        self.hand(&name, move |ui, e| match e {
            Event::Press { .. } => {
                let picked = format!("{}.picked", board.id);
                let on = ui.held(&picked).at.as_ref() == Some(&key);
                ui.hold(&picked).at = (!on).then(|| key.clone());
            }
            Event::Key { key: k } => nudged(ui, &board, &key, k),
            Event::Drag { phase, dx, dy, .. } => pulled(ui, &board, &key, End::Whole, *phase, f64::from(*dx), (f64::from(*dy) / lane).round() as isize),
            _ => {}
        });
        let wide = if self.phone() { 16. } else { 7. };
        for (what, end) in [("a", End::Start), ("z", End::Finish)] {
            let mut h = View::down(format!("{name}.{what}"), 0., vec![]).said(|s| s.hidden = true);
            let side = Some(Len::Pt(0.));
            h.style.w = Some(Len::Pt(wide));
            h.style.place = Some(Place { top: side, bottom: side, left: side.filter(|_| end == End::Start), right: side.filter(|_| end == End::Finish) });
            h.on.drag = Some(Axis::Across);
            let (board, key) = (b.clone(), s.key.clone());
            self.hand(&h.id, move |ui, e| {
                if let Event::Drag { phase, dx, .. } = e {
                    pulled(ui, &board, &key, end, *phase, f64::from(*dx), 0);
                }
            });
            v.kids.push(h);
        }
        v
    }

    /// On a phone, what the range that was tapped is, and the key that takes it away.
    fn picked_span(&mut self, b: &Rc<Board>, spans: &[Span], still: bool) -> Option<View> {
        let picked = self.ui.held(&format!("{}.picked", b.id)).at.clone().filter(|_| self.phone() && !still)?;
        let s = spans.iter().find(|s| s.key == picked)?.clone();
        let words = self.words(format!("{}.picked", b.id), b.label(self.ui, &s), self.sizes().small, None).style(|s| s.grow = 1.);
        let key = self.key(&format!("{}.delete", b.id), KeyLook::Danger, "Delete", "");
        let b = b.clone();
        let line = View::across(format!("{}.foot", b.id), self.sizes().gap, vec![words, key]).style(|s| s.min_h = Some(Len::Pt(self.sizes().row)));
        self.on_press(&format!("{}.delete", b.id), move |ui| b.change(ui, "delete", &s));
        Some(line)
    }
}

/// A range pulled by its middle or an end: `lanes` tracks down, too.
fn pulled(ui: &mut Ui, b: &Rc<Board>, key: &str, end: End, phase: Phase, dx: f64, lanes: isize) {
    if phase == Phase::Cancel {
        b.let_go(ui);
        return;
    }
    let Some(was) = b.spans(ui).into_iter().find(|s| s.key == key) else { return };
    let Some(track) = b.tracks.iter().position(|t| *t == was.track) else { return };
    let wide = ui.held(&format!("{}.t{track}.room", b.id)).size.map_or(300., |[.., w, _]| f64::from(w.max(1.)));
    let by = dx / wide * (b.most - b.least);
    let mut s = was.clone();
    match end {
        End::Whole => {
            s.start = b.snap(was.start + by);
            s.end = s.start + was.end - was.start;
            s.track = b.tracks[(track as isize + lanes).clamp(0, b.tracks.len() as isize - 1) as usize].clone();
        }
        End::Start => s.start = b.snap(was.start + by),
        End::Finish => s.end = b.snap(was.end + by),
    }
    let s = b.fit(s, end);
    b.hold(ui, &s);
    if phase == Phase::End && let Some(s) = b.let_go(ui) {
        b.change(ui, if end == End::Whole { "move" } else { "resize" }, &s);
    }
}

/// A key on a range.
fn nudged(ui: &mut Ui, b: &Rc<Board>, key: &str, k: &str) {
    let Some(was) = b.spans(ui).into_iter().find(|s| s.key == key) else { return };
    let track = b.tracks.iter().position(|t| *t == was.track).unwrap_or(0);
    let Some((dx, dy, far)) = arrow(k) else {
        b.change(ui, "delete", &was);
        return ui.effect(Effect::Focus { view: format!("{}.t{track}.room", b.id) });
    };
    let mut s = was.clone();
    if dy != 0. {
        let Some(to) = track.checked_add_signed(dy as isize).and_then(|t| b.tracks.get(t)) else { return };
        s.track = to.clone();
    } else if far {
        s.end += dx * b.step;
        s = b.fit(s, End::Finish);
    } else {
        (s.start, s.end) = (s.start + dx * b.step, s.end + dx * b.step);
        s = b.fit(s, End::Whole);
    }
    if s != was && b.free(ui, &s) {
        b.change(ui, if far { "resize" } else { "move" }, &s);
        if s.track != was.track {
            ui.effect(Effect::Focus { view: format!("{}.s.{key}", b.id) });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::made::{Made, says};

    fn value(m: &Made) -> Value {
        m.asked.iter().rev().find_map(|e| match e { Effect::Act { value, .. } => Some(value.clone()), _ => None }).unwrap_or_default()
    }

    fn drag(m: &mut Made, id: &str, phase: Phase, (x, y): (f32, f32), (dx, dy): (f32, f32)) {
        m.send(id, Event::Drag { phase, x, y, dx, dy, vx: 0., vy: 0., w: 100., h: 30., mods: vec![] });
    }

    fn point(m: &mut Made, id: &str, kind: &str, x: f32, y: f32) {
        m.send(id, Event::Pointer { kind: kind.into(), x, y });
    }

    fn size(m: &mut Made, id: &str, x: f32, y: f32, w: f32, h: f32) {
        m.send(id, Event::Size { x, y, w, h });
    }

    fn ops(m: &mut Made, id: &str, w: f32, h: f32) -> Vec<Op> {
        m.ui.canvas(id, Frame { w, h, scale: 1., ..Frame::default() }).ops
    }

    #[test]
    fn a_point_is_put_on_a_pad() {
        let jot = "col #mix +pad label:Mix xlabel:Warmth ylabel:Energy h:[180px] !mixed\n";
        for mut m in [Made::of(jot), Made::phone(jot, json!({}))] {
            assert_eq!(m.at("n1.pad").said.value, "Warmth 50%, Energy 50%");
            size(&mut m, "n1.pad", 0., 0., 200., 100.);
            point(&mut m, "n1.pad", "move", 10., 10.);
            assert!(m.get("mix").is_null(), "only passing over");
            point(&mut m, "n1.pad", "down", 50., 20.);
            assert_eq!((m.get("mix"), m.calls().len()), (json!({ "x": 0.25, "y": 0.8 }), 0));
            point(&mut m, "n1.pad", "move", 300., 60.);
            point(&mut m, "n1.pad", "up", 100., 60.);
            assert_eq!((value(&m), m.calls().len()), (json!({ "x": 0.5, "y": 0.4 }), 1), "told once it's let go of");
        }
        let mut m = Made::of(jot);
        size(&mut m, "n1.pad", 0., 0., 200., 100.);
        point(&mut m, "n1.pad", "down", 50., 20.);
        drag(&mut m, "n1.pad", Phase::Start, (54., 20.), (4., 0.));
        drag(&mut m, "n1.pad", Phase::Cancel, (90., 20.), (40., 0.));
        assert_eq!((m.at("n1.pad").said.value, m.calls().len()), ("Warmth 50%, Energy 50%".into(), 0), "Escape puts it back");
        m.key("n1.pad", "ArrowRight");
        assert_eq!(value(&m), json!({ "x": 0.51, "y": 0.5 }));
        m.key("n1.pad", "shift+ArrowUp");
        m.key("n1.pad", "PageUp");
        m.key("n1.pad", "End");
        assert_eq!(m.get("mix"), json!({ "x": 1, "y": 0.7 }));
        assert!(ops(&mut m, "n1.pad", 200., 100.).iter().any(|o| matches!(o, Op::Text { t, .. } if &**t == "Warmth")));
    }

    fn pipeline(phone: bool) -> Made {
        let jot = "row #wires +connect gap:8 !wired label:Pipeline\n  col\n    text \"Prompt\" port\n    text \"Context\" port\n  text \"Model\" port\n";
        let mut m = if phone { Made::phone(jot, json!({})) } else { Made::of(jot) };
        size(&mut m, "n1", 100., 100., 400., 100.);
        for (id, x, y) in [("n3", 100., 100.), ("n4", 100., 150.), ("n5", 300., 120.)] {
            size(&mut m, id, x, y, 80., 24.);
        }
        m
    }

    #[test]
    fn ports_are_wired() {
        let mut m = pipeline(false);
        assert!(ops(&mut m, "n1.wires", 400., 100.).is_empty());
        drag(&mut m, "n3", Phase::Start, (70., 10.), (4., 0.));
        drag(&mut m, "n3", Phase::Move, (150., 20.), (80., 10.));
        assert_eq!(ops(&mut m, "n1.wires", 400., 100.).len(), 2, "a wire, and its loose end");
        drag(&mut m, "n3", Phase::End, (215., 30.), (150., 20.));
        assert_eq!((m.get("wires"), value(&m)), (json!([{ "from": "Prompt", "to": "Model" }]), json!({ "from": "Prompt", "to": "Model", "connected": true })));
        let Op::Fill { d, .. } = &ops(&mut m, "n1.wires", 400., 100.)[0] else { panic!() };
        assert!(d[1] == 80. && (d[2] - 12.).abs() < 1., "from the side that faces it");
        assert_eq!((m.at("n5").said.hint.as_str(), m.at("n4").said.hint.as_str()), ("Connected to Prompt", "Not connected"));
        m.answer(Ok(json!({})));
        drag(&mut m, "n5", Phase::Start, (0., 0.), (4., 0.));
        drag(&mut m, "n5", Phase::End, (-60., 40.), (-60., 40.));
        assert_eq!(m.calls().len(), 1, "let go of over nothing");
        m.press("n4");
        m.key("n4", "ArrowRight");
        m.key("n4", "Enter");
        assert_eq!(m.get("wires").as_array().unwrap().len(), 2);
        m.answer(Ok(json!({})));
        m.key("n5", "Delete");
        assert_eq!((m.get("wires"), value(&m)), (json!([]), json!({ "from": "Model", "to": null, "connected": false })));
        m.press("n4");
        m.key("n4", "Escape");
        assert!(m.at("n4").on.keys.contains(&"Delete".into()));
    }

    #[test]
    fn two_taps_join_and_part_ports() {
        let mut m = pipeline(true);
        m.press("n3");
        assert_eq!(m.at("n3").said.value, "Connecting");
        m.press("n5");
        assert_eq!(m.get("wires"), json!([{ "from": "Prompt", "to": "Model" }]));
        m.answer(Ok(json!({})));
        m.press("n5");
        m.press("n3");
        assert_eq!((m.get("wires"), value(&m)["connected"].clone()), (json!([]), json!(false)), "the same two again come apart");
    }

    fn rooms(phone: bool) -> Made {
        let jot = "card \"Rooms\" @book +spans Atlas | Birch min:9 max:17 step:0.5 unit:h title:Booking !booked label:Bookings\n";
        let data = json!({ "book": [{ "id": "b1", "track": "Atlas", "start": 9.5, "end": 11, "title": "Standup", "room": 4 }, { "id": "b2", "track": "Birch", "start": 13, "end": 15, "title": "Review" }] });
        let mut m = if phone { Made::phone(jot, data) } else { Made::with(jot, data) };
        for k in 0..2 {
            size(&mut m, &format!("n1.t{k}.room"), 80., 40. + 36. * k as f32, 320., 32.);
        }
        m
    }

    #[test]
    fn a_range_is_moved_and_sized() {
        let mut m = rooms(false);
        assert_eq!(says(&m.at("n1.s.b1.w")), "9:30–11:00");
        assert_eq!(m.at("n1.s.b1").said.label, "Standup 9:30–11:00, Atlas");
        let at = |m: &mut Made, id: &str| m.at(id).style.place.unwrap().left;
        assert_eq!((at(&mut m, "n1.s.b1"), m.at("n1.s.b1").style.w), (Some(Len::Of { of: 0.0625 }), Some(Len::Of { of: 0.1875 })));
        drag(&mut m, "n1.s.b1", Phase::Start, (4., 4.), (4., 0.));
        drag(&mut m, "n1.s.b1", Phase::Move, (4., 4.), (78., 30.));
        let held = m.at("n1.s.b1").style.place.unwrap();
        assert_eq!((held.left, held.top, m.calls().len()), (Some(Len::Of { of: 0.3125 }), Some(Len::Pt(37.)), 0), "over the next track, still its own view");
        drag(&mut m, "n1.s.b1", Phase::End, (4., 4.), (78., 30.));
        let row = json!({ "id": "b1", "track": "Birch", "start": 11.5, "end": 13, "title": "Standup", "room": 4 });
        assert_eq!((value(&m), m.get("book")[0].clone()), (json!({ "id": "b1", "action": "move", "span": row }), row));
        m.answer(Ok(json!({})));
        drag(&mut m, "n1.s.b1.z", Phase::Start, (0., 0.), (4., 0.));
        drag(&mut m, "n1.s.b1.z", Phase::End, (0., 0.), (80., 0.));
        assert_eq!(m.get("book")[0]["end"], json!(13), "another is there");
        m.key("n1.s.b1", "ArrowLeft");
        assert_eq!(m.get("book")[0]["start"], json!(11));
        m.key("n1.s.b1", "shift+ArrowLeft");
        assert_eq!((m.get("book")[0]["start"].clone(), m.get("book")[0]["end"].clone()), (json!(11), json!(12)));
        m.key("n1.s.b1", "ArrowUp");
        assert_eq!(m.get("book")[0]["track"], json!("Atlas"));
        for _ in 0..4 {
            m.answer(Ok(json!({})));
        }
        m.key("n1.s.b1", "Delete");
        assert_eq!((m.get("book").as_array().unwrap().len(), value(&m)), (1, json!({ "id": "b1", "action": "delete", "span": null })));
    }

    #[test]
    fn a_range_is_drawn() {
        for mut m in [rooms(false), rooms(true)] {
            point(&mut m, "n1.t0.room", "down", 165., 10.);
            point(&mut m, "n1.t0.room", "up", 165., 10.);
            assert!(m.calls().is_empty(), "a press makes none unless it's said how long");
            point(&mut m, "n1.t0.room", "down", 165., 10.);
            point(&mut m, "n1.t0.room", "move", 215., 10.);
            point(&mut m, "n1.t0.room", "up", 215., 10.);
            let span = value(&m)["span"].clone();
            assert_eq!((&span["track"], &span["start"], &span["end"], &span["title"]), (&json!("Atlas"), &json!(13), &json!(14.5), &json!("Booking")));
            assert_eq!((value(&m)["action"].clone(), m.get("book").as_array().unwrap().len()), (json!("draw"), 3));
        }
        let mut m = rooms(false);
        m.key("n1.t0.room", "Enter");
        assert_eq!((value(&m)["span"]["start"].clone(), value(&m)["span"]["end"].clone()), (json!(9), json!(9.5)), "in the first room there is");
        let mut m = rooms(true);
        m.press("n1.s.b2");
        m.press("n1.delete");
        assert_eq!(value(&m)["action"], json!("delete"));
        assert!(!m.there("n1.s.b2") && !m.there("n1.delete"));
    }

    #[test]
    fn hours_are_only_shown() {
        let data = json!({ "day": [{ "track": "London", "start": 0, "end": 15 }, { "track": "Both", "start": 7, "end": 15, "tone": "positive" }] });
        let mut m = Made::with("col\n  col @day +spans London | Both min:0 max:24 unit:h readonly mark:#hour label:Awake\n  slider #hour 0..24 =12\n", data);
        let v = m.at("n2.s.r1");
        assert!(v.on.drag.is_none() && v.on.focus.is_none() && v.said.role == Some(Role::ListItem));
        assert_eq!(v.style.paint.lines[3].as_ref().unwrap().ink.as_deref(), Some("#1f8a5e"));
        assert_eq!(m.at("n2.m0").style.place.unwrap().left, Some(Len::Of { of: 0.5 }));
        let ticks: Vec<String> = ops(&mut m, "n2.scale", 400., 14.).into_iter().filter_map(|o| match o { Op::Text { t, .. } => Some(t.to_string()), _ => None }).collect();
        assert_eq!(ticks, ["0:00", "6:00", "12:00", "18:00", "24:00"]);
        assert_eq!(ops(&mut m, "n2.scale", 60., 14.).len(), 1, "only as many as there's room for");
        let mut short = Made::with("col @day +spans London min:0 max:24 unit:h readonly\n", json!({ "day": [{ "track": "London", "start": 23, "end": 24 }] }));
        let v = short.at("n1.s.r0");
        assert!(v.kids[0].kids.is_empty() && v.said.label.contains("23:00"), "one too short for a word is only named: {:?}", v.said);
        m.key("n2.t0.room", "Enter");
        assert_eq!(m.get("day").as_array().unwrap().len(), 2);
    }
}
