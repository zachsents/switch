//! What's moved by hand: put elsewhere, made larger, dragged and let go, thrown aside, panned and zoomed. Each
//! has the arrows' way too.

use jot_runtime::value::num;
use serde_json::json;

use super::traits::{arrow, arrows, dragged, put_state, settle, state, typed_in};
use super::*;

/// How long a move's own boxes may still be told, ms: they say nothing of where it rests.
const MOVING: f64 = 250.;
/// How long a view rests before it's told, ms.
const RESTS: f64 = 350.;
/// Past any size.
const FAR: f64 = 1e6;
/// How far a throw carries on by itself: what's left of its speed after each ms.
const GLIDE: f64 = 0.994;
const ZOOM: (f64, f64) = (0.25, 4.);

/// Two figures of a value, or what they are when it has none.
fn pair(v: &Value, a: &str, b: &str) -> Option<(f64, f64)> {
    Some((number(&v[a])?, number(&v[b]).unwrap_or(0.)))
}

/// Moves it from where it's laid, leaving its room there.
fn shift(v: &mut View, x: f64, y: f64) {
    let (x, y, m) = (x as f32, y as f32, &mut v.style.margin);
    *m = [m[0] + y, m[1] - x, m[2] - y, m[3] + x];
}

impl Cx<'_> {
    fn sized_by(&self, n: &Node, i: &In, names: [&str; 2]) -> Option<f64> {
        names.iter().find_map(|k| self.num(n, k, i)).filter(|v| *v > 0.)
    }

    /// What holds something that's moved or sized tells it the room it has.
    pub(super) fn gives_room(&mut self, n: &Rc<Node>, i: &In, v: &mut View) {
        let moved: Vec<&Rc<Node>> = n.kids.iter().filter(|k| k.has("movable") || k.has("resizable")).collect();
        if moved.is_empty() {
            return;
        }
        let at: Vec<At> = self.repeats(n, i).map_or_else(|| vec![i.at.clone()], |rows| rows.into_iter().map(|it| it.at).collect());
        let names: Vec<String> = at.iter().flat_map(|at| moved.iter().map(|k| format!("{}.room", at.name(&k.key)))).collect();
        v.on.size = true;
        self.hand(&v.id, move |ui, e| {
            if let Event::Size { x, y, w, h } = e {
                names.iter().for_each(|k| ui.boxed(k, [*x, *y, *w, *h]));
            }
        });
    }

    /// Put anywhere in what holds it, by `step:`; its `#id` is how far it is from where it's laid.
    pub(super) fn moves(&mut self, n: &Rc<Node>, i: &In, v: &mut View) {
        let id = self.id(n, i);
        let (x, y) = pair(&state(self.ui, n, &i.at), "x", "y").unwrap_or_default();
        let step = self.num(n, "step", i).filter(|s| *s > 0.).unwrap_or(4.);
        let bounded = self.prop(n, "bounded", i) != Value::Bool(false);
        self.unpressed(n, i, v);
        self.stops(n, i, v);
        v.on.drag = Some(Axis::Both);
        v.on.size = true;
        v.on.keys.extend(arrows(if typed_in(v) { &["alt+", "alt+shift+"] } else { &["", "shift+", "alt+", "alt+shift+"] }));
        v.said.value = format!("{x}, {y}");
        shift(v, x, y);
        let (rest, room) = (format!("{id}.rest"), format!("{id}.room"));
        let fits = {
            let rest = rest.clone();
            move |ui: &Ui, x: f64, y: f64| {
                let snap = |v: f64| (v / step).round() * step;
                let (mut x, mut y) = (snap(x), snap(y));
                if let (true, Some(own), Some(all)) = (bounded, ui.held(&rest).size, ui.held(&room).size) {
                    let within = |v: f64, at: usize| {
                        let least = f64::from(all[at] - own[at]);
                        v.clamp(least.min(0.), (least + f64::from(all[at + 2] - own[at + 2])).max(0.))
                    };
                    (x, y) = (within(x, 0), within(y, 1));
                }
                json!({ "x": num(x), "y": num(y) })
            }
        };
        let (n, at, name) = (n.clone(), i.at.clone(), v.said.label.clone());
        let say = move |ui: &mut Ui, v: &Value| ui.say(&format!("{name} moved to {}, {}.", v["x"], v["y"]), false);
        self.hand(&v.id, move |ui, e| match e {
            Event::Size { x, y, w, h } => {
                if ui.now - ui.held(&rest).n > MOVING {
                    let (dx, dy) = pair(&state(ui, &n, &at), "x", "y").unwrap_or_default();
                    ui.boxed(&rest, [x - dx as f32, y - dy as f32, *w, *h]);
                }
            }
            Event::Drag { phase, dx, dy, .. } => {
                ui.hold(&rest).n = ui.now;
                dragged(ui, &n, &at, *phase, |ui| state(ui, &n, &at), |ui, from| {
                    let (x, y) = pair(from, "x", "y").unwrap_or_default();
                    fits(ui, x + f64::from(*dx), y + f64::from(*dy))
                });
                if *phase == Phase::End {
                    let now = state(ui, &n, &at);
                    say(ui, &now);
                }
            }
            Event::Key { key } => {
                let Some((dx, dy, far)) = arrow(key) else { return };
                let was = state(ui, &n, &at);
                let (x, y) = pair(&was, "x", "y").unwrap_or_default();
                let by = if far { step * 10. } else { step };
                let to = fits(ui, x + dx * by, y + dy * by);
                if pair(&to, "x", "y") != Some((x, y)) {
                    ui.hold(&rest).n = ui.now;
                    settle(ui, &n, &at, was, to.clone());
                    say(ui, &to);
                }
            }
            _ => {}
        });
    }

    /// Made larger by its right edge, its foot or the corner they meet at; its `#id` is `{width, height}`.
    pub(super) fn resizes(&mut self, n: &Rc<Node>, i: &In, v: &mut View) {
        let id = self.id(n, i);
        let size = pair(&state(self.ui, n, &i.at), "width", "height");
        if let Some((w, h)) = size {
            (v.style.w, v.style.h, v.style.keep, v.style.grow) = (Some(Len::Pt(w as f32)), Some(Len::Pt(h as f32)), true, 0.);
        }
        self.unpressed(n, i, v);
        if !matches!(v.part, Part::Flow { .. } | Part::Over) {
            // What draws itself has no room for handles in it.
            let mut inner = std::mem::replace(v, View::new(format!("{id}.sized"), Part::Over));
            v.style = Style { w: inner.style.w, h: inner.style.h, keep: inner.style.keep, align: inner.style.align, margin: inner.style.margin, ..Style::default() };
            inner.style.margin = [0.; 4];
            if size.is_some() {
                (inner.style.w, inner.style.h) = (Some(Len::Of { of: 1. }), Some(Len::Of { of: 1. }));
            }
            v.kids = vec![inner];
        }
        v.on.size = true;
        let name = self.name(n, i);
        let step = self.num(n, "step", i).filter(|s| *s > 0.).unwrap_or(8.);
        let least = (self.sized_by(n, i, ["minWidth", "minwidth"]).unwrap_or(96.), self.sized_by(n, i, ["minHeight", "minheight"]).unwrap_or(56.));
        let most = (self.sized_by(n, i, ["maxWidth", "maxwidth"]).unwrap_or(f64::INFINITY), self.sized_by(n, i, ["maxHeight", "maxheight"]).unwrap_or(2000.));
        let (whole, room) = (format!("{id}.box"), format!("{id}.room"));
        let told = whole.clone();
        self.hand(&v.id, move |ui, e| {
            if let Event::Size { x, y, w, h } = e {
                ui.boxed(&told, [*x, *y, *w, *h]);
            }
        });
        let wide = if self.phone() { 20. } else { 8. };
        let zero = Some(Len::Pt(0.));
        let handles = [
            ("e", "Resize width", Axis::Across, Place { top: zero, right: zero, bottom: zero, left: None }),
            ("s", "Resize height", Axis::Down, Place { top: None, right: zero, bottom: zero, left: zero }),
            ("se", "Resize width and height", Axis::Both, Place { top: None, right: zero, bottom: zero, left: None }),
        ];
        for (edge, words, axis, place) in handles {
            let mut h = View::new(format!("{id}.{edge}"), Part::Flow { dir: Dir::Down, gap: 0., line_gap: 0., align: Align::End, justify: Justify::End, wrap: false });
            h.style.place = Some(place);
            (h.style.w, h.style.h) = match axis {
                Axis::Across => (Some(Len::Pt(wide)), None),
                Axis::Down => (None, Some(Len::Pt(wide))),
                Axis::Both => (Some(Len::Pt(wide * 1.5)), Some(Len::Pt(wide * 1.5))),
            };
            if axis == Axis::Both {
                h.kids = vec![View::down(format!("{id}.{edge}.mark"), 0., vec![]).style(|s| (s.w, s.h, s.margin) = (Some(Len::Pt(7.)), Some(Len::Pt(7.)), [0., 2., 2., 0.])).edge(1, Weight::Strong).edge(2, Weight::Strong)];
            } else {
                h.style.hover = Some(Paint { bg: Some(self.look.hover.clone()), ..Paint::default() });
            }
            h.on.drag = Some(axis);
            h.on.focus = Some(Focus::Tab);
            let along: &[&str] = match axis {
                Axis::Across => &["ArrowLeft", "ArrowRight", "shift+ArrowLeft", "shift+ArrowRight", "Home", "End", "PageUp", "PageDown"],
                Axis::Down => &["ArrowUp", "ArrowDown", "shift+ArrowUp", "shift+ArrowDown", "Home", "End", "PageUp", "PageDown"],
                Axis::Both => &["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "shift+ArrowLeft", "shift+ArrowRight", "shift+ArrowUp", "shift+ArrowDown"],
            };
            h.on.keys = along.iter().map(|k| k.to_string()).collect();
            let reads = |(w, h): (f64, f64)| match axis {
                Axis::Across => w.to_string(),
                Axis::Down => h.to_string(),
                Axis::Both => format!("{w} by {h}"),
            };
            h.said = Said { role: Some(Role::Slider), label: format!("{words}: {name}"), value: size.map(reads).unwrap_or_default(), ..Said::default() };
            let (n, at, whole, room) = (n.clone(), i.at.clone(), whole.clone(), room.clone());
            // Its size now: its own, else as it's laid.
            let now = {
                let (n, at, whole) = (n.clone(), at.clone(), whole.clone());
                move |ui: &Ui| {
                    let v = state(ui, &n, &at);
                    let laid = ui.held(&whole).size.map_or(least, |[.., w, h]| (f64::from(w), f64::from(h)));
                    let (w, h) = pair(&v, "width", "height").unwrap_or(laid);
                    json!({ "width": num(w.round()), "height": num(h.round()) })
                }
            };
            let fits = move |ui: &Ui, w: f64, h: f64| {
                let wide = match (ui.held(&room).size, ui.held(&whole).size) {
                    (Some(all), Some(own)) => most.0.min(f64::from(all[0] + all[2] - own[0]).floor()),
                    _ => most.0,
                };
                json!({ "width": num(w.min(wide).max(least.0).round()), "height": num(h.min(most.1).max(least.1).round()) })
            };
            self.hand(&h.id, move |ui, e| match e {
                Event::Drag { phase, dx, dy, .. } => {
                    let (dx, dy) = (if axis == Axis::Down { 0. } else { *dx }, if axis == Axis::Across { 0. } else { *dy });
                    dragged(ui, &n, &at, *phase, &now, |ui, from| {
                        let (w, h) = pair(from, "width", "height").unwrap_or(least);
                        fits(ui, w + f64::from(dx), h + f64::from(dy))
                    });
                }
                Event::Key { key } => {
                    let from = now(ui);
                    let (w, h) = pair(&from, "width", "height").unwrap_or(least);
                    let (dx, dy) = match (arrow(key), key.as_str()) {
                        (Some((x, y, far)), _) => (x * step * if far { 8. } else { 1. }, y * step * if far { 8. } else { 1. }),
                        (_, "Home") => (-w, -h),
                        (_, "End") => (FAR, FAR),
                        (_, "PageUp") => (step * 8., step * 8.),
                        _ => (-step * 8., -step * 8.),
                    };
                    let to = fits(ui, if axis == Axis::Down { w } else { w + dx }, if axis == Axis::Across { h } else { h + dy });
                    // With nothing to stop it, its far end is nowhere.
                    if to != from && number(&to["width"]).is_some_and(|w| w < FAR) {
                        let was = state(ui, &n, &at);
                        settle(ui, &n, &at, was, to);
                    }
                }
                _ => {}
            });
            v.kids.push(h);
        }
    }

    /// Follows the hand and goes back once it's let go of; how far it went is what's kept and told.
    pub(super) fn drags(&mut self, n: &Rc<Node>, i: &In, v: &mut View) {
        self.unpressed(n, i, v);
        self.stops(n, i, v);
        let held = format!("{}.drag", self.id(n, i));
        let (x, y) = pair(&self.ui.held(&held).value, "x", "y").unwrap_or_default();
        shift(v, x, y);
        v.on.drag = Some(Axis::Both);
        if !typed_in(v) {
            v.on.keys.extend(arrows(&["", "shift+"]));
        }
        let (n, at) = (n.clone(), i.at.clone());
        let went = move |ui: &mut Ui, x: f64, y: f64| {
            let was = state(ui, &n, &at);
            settle(ui, &n, &at, was, json!({ "dx": num(x.round()), "dy": num(y.round()) }));
        };
        self.hand(&v.id, move |ui, e| match e {
            Event::Drag { phase, dx, dy, .. } => {
                let on = matches!(phase, Phase::Start | Phase::Move);
                ui.hold(&held).value = if on { json!({ "x": dx, "y": dy }) } else { Value::Null };
                if *phase == Phase::End {
                    went(ui, f64::from(*dx), f64::from(*dy));
                }
            }
            Event::Key { key } => {
                if let Some((x, y, far)) = arrow(key) {
                    let by = if far { 50. } else { 10. };
                    went(ui, x * by, y * by);
                }
            }
            _ => {}
        });
    }

    /// Thrown to a side: once it's going far enough it's gone there (`shut`), else it comes back. Its `#id` is
    /// the side; cleared, it's here again.
    pub(super) fn flings(&mut self, n: &Rc<Node>, i: &In, v: &mut View) {
        self.unpressed(n, i, v);
        self.stops(n, i, v);
        let held = format!("{}.drag", self.id(n, i));
        let limit = self.num(n, "limit", i).filter(|l| *l > 0.);
        if let Some((x, w)) = pair(&self.ui.held(&held).value, "x", "w") {
            shift(v, x, 0.);
            v.style.paint.opacity = Some((1. - (x.abs() / w - 0.6).max(0.) / 0.6).clamp(0., 1.) as f32);
        }
        v.on.drag = Some(Axis::Across);
        if !typed_in(v) {
            v.on.keys.extend(["ArrowLeft".to_string(), "ArrowRight".to_string()]);
        }
        v.said.hint = "Left or right throws it aside".into();
        let (n, at) = (n.clone(), i.at.clone());
        let flung = move |ui: &mut Ui, side: &str| {
            let was = state(ui, &n, &at);
            settle(ui, &n, &at, was, json!(side));
            ui.say(&format!("Flung {side}."), false);
        };
        self.hand(&v.id, move |ui, e| match e {
            Event::Drag { phase, dx, vx, w, .. } => {
                let (x, w) = (f64::from(*dx), f64::from(*w).max(120.));
                let limit = limit.unwrap_or(w / 2.);
                // Past where it would go by itself it gives less and less.
                let free = limit * 1.6;
                let over = (x.abs() - free).max(0.);
                let shown = (x.abs().min(free) + (1. - 1. / (over * 0.55 / w + 1.)) * w).copysign(x);
                let on = matches!(phase, Phase::Start | Phase::Move);
                ui.hold(&held).value = if on { json!({ "x": shown, "w": w }) } else { Value::Null };
                let lands = shown + f64::from(*vx) / 1000. * GLIDE / (1. - GLIDE);
                if *phase == Phase::End && lands.abs() > limit {
                    flung(ui, if lands < 0. { "left" } else { "right" });
                }
            }
            Event::Key { key } => flung(ui, if key == "ArrowLeft" { "left" } else { "right" }),
            _ => {}
        });
    }

    // ---------------------------------------------------------------- a view onto something larger

    /// A window onto what's in it: dragged about, and zoomed by a pinch, ⌘ and the wheel, or its keys. Its words,
    /// glyphs and room grow with it; a control keeps the size its app gives it.
    pub(super) fn pans(&mut self, n: &Rc<Node>, i: &In, v: &mut View) {
        self.unpressed(n, i, v);
        let id = self.id(n, i);
        let (x, y, zoom) = view_of(&state(self.ui, n, &i.at));
        let gap = if let Part::Flow { gap, .. } = &v.part { *gap } else { 0. };
        let heads = v.kids.iter().take_while(|k| k.id == format!("{id}.head") || k.id == format!("{id}.label")).count();
        let mut world = View::down(format!("{id}.world"), gap, v.kids.split_off(heads)).style(|s| (s.align, s.keep) = (Some(Align::Start), true));
        if let Part::Flow { dir, align, .. } = &v.part
            && let Part::Flow { dir: d, align: a, .. } = &mut world.part
        {
            (*d, *a) = (*dir, *align);
        }
        scaled(&mut world, zoom as f32);
        shift(&mut world, x, y);
        let name = format!("{id}.view");
        let mut window = View::down(&name, 0., vec![world]).style(|s| (s.grow, s.clip, s.min_h) = (1., true, Some(Len::Pt(120.))));
        self.stops(n, i, &mut window);
        window.said.value = format!("{}%", (zoom * 100.).round());
        (window.on.drag, window.on.zoom, window.on.wheel, window.on.size) = (Some(Axis::Both), true, true, true);
        if !typed_in(&window) {
            window.on.keys = arrows(&["", "shift+"]);
            window.on.keys.extend(["+", "=", "-", "0"].map(str::to_string));
        }
        let least = (self.sized_by(n, i, ["minZoom", "minzoom"]).unwrap_or(ZOOM.0), self.sized_by(n, i, ["maxZoom", "maxzoom"]).unwrap_or(ZOOM.1));
        let (k, at, rests) = (n.clone(), i.at.clone(), format!("{id}.rests"));
        let go = move |ui: &mut Ui, x: f64, y: f64, zoom: f64| {
            put_state(ui, &k, &at, json!({ "x": num(x.round()), "y": num(y.round()), "zoom": num((zoom * 1000.).round() / 1000.) }));
            let (n, at) = (k.clone(), at.clone());
            ui.later(&rests, RESTS, move |ui| {
                let value = state(ui, &n, &at);
                ui.fire(&n, &at, Press { value, ..Press::default() });
            });
        };
        // What's at a point stays there.
        let zooms = {
            let (n, at, go) = (n.clone(), i.at.clone(), go.clone());
            move |ui: &mut Ui, to: f64, px: f64, py: f64| {
                let (x, y, was) = view_of(&state(ui, &n, &at));
                let to = to.clamp(least.0, least.1.max(least.0));
                let k = to / was;
                go(ui, px - (px - x) * k, py - (py - y) * k, to);
            }
        };
        let (right, bottom) = if self.phone() { (12., 8.) } else { (4., 4.) };
        let key = self.barred(self.key(&format!("{id}.zoom"), KeyLook::Flat, &window.said.value, ""));
        let key = key.style(|s| s.place = Some(Place { right: Some(Len::Pt(right)), bottom: Some(Len::Pt(bottom)), ..Place::default() })).said(|s| s.label = "Back to 100%".into());
        let (whole, reset) = (name.clone(), zooms.clone());
        let center = move |ui: &Ui| ui.held(&whole).size.map_or((0., 0.), |[.., w, h]| (f64::from(w) / 2., f64::from(h) / 2.));
        let middle = center.clone();
        self.on_press(&key.id, move |ui| {
            let (x, y) = middle(ui);
            reset(ui, 1., x, y);
        });
        window.kids.push(key);
        let (n, at, from) = (n.clone(), i.at.clone(), format!("{id}.from"));
        self.hand(&name.clone(), move |ui, e| match e {
            Event::Size { x, y, w, h } => ui.boxed(&name, [*x, *y, *w, *h]),
            Event::Drag { phase, dx, dy, .. } => {
                if *phase == Phase::Start {
                    ui.hold(&from).value = state(ui, &n, &at);
                }
                let (x, y, zoom) = view_of(&ui.held(&from).value);
                let (dx, dy) = if *phase == Phase::Cancel { (0., 0.) } else { (f64::from(*dx), f64::from(*dy)) };
                go(ui, x + dx, y + dy, zoom);
            }
            Event::Wheel { dx, dy } => {
                let (x, y, zoom) = view_of(&state(ui, &n, &at));
                go(ui, x + f64::from(*dx), y + f64::from(*dy), zoom);
            }
            Event::Zoom { by, x, y } => {
                let (.., zoom) = view_of(&state(ui, &n, &at));
                zooms(ui, zoom * f64::from(*by), f64::from(*x), f64::from(*y));
            }
            Event::Key { key } => {
                let (x, y, zoom) = view_of(&state(ui, &n, &at));
                if let Some((dx, dy, far)) = arrow(key) {
                    let by = if far { 160. } else { 40. };
                    return go(ui, x - dx * by, y - dy * by, zoom);
                }
                let (cx, cy) = center(ui);
                zooms(ui, match key.as_str() { "-" => zoom * 0.8, "0" => 1., _ => zoom * 1.25 }, cx, cy);
                let (.., zoom) = view_of(&state(ui, &n, &at));
                ui.say(&format!("Zoom {}%.", (zoom * 100.).round()), false);
            }
            _ => {}
        });
        v.kids.push(window);
    }
}

fn view_of(v: &Value) -> (f64, f64, f64) {
    let of = |k: &str| number(&v[k]);
    (of("x").unwrap_or(0.), of("y").unwrap_or(0.), of("zoom").filter(|z| *z > 0.).unwrap_or(1.))
}

/// A tree drawn larger or smaller: its words, its glyphs, and every length written in points.
fn scaled(v: &mut View, k: f32) {
    if k == 1. {
        return;
    }
    let s = &mut v.style;
    for l in [&mut s.w, &mut s.h, &mut s.min_w, &mut s.max_w, &mut s.min_h, &mut s.max_h].into_iter().flatten() {
        if let Len::Pt(p) = l {
            *p *= k;
        }
    }
    if let Some(at) = &mut s.place {
        for l in [&mut at.top, &mut at.right, &mut at.bottom, &mut at.left].into_iter().flatten() {
            if let Len::Pt(p) = l {
                *p *= k;
            }
        }
    }
    s.pad.iter_mut().chain(&mut s.margin).for_each(|p| *p *= k);
    s.radius *= k;
    match &mut v.part {
        Part::Text(t) => {
            (t.size, t.line) = (t.size * k, t.line * k);
            t.runs.iter_mut().filter_map(|r| r.size.as_mut()).for_each(|s| *s *= k);
        }
        Part::Flow { gap, line_gap, .. } => (*gap, *line_gap) = (*gap * k, *line_gap * k),
        Part::Grid { least, gap, .. } => (*least, *gap) = (*least * k, *gap * k),
        Part::Icon { size, .. } | Part::Mark { size, .. } | Part::Swatch { size, .. } => *size *= k,
        _ => {}
    }
    v.kids.iter_mut().for_each(|kid| scaled(kid, k));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::event::Effect;
    use crate::made::{Made, says};

    fn value(m: &Made) -> Value {
        m.asked.iter().rev().find_map(|e| match e { Effect::Act { value, .. } | Effect::Ask { value, .. } => Some(value.clone()), _ => None }).unwrap_or_default()
    }

    fn drag(m: &mut Made, id: &str, phase: Phase, dx: f32, dy: f32) {
        m.send(id, Event::Drag { phase, x: 0., y: 0., dx, dy, vx: 0., vy: 0., w: 200., h: 100., mods: vec![] });
    }

    fn size(m: &mut Made, id: &str, x: f32, y: f32, w: f32, h: f32) {
        m.send(id, Event::Size { x, y, w, h });
    }

    #[test]
    fn a_note_is_put_elsewhere() {
        let mut m = Made::of("col h:[200px]\n  col #note +movable step:4 !moved w:[100px] label:Note\n    text \"Milk\"\n");
        size(&mut m, "n1", 0., 0., 300., 200.);
        size(&mut m, "n2", 10., 10., 100., 40.);
        drag(&mut m, "n2", Phase::Start, 5., 0.);
        drag(&mut m, "n2", Phase::Move, 41., 22.);
        assert_eq!((m.get("note"), m.at("n2").style.margin, m.calls().len()), (json!({ "x": 40, "y": 24 }), [24., -40., -24., 40.], 0));
        drag(&mut m, "n2", Phase::Cancel, 41., 22.);
        assert_eq!(m.at("n2").style.margin, [0.; 4], "Escape puts it back");
        drag(&mut m, "n2", Phase::Start, 5., 0.);
        drag(&mut m, "n2", Phase::End, 900., 41.);
        assert_eq!((m.get("note"), value(&m)), (json!({ "x": 190, "y": 40 }), json!({ "x": 190, "y": 40 })), "it stays in what holds it");
        m.answer(Ok(json!({})));
        m.key("n2", "ArrowLeft");
        assert_eq!(m.get("note")["x"], json!(188));
        m.key("n2", "shift+ArrowUp");
        assert_eq!(m.get("note"), json!({ "x": 188, "y": 0 }));
        assert!(m.asked.iter().any(|e| matches!(e, Effect::Say { text, .. } if text == "Note moved to 188, 0.")));
        assert!(!m.at("n2").on.press && m.at("n2").on.focus == Some(Focus::Tab));
    }

    #[test]
    fn the_agents_no_puts_it_back() {
        let mut m = Made::of("col\n  col #note +movable ?moved\n    text \"Milk\"\n");
        m.key("n2", "ArrowRight");
        assert_eq!(m.get("note"), json!({ "x": 4, "y": 0 }));
        let Some(Effect::Ask { call, .. }) = m.asked.iter().rev().find(|e| matches!(e, Effect::Ask { .. })).cloned() else { panic!() };
        m.ui.answered(&call, false, "leave it");
        assert_eq!(m.at("n2").style.margin, [0.; 4]);
    }

    #[test]
    fn a_card_is_pulled_larger() {
        let mut m = Made::of("col\n  card \"Note\" #size +resizable !resized w:[280px]\n    text \"Pull it\"\n");
        size(&mut m, "n1", 0., 0., 400., 300.);
        size(&mut m, "n2", 0., 0., 280., 100.);
        drag(&mut m, "n2.se", Phase::Start, 3., 0.);
        drag(&mut m, "n2.se", Phase::End, 40., 20.);
        assert_eq!((m.get("size"), value(&m)), (json!({ "width": 320, "height": 120 }), json!({ "width": 320, "height": 120 })));
        assert_eq!((m.at("n2").style.w, m.at("n2").style.h), (Some(Len::Pt(320.)), Some(Len::Pt(120.))));
        m.answer(Ok(json!({})));
        m.key("n2.e", "ArrowRight");
        m.key("n2.s", "shift+ArrowDown");
        assert_eq!(m.get("size"), json!({ "width": 328, "height": 184 }));
        m.key("n2.e", "End");
        m.key("n2.s", "Home");
        assert_eq!(m.get("size"), json!({ "width": 400, "height": 56 }), "as wide as there's room");
        drag(&mut m, "n2.e", Phase::Start, -3., 40.);
        drag(&mut m, "n2.e", Phase::End, -900., 40.);
        assert_eq!(m.get("size"), json!({ "width": 96, "height": 56 }), "its edge goes one way");
        assert_eq!(m.at("n2.e").said.label, "Resize width: Note");
        let mut phone = Made::phone("text \"Words\" #size +resizable\n", json!({}));
        assert_eq!((phone.at("n1.sized").kids.len(), phone.at("n1.e").style.w), (4, Some(Len::Pt(20.))));
    }

    #[test]
    fn a_drag_is_told_and_comes_back() {
        let mut m = Made::of("card \"Drag me\" #delta +drag !dragged\n  text \"Go\"\n");
        drag(&mut m, "n1", Phase::Start, 4., 0.);
        drag(&mut m, "n1", Phase::Move, 30.4, 12.);
        assert_eq!(m.at("n1").style.margin[3], 30.4);
        drag(&mut m, "n1", Phase::End, 30.4, 12.);
        assert_eq!((m.at("n1").style.margin, m.get("delta"), value(&m)), ([0.; 4], json!({ "dx": 30, "dy": 12 }), json!({ "dx": 30, "dy": 12 })));
        m.answer(Ok(json!({})));
        drag(&mut m, "n1", Phase::Start, 4., 0.);
        drag(&mut m, "n1", Phase::Cancel, 90., 0.);
        assert_eq!(m.calls().len(), 1);
        m.key("n1", "shift+ArrowLeft");
        assert_eq!(value(&m), json!({ "dx": -50, "dy": 0 }));
    }

    #[test]
    fn a_card_is_thrown() {
        let fling = |m: &mut Made, dx: f32, vx: f32| {
            for phase in [Phase::Start, Phase::End] {
                m.send("n2", Event::Drag { phase, x: 0., y: 0., dx, dy: 0., vx, vy: 0., w: 300., h: 80., mods: vec![] });
            }
        };
        let mut m = Made::of("col\n  card \"Lunch\" #to +fling !swiped\n    text \"Thu\"\n  button \"Back\" set:#to to:\"\"\n");
        fling(&mut m, 60., 100.);
        assert!(m.there("n2") && m.calls().is_empty(), "not far, not fast");
        assert_eq!(m.at("n2").style.margin, [0.; 4]);
        fling(&mut m, -60., -900.);
        assert_eq!((m.there("n2"), m.get("to"), value(&m)), (false, json!("left"), json!("left")));
        m.press("n4");
        assert!(m.there("n2"), "cleared, it's back");
        m.answer(Ok(json!({})));
        m.key("n2", "ArrowRight");
        assert_eq!(value(&m), json!("right"));
    }

    #[test]
    fn a_plan_is_panned_and_zoomed() {
        let mut m = Made::of("card \"Plan\" #view +pan h:[240px] !look\n  text \"Kitchen\" w:[600px]\n");
        size(&mut m, "n1.view", 0., 30., 400., 200.);
        drag(&mut m, "n1.view", Phase::Start, 5., 0.);
        drag(&mut m, "n1.view", Phase::End, -50., 20.);
        assert_eq!(m.at("n1.world").style.margin, [20., 50., -20., -50.]);
        assert!(m.calls().is_empty());
        m.wait(400.);
        assert_eq!(value(&m), json!({ "x": -50, "y": 20, "zoom": 1 }), "told once it rests");
        m.answer(Ok(json!({})));
        m.send("n1.view", Event::Zoom { by: 2., x: 100., y: 100. });
        assert_eq!(m.get("view"), json!({ "x": -200, "y": -60, "zoom": 2 }), "what's under the fingers stays there");
        let Part::Text(t) = m.at("n2").part else { panic!() };
        assert_eq!((t.size, m.at("n2").style.w), (26., Some(Len::Pt(1200.))));
        assert_eq!(says(&m.at("n1.title")), "Plan", "its name stays put");
        m.key("n1.view", "-");
        assert_eq!(m.get("view")["zoom"], json!(1.6));
        m.key("n1.view", "ArrowLeft");
        m.press("n1.zoom");
        assert_eq!((m.get("view")["zoom"].clone(), m.at("n1.view").said.value.as_str()), (json!(1), "100%"));
        for _ in 0..12 {
            m.key("n1.view", "+");
        }
        assert_eq!(m.get("view")["zoom"], json!(4));
    }
}
