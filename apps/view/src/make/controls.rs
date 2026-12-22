//! Keys, switches, sliders, choices, fields, meters and tabs.

use jot_runtime::store::Opt as Choice;
use jot_runtime::value::{num, text};

use super::words::spaced;
use super::*;

/// How many options a list takes before it's searched.
const MANY: usize = 12;

/// A control whose change is a call: it has a body (`args:`) and an action to send it to. What it shows is only
/// ever what the data says.
fn calls(n: &Node) -> bool {
    n.prop("args").is_some() && (n.events.iter().any(|e| !e.before) || n.prop("action").is_some())
}

/// The value a choice's name stands for, as its data wrote it (a figure stays one).
pub(crate) fn typed(choices: &[Choice], name: &str) -> Value {
    choices.iter().find(|c| c.name() == name).map_or_else(|| Value::String(name.into()), |c| c.value.clone())
}

/// The glyph an option's word names: one of the set's, or a side words sit at.
fn glyph_said(word: &str) -> Option<&str> {
    let name = match word {
        "left" => "align-left",
        "center" => "align-center",
        "right" => "align-right",
        "justify" => "align-justify",
        "strike" => "strikethrough",
        word => word,
    };
    jot_runtime::icons::icon(name).map(|_| name)
}

/// Whether its label already says its value ("Nights: {#n}").
fn says_itself(n: &Node) -> bool {
    fn own(e: &Expr, n: &Node) -> bool {
        match e {
            Expr::Data(id) => n.id.as_ref() == Some(id) || matches!(&n.value, Some(Expr::Data(v)) if v == id),
            Expr::Field(f) => matches!(&n.value, Some(Expr::Field(v)) if v == f),
            Expr::Math(_, a, b) => own(a, n) || own(b, n),
            Expr::Words(parts) => parts.iter().any(|p| own(p, n)),
            Expr::Lit(_) => false,
        }
    }
    matches!(&n.text, Some(e @ Expr::Words(_)) if own(e, n))
}

/// What a meter reads now.
struct Reading {
    /// 0 to 1.
    fill: f32,
    figure: String,
    unit: String,
    /// It's still running, and moves by itself.
    runs: bool,
}

impl Cx<'_> {
    // ---------------------------------------------------------------- keys

    /// A key: its words and glyph, or whatever it holds. With `confirm:` a first press only asks again; with
    /// `copy:` it says it has copied.
    pub fn button(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let held = self.ui.held(&id);
        let (armed, copied) = (held.open, held.at.is_some());
        let label = self.label(n, i);
        let words = if armed { Some(self.said(n, "confirm", i)).filter(|w| !w.is_empty() && w != "true").unwrap_or_else(|| "Confirm".into()) } else { label.clone() };
        let glyph = if copied { "check".into() } else { self.said(n, "icon", i) };
        let look = if armed { KeyLook::Danger } else { key_look(t, words.is_empty() && !glyph.is_empty()) };
        let faced = n.kids.iter().any(|k| self.drawn(k));
        let mut v = if faced && !armed {
            let kids = self.kids(n, &In { held: true, ..i.boxed() });
            let mut v = View::new(&id, Part::Key { look: KeyLook::Bare, size: KeySize::Regular, latched: false, busy: false });
            v.kids = if kids.len() == 1 { kids } else { vec![View::down(format!("{id}.face"), 2., kids)] };
            v.said(|s| s.label = label)
        } else if words.is_empty() {
            let name = Some(self.said(n, "label", i)).filter(|l| !l.is_empty()).unwrap_or_else(|| glyph.replace('-', " "));
            self.only(&id, &glyph, &name)
        } else {
            self.key(&id, look, &words, &glyph)
        };
        let trailing = self.said(n, "trailing", i);
        if !trailing.is_empty() {
            v.kids.push(self.glyph(format!("{id}.e"), &trailing, None));
        }
        if let Part::Key { look: l, size, busy, .. } = &mut v.part {
            if !faced || armed {
                *l = look;
            }
            *size = key_size(t);
            *busy = self.ui.pending(&id);
        }
        if let Some(opens) = n.prop("toggles").or(n.prop("opens")).and_then(Expr::data) {
            v.said.open = Some(truthy(&self.ui.store.read(opens)));
        }
        if n.prop("disabled").is_none() && stuck(self.ui, n, &i.at) {
            v.said.off = true;
        }
        if !self.off(n, i) {
            let (n, at) = (n.clone(), i.at.clone());
            self.on_press(&id, move |ui| {
                if !super::forms::held_back(ui, &n, &at) {
                    press(ui, &n, &at);
                }
            });
        }
        let v = self.placed(i, v);
        Some(self.anchored(n, i, v))
    }

    /// A key that stays down.
    pub fn toggle(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let on = truthy(&self.value(n, i));
        let (label, glyph) = (self.label(n, i), self.said(n, "icon", i));
        let mut v = if label.is_empty() {
            let name = self.name(n, i);
            if glyph.is_empty() { self.key(&id, KeyLook::Key, &name, "") } else { self.only(&id, &glyph, &name) }
        } else {
            self.key(&id, KeyLook::Key, &label, &glyph)
        };
        if let Part::Key { size, latched, busy, .. } = &mut v.part {
            (*size, *latched, *busy) = (key_size(t), on, self.ui.pending(&id));
        }
        v.said.checked = Some(on);
        self.flips(n, i, &[&id]);
        let v = self.placed(i, v);
        Some(self.anchored(n, i, v))
    }

    /// Keys side by side that stay down: one of them, or any with `multiple`.
    pub fn toggles(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let choices = self.ui.store.options(n, &i.at);
        if choices.is_empty() {
            return None;
        }
        let many = self.on(n, "multiple", i);
        let off = self.off(n, i);
        let kids = choices
            .iter()
            .map(|c| {
                let name = c.name();
                let kid = format!("{id}.{name}");
                // An option that names a glyph is drawn as it, its name its tip.
                let glyph = if c.icon.is_empty() { glyph_said(&name).unwrap_or_default() } else { &c.icon };
                let mut v = if !glyph.is_empty() && (c.icon.is_empty() || c.label == name) { self.only(&kid, glyph, &capital(&c.label)) } else { self.key(&kid, KeyLook::Key, &c.label, glyph) };
                let on = self.ui.store.holds(n, &i.at, &c.value);
                if let Part::Key { size, latched, .. } = &mut v.part {
                    (*size, *latched) = (key_size(t), on);
                }
                v.said.checked = Some(on);
                v.said.off = off || c.off;
                if !v.said.off {
                    let (n, at, choices, value) = (n.clone(), i.at.clone(), choices.clone(), c.value.clone());
                    self.on_press(&kid, move |ui| {
                        let next = if many { flipped(ui, &n, &at, &choices, &value) } else if ui.store.holds(&n, &at, &value) { Value::String(String::new()) } else { value.clone() };
                        elect(ui, &n, &at, next);
                    });
                }
                v
            })
            .collect();
        let keys = View::across(&id, 4., kids).said(|s| s.role = Some(Role::Group));
        let label = self.label(n, i);
        Some(if label.is_empty() { self.placed(i, keys) } else { self.labelled(i, &label, keys, false) })
    }

    /// Flips what a control holds, on a press of any of these views or its own change.
    pub(super) fn flips(&mut self, n: &Rc<Node>, i: &In, views: &[&str]) {
        if self.off(n, i) {
            return;
        }
        for id in views {
            let (n, at) = (n.clone(), i.at.clone());
            self.hand(id, move |ui, e| {
                if matches!(e, Event::Press { .. } | Event::Change { .. }) {
                    flip(ui, &n, &at);
                }
            });
        }
    }

    /// A switch or a box to tick, its words beside it, the whole line pressed. One that calls a tool never flips by
    /// itself: only what comes back does.
    pub fn check(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let value = truthy(&self.value(n, i));
        let (label, sub) = (self.label(n, i), self.second(n, i));
        let slide = n.kind == "switch";
        if calls(n) && !slide {
            self.flips(n, i, &[&id]);
            let v = View::new(&id, Part::Tick { label, detail: sub, done: value, busy: self.ui.pending(&id), error: self.ui.error(&id).into() });
            return Some(self.housed(i, v));
        }
        let part = if slide { Part::Switch { value } } else { Part::Check { value, mixed: false, round: false } };
        let busy = self.ui.pending(&id);
        let control = View::new(&id, part).style(|s| s.keep = true).said(|s| (s.label, s.busy) = (self.name(n, i), busy));
        if label.is_empty() {
            self.flips(n, i, &[&id]);
            return Some(self.placed(i, control));
        }
        let s = self.sizes();
        let mut words = vec![self.lettered(format!("{id}.t"), vec![Run { t: label, ..Run::default() }], t, s.body, None)];
        if !sub.is_empty() {
            words.push(self.words(format!("{id}.s"), sub, s.small, Some(&self.look.ink2)));
        }
        let words = View::down(format!("{id}.w"), 1., words).style(|s| s.grow = 1.).said(|s| s.hidden = true);
        let line = format!("{id}.line");
        self.flips(n, i, &[&id, &line]);
        let kids = if slide { vec![words, control] } else { vec![control, words] };
        let off = self.off(n, i);
        let v = View::across(line, s.gap, kids).style(|st| st.min_h = Some(Len::Pt(s.row))).on(|o| o.press = !off);
        let v = self.lined_off(i, v);
        Some(self.told(n, i, v))
    }

    /// The control, and under it what its last call said went wrong.
    pub(super) fn told(&self, n: &Node, i: &In, mut v: View) -> View {
        let id = self.id(n, i);
        match self.ui.error(&id) {
            "" => v,
            wrong => {
                // Its line goes under both.
                let line = v.style.paint.lines[2].take();
                View::down(format!("{id}.told"), 0., vec![v, self.wrong(&id, wrong, i)]).style(|s| s.paint.lines[2] = line)
            }
        }
    }

    // ---------------------------------------------------------------- a value on a track

    /// A value on a track, its label before it and its figure after; `ticks:` said under it.
    pub fn slider(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let least = n.range.map(|r| r.0).or_else(|| self.num(n, "min", i)).unwrap_or(0.);
        let most = n.range.map(|r| r.1).or_else(|| self.num(n, "max", i)).filter(|m| *m > least).unwrap_or(if least < 100. { 100. } else { least + 1. });
        let step = self.num(n, "step", i).filter(|s| *s > 0.).or_else(|| self.num(n, "steps", i).filter(|s| *s > 0.).map(|s| (most - least) / s)).unwrap_or_else(|| stepped(least, most));
        let value = number(&self.first(n, i)).unwrap_or(least).clamp(least, most);
        let mut v = View::new(&id, Part::Slider {
            label: self.label(n, i),
            figure: if says_itself(n) { String::new() } else { self.at_step(n, i, value, step) },
            min: least,
            max: most,
            step: Some(step),
            value,
            ticks: self.ticks(n, i, least, most),
        });
        v.said.label = self.name(n, i);
        if i.lay == Lay::Line {
            v.style.grow = 1.;
        }
        if !self.off(n, i) {
            let (n, at) = (n.clone(), i.at.clone());
            self.hand(&id.clone(), move |ui, e| match e {
                Event::Change { value } => {
                    if ui.held(&id).value.is_null() {
                        ui.hold(&id).value = ui.value(&n, &at).into_owned();
                    }
                    ui.put(&n, &at, value.clone());
                }
                Event::Commit { value } => {
                    let was = std::mem::take(&mut ui.hold(&id).value);
                    ui.put(&n, &at, value.clone());
                    // Refused, it goes back to where it was.
                    let (k, a) = (n.clone(), at.clone());
                    let then: Then = Rc::new(move |ui, got| {
                        if got.is_err() && k.before() && !was.is_null() {
                            ui.put(&k, &a, was.clone());
                        }
                    });
                    ui.fire(&n, &at, Press { value: value.clone(), then: Some(then), ..Press::default() });
                }
                _ => {}
            });
        }
        let v = self.housed(i, v);
        Some(self.told(n, i, self.line_under(i, v)))
    }

    /// A slider's figure: in its `fmt:`, else to its step's places so it holds still as it moves.
    fn at_step(&self, n: &Node, i: &In, value: f64, step: f64) -> String {
        let places = decimals(step) as usize;
        let words = if n.prop("fmt").is_none() { jot_runtime::format::grouped(value, places, places) } else { self.ui.store.shown(&num(value), &self.said(n, "fmt", i)) };
        let (before, after) = self.affixes(n, i);
        format!("{before}{words}{after}")
    }

    /// What goes before and after a figure: `prefix:`, and `suffix:` or a `unit:`.
    fn affixes(&self, n: &Node, i: &In) -> (String, String) {
        (self.said(n, "prefix", i), Some(self.said(n, "suffix", i)).filter(|s| !s.is_empty()).unwrap_or_else(|| spaced(&self.said(n, "unit", i))))
    }

    /// `ticks:1,30,60` at those values, `ticks:5` five evenly from end to end. A unit that's a sign is said at each,
    /// a word only with the figure.
    fn ticks(&self, n: &Node, i: &In, least: f64, most: f64) -> Vec<(f64, String)> {
        if n.prop("ticks").is_none() {
            return vec![];
        }
        let said = self.said(n, "ticks", i);
        let list: Vec<f64> = said.split([',', '|', ' ']).filter_map(|w| w.trim().parse().ok()).collect();
        let at = match list.as_slice() {
            [count] => {
                let count = (*count as usize).clamp(2, 21);
                (0..count).map(|k| least + (most - least) * k as f64 / (count - 1) as f64).collect()
            }
            _ => list,
        };
        let (before, after) = self.affixes(n, i);
        let after = if after.starts_with(' ') { String::new() } else { after };
        let fmt = self.said(n, "fmt", i);
        at.into_iter().map(|v| (v, format!("{before}{}{after}", self.ui.store.shown(&num((v * 1000.).round() / 1000.), &fmt)))).collect()
    }

    // ---------------------------------------------------------------- choices

    /// A choice as it's drawn: its words, its glyph, or the color it names.
    pub fn choice(&self, c: &Choice) -> Opt {
        let name = c.name();
        Opt {
            swatch: Tone::of(&name).map(|t| t.lamp(&self.look)),
            label: c.label.clone(),
            sub: c.sub.clone(),
            group: c.group.clone(),
            icon: (!c.icon.is_empty()).then(|| icon(&c.icon)),
            off: c.off,
            value: name,
        }
    }

    /// Its choices. One over rows starts on the first of them, as one over written options does: its `#id` says so.
    pub(super) fn choices(&mut self, n: &Node, i: &In) -> Vec<Choice> {
        let choices = self.ui.store.options(n, &i.at);
        if let (Some(id), Some(first), true) = (&n.id, choices.first(), n.bind.is_some() && n.prop("placeholder").is_none() && !self.on(n, "multiple", i))
            && blank(self.ui.store.get(id))
        {
            self.out.seeds.push((id.clone(), first.value.clone()));
        }
        choices
    }

    /// One of a few, side by side.
    pub fn segmented(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let choices = self.choices(n, i);
        if choices.is_empty() {
            return None;
        }
        let now = text(&self.first(n, i)).into_owned();
        let options: Vec<Opt> = choices.iter().map(|c| self.choice(c)).collect();
        let v = View::new(&id, Part::Segmented { options, value: now, strip: false }).said(|s| s.label = self.name(n, i));
        self.picks(n, i, choices);
        let label = self.label(n, i);
        Some(self.told(n, i, self.labelled(i, &label, v, false)))
    }

    /// One of a list, or several.
    pub fn select(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let choices = self.choices(n, i);
        let many = self.on(n, "multiple", i);
        let value = self.value(n, i);
        let options: Vec<Opt> = choices.iter().map(|c| self.choice(c)).collect();
        let label = self.label(n, i);
        let v = View::new(&id, Part::Select {
            find: options.len() > MANY,
            options,
            value: match &value {
                Value::Array(a) => a.iter().map(|v| text(v).into_owned()).collect(),
                v if blank(v) => vec![],
                v => vec![text(v).into_owned()],
            },
            placeholder: self.said(n, "placeholder", i),
            many,
        })
        .said(|s| s.label = self.name(n, i));
        self.picks(n, i, choices);
        let wide = t.has("grow") || t.has("w");
        let v = if label.is_empty() && i.alone() && !wide { self.placed(i, v) } else { self.labelled(i, &label, v, wide) };
        Some(self.told(n, i, v))
    }

    /// What's chosen, as its option's data wrote it.
    pub(super) fn picks(&mut self, n: &Rc<Node>, i: &In, choices: Vec<Choice>) {
        if self.off(n, i) {
            return;
        }
        let (id, n, at) = (self.id(n, i), n.clone(), i.at.clone());
        self.hand(&id, move |ui, e| {
            let Event::Change { value } = e else { return };
            let v = match value {
                Value::Array(a) => Value::Array(a.iter().map(|v| typed(&choices, &text(v))).collect()),
                v => typed(&choices, &text(v)),
            };
            elect(ui, &n, &at, v);
        });
    }

    // ---------------------------------------------------------------- a line to write in

    /// A line to write in. One that calls a tool sends its words on Enter, holds them until they're taken, then
    /// clears; any other keeps what's typed as it's typed, and Enter is its action.
    pub fn input(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let label = self.label(n, i);
        if calls(n) {
            return Some(self.entry(n, i, &label));
        }
        let words = text(&self.first(n, i)).into_owned();
        let asks = self.said(n, "placeholder", i);
        // Along a line its label is what it asks for: beside it there, the two would leave no room to write in.
        let (label, asks) = if asks.is_empty() && !i.alone() { (String::new(), label) } else { (label, asks) };
        let kind = Some(self.said(n, "kind", i)).filter(|k| !k.is_empty()).unwrap_or_else(|| self.said(n, "type", i));
        let (kind, fills) = match kind.as_str() {
            "email" => (FieldKind::Email, "email"),
            "url" => (FieldKind::Url, "url"),
            "tel" => (FieldKind::Tel, "tel"),
            "search" => (FieldKind::Search, ""),
            _ => (FieldKind::Words, ""),
        };
        let v = View::new(&id, Part::Field(Field {
            seq: self.seq(&id, &words),
            value: words,
            placeholder: asks,
            kind,
            lines: (1, 1),
            bare: self.bare(i),
            fills: fills.into(),
            fixed: self.on(n, "readonly", i),
            ..Field::default()
        }))
        .said(|s| s.label = self.name(n, i));
        if !self.off(n, i) && !self.on(n, "readonly", i) {
            let (id, n, at) = (id.clone(), n.clone(), i.at.clone());
            self.hand(&id.clone(), move |ui, e| match e {
                Event::Change { value } => {
                    ui.typed(&id, &text(value));
                    ui.put(&n, &at, value.clone());
                }
                Event::Commit { value } => ui.fire(&n, &at, Press { value: value.clone(), ..Press::default() }),
                _ => {}
            });
        }
        let v = self.glyphed(&id, &self.said(n, "icon", i), v);
        if !i.alone() && label.is_empty() {
            // Along a line it takes the room there is.
            return Some(if t.has("w") { v } else { v.style(|s| s.grow = 1.) });
        }
        let line = self.labelled(i, &label, v, true);
        Some(self.told(n, i, line))
    }

    fn entry(&mut self, n: &Rc<Node>, i: &In, label: &str) -> View {
        let id = self.id(n, i);
        let placeholder = Some(self.said(n, "placeholder", i)).filter(|p| !p.is_empty()).unwrap_or_else(|| label.into());
        let v = View::new(&id, Part::Entry { placeholder, busy: self.ui.pending(&id), error: self.ui.error(&id).into(), seq: self.ui.held(&id).seq }).said(|s| s.label = self.name(n, i));
        if !self.off(n, i) {
            let (id, n, at) = (id.clone(), n.clone(), i.at.clone());
            self.hand(&id.clone(), move |ui, e| {
                let Event::Commit { value } = e else { return };
                let words = text(value).trim().to_string();
                if words.is_empty() {
                    return;
                }
                let field = Some(ui.store.said(&n, "field", &at)).filter(|f| !f.is_empty()).unwrap_or_else(|| "value".into());
                let (id, k, a) = (id.clone(), n.clone(), at.clone());
                let then = when_done(move |ui, _| {
                    ui.hold(&id).seq += 1;
                    ui.put(&k, &a, Value::String(String::new()));
                });
                let words = Value::String(words);
                ui.fire(&n, &at, Press { with: [(field, words.clone())].into_iter().collect(), value: words, then: Some(then) });
            });
        }
        self.housed(i, v)
    }

    // ---------------------------------------------------------------- how good, how full

    /// Stars, pressed to say how many; still ones for a value that's only shown.
    pub fn rating(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let most = self.num(n, "max", i).or(n.range.map(|r| r.1)).unwrap_or(5.).round().clamp(1., 20.) as usize;
        let now = number(&self.first(n, i)).unwrap_or(0.) as f32;
        let shown = self.on(n, "readonly", i) || (n.id.is_none() && matches!(&n.value, Some(e) if !matches!(e, Expr::Field(_))));
        let still = shown || self.off(n, i);
        let ink = self.toned(t).unwrap_or_else(|| self.look.ink.clone());
        let size = t.size(self.sizes()).map_or(self.sizes().glyph + 4., |z| z.size + 4.);
        let kids = (0..most)
            .map(|k| {
                let name = format!("{id}.{}", k + 1);
                let mut star = self.star(&name, now - k as f32, size, &ink);
                if !still {
                    star = star.on(|o| o.press = true).style(|s| s.pad = [4., 2., 4., 2.]).said(|s| s.hidden = true);
                    let (n, at) = (n.clone(), i.at.clone());
                    self.on_press(&name, move |ui| choose(ui, &n, &at, num((k + 1) as f64)));
                }
                star
            })
            .collect();
        let mut v = View::across(&id, if still { 2. } else { 0. }, kids).said(|s| {
            (s.role, s.label) = (Some(if still { Role::Image } else { Role::Slider }), self.name(n, i));
            s.value = format!("{} of {most}", self.ui.store.shown(&num(f64::from(now)), ""));
        });
        if !still {
            v.on.focus = Some(Focus::Tab);
            v.on.keys = ["ArrowLeft", "ArrowDown", "ArrowRight", "ArrowUp"].map(str::to_string).into();
            let (n, at) = (n.clone(), i.at.clone());
            self.hand(&id, move |ui, e| {
                let Event::Key { key } = e else { return };
                let by = if matches!(key.as_str(), "ArrowRight" | "ArrowUp") { 1. } else { -1. };
                let next = (number(&ui.value(&n, &at)).unwrap_or(0.) + by).clamp(0., most as f64);
                choose(ui, &n, &at, num(next));
            });
        }
        let label = self.label(n, i);
        Some(if label.is_empty() { self.placed(i, v) } else { self.labelled(i, &label, v, false) })
    }

    /// One star, `lit` of it (0 to 1) in ink.
    fn star(&self, id: &str, lit: f32, size: f32, ink: &str) -> View {
        let of = |id: String, on: bool| {
            let mut v = self.glyph_at(id, "star", size, Some(if on { ink } else { &self.look.ink3 }));
            if let Part::Icon { solid, .. } = &mut v.part {
                *solid = on;
            }
            v
        };
        if !(0.05..0.95).contains(&lit) {
            return View::down(id, 0., vec![of(format!("{id}.s"), lit >= 0.95)]);
        }
        let part = View::down(format!("{id}.cut"), 0., vec![of(format!("{id}.s"), true)]).style(|s| {
            s.place = Some(Place { top: Some(Len::Pt(0.)), left: Some(Len::Pt(0.)), ..Place::default() });
            (s.w, s.h, s.clip) = (Some(Len::Pt(size * lit)), Some(Len::Pt(size)), true);
        });
        let mut both = View::new(format!("{id}.o"), Part::Over);
        both.kids = vec![of(format!("{id}.e"), false), part];
        View::down(id, 0., vec![both])
    }

    /// How full something is, or how far along: on a line of its own the house's meter; with `segments:` in a
    /// column among others a panel's gauge; a track that runs by itself (`at:` of `of:`) the rule along a foot.
    pub fn meter(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let label = self.label(n, i);
        let alert = self.on(n, "alert", i);
        let live = n.kind == "progress" && (n.prop("at").is_some() || n.prop("of").is_some());
        let waiting = n.kind == "progress" && !live && n.value.is_none() && n.prop("value").is_none() && n.id.is_none();
        let r = if live { self.along(n, i) } else { self.reading(n, i) };
        if r.runs {
            self.again(self.ui.now + 1000.);
        }
        let cells = if n.kind == "meter" { self.num(n, "segments", i).unwrap_or(0.).round().clamp(0., 120.) as u32 } else { 0 };
        let said = if r.figure.is_empty() { format!("{}%", (r.fill * 100.).round()) } else { format!("{}{}", r.figure, r.unit) };
        let mut v = if live && label.is_empty() && r.figure.is_empty() {
            self.foot(&id, r.fill, t)
        } else if cells > 0 && !i.alone() {
            self.gauge(&id, &label, &r, cells, alert)
        } else {
            let ink = t.tone().filter(|t| *t != Tone::Neutral).map(|t| t.lamp(&self.look));
            // "62%" is one figure; "15.1 GB" a figure and its unit.
            let (figure, unit) = if r.unit.starts_with(' ') { (r.figure, r.unit) } else { (r.figure + &r.unit, String::new()) };
            let v = View::new(&id, Part::Meter { label, fill: r.fill, figure, unit, cells, alert, ink, waiting });
            self.housed(i, v)
        };
        v.said = Said { role: Some(Role::Progress), label: self.name(n, i), value: if waiting { String::new() } else { said }, busy: waiting, ..Said::default() };
        Some(v)
    }

    /// Where a value is between its `min:` and `max:`: 0 to 1 when nothing says, and a progress over 1 is in percent.
    fn reading(&self, n: &Node, i: &In) -> Reading {
        let raw = if n.value.is_some() || n.id.is_some() { self.value(n, i) } else { self.prop(n, "value", i) };
        let levels: Vec<&String> = n.options.iter().filter(|o| *o != "value").collect();
        if n.kind == "meter" && levels.len() > 1 {
            let now = text(&raw).trim().to_lowercase();
            let at = levels.iter().position(|l| l.to_lowercase() == now).map_or(0, |k| k + 1);
            return Reading { fill: at as f32 / levels.len() as f32, figure: String::new(), unit: String::new(), runs: false };
        }
        let v = number(&raw);
        let least = n.range.map(|r| r.0).or_else(|| self.num(n, "min", i)).unwrap_or(0.);
        let most = n.range.map(|r| r.1).or_else(|| self.num(n, "max", i)).unwrap_or(if n.kind == "progress" && v.is_some_and(|v| v > 1.) { 100. } else { 1. });
        let fill = v.filter(|_| most > least).map_or(0., |v| ((v - least) / (most - least)).clamp(0., 1.) as f32);
        let share = n.options.iter().any(|o| o == "value") && n.prop("figure").is_none();
        let shown = share || ["figure", "fmt", "prefix", "suffix", "unit"].iter().any(|k| n.prop(k).is_some());
        let of = if share { num(f64::from((fill * 100.).round())) } else if n.prop("figure").is_some() { self.prop(n, "figure", i) } else { raw };
        if !shown || (blank(&of) && n.prop("or").is_none()) {
            return Reading { fill, figure: String::new(), unit: String::new(), runs: false };
        }
        let figure = if blank(&of) { self.said(n, "or", i) } else { format!("{}{}", self.said(n, "prefix", i), self.ui.store.shown(&of, &self.said(n, "fmt", i))) };
        let unit = if share { "%".into() } else { spaced(Some(self.said(n, "suffix", i)).filter(|s| !s.is_empty()).unwrap_or_else(|| self.said(n, "unit", i)).trim()) };
        Reading { fill, figure, unit, runs: false }
    }

    /// `at:` ms of `of:` as of `asof:`, run on to now while it's `running:`.
    fn along(&self, n: &Node, i: &In) -> Reading {
        let running = n.prop("running").is_some() && self.on(n, "running", i);
        let ran = self.num(n, "asof", i).filter(|_| running).map_or(0., |asof| (self.ui.now - asof).max(0.));
        let at = self.num(n, "at", i).unwrap_or(0.) + ran;
        let fill = self.num(n, "of", i).filter(|of| *of > 0.).map_or(0., |of| (at / of).clamp(0., 1.) as f32);
        Reading { fill, figure: String::new(), unit: String::new(), runs: running && fill < 1. }
    }

    /// The rule along a line's foot that says how far along it is.
    fn foot(&self, id: &str, fill: f32, t: &Tokens) -> View {
        let ink = t.tone().map_or_else(|| self.look.ink.clone(), |t| t.lamp(&self.look));
        let done = View::down(format!("{id}.in"), 0., vec![]).style(|s| {
            (s.w, s.h) = (Some(Len::Of { of: fill }), Some(Len::Pt(2.)));
            s.paint.bg = Some(ink);
        });
        View::across(id, 0., vec![done]).style(|s| s.h = Some(Len::Pt(2.)))
    }

    /// One of a panel's gauges: its name in a plate's letters, its figure, and under them cells that light. It grows
    /// with the room the widget has, as a machine's face does.
    fn gauge(&self, id: &str, label: &str, r: &Reading, cells: u32, alert: bool) -> View {
        let l = &self.look;
        let k = self.gauges.unwrap_or(1.);
        let mut name = self.words(format!("{id}.l"), label.to_uppercase(), Type { size: 11.6 * k, line: 14. * k, weight: 700 }, Some(&l.ink2)).style(|s| s.grow = 1.);
        if let Part::Text(t) = &mut name.part {
            (t.face, t.lines) = (Face::Sign, 1);
        }
        let mut head = vec![name];
        if alert {
            let mark = View::new(format!("{id}.a"), Part::Mark { mark: Mark::Warn, size: 10.4 * k });
            head.insert(0, mark.style(|s| (s.align, s.keep) = (Some(Align::Center), true)));
        }
        // One with no figure keeps its room, so a panel's gauges stand in step.
        let size = 14.8 * k;
        let mut runs = vec![Run { t: if r.figure.is_empty() { "\u{a0}".into() } else { r.figure.clone() }, ..Run::default() }];
        if !r.unit.is_empty() {
            runs.push(Run { t: format!("\u{2009}{}", r.unit.trim_start()), size: Some(size * 0.72), weight: Some(500), ink: Some(l.ink2.clone()), ..Run::default() });
        }
        // The mark and the cells are what turn red: the figure stays in ink, to be read.
        head.push(View::new(format!("{id}.f"), Part::Text(Text { runs, size, line: size, weight: 600, ink: Some(l.ink.clone()), lines: 1, ..Text::default() })).style(|s| s.keep = true));
        let mut head = View::across(format!("{id}.head"), 3.2 * k, head).style(|s| s.h = Some(Len::Pt(size)));
        if let Part::Flow { align, .. } = &mut head.part {
            *align = Align::Baseline;
        }
        // Anything at all lights one.
        let lit = if r.fill > 0. { ((r.fill * cells as f32).round() as u32).max(1) } else { 0 };
        let on = if alert { l.danger.clone() } else { l.ink.clone() };
        let bar = (0..cells)
            .map(|c| {
                View::down(format!("{id}.{c}"), 0., vec![]).style(|s| {
                    s.grow = 1.;
                    s.h = Some(Len::Pt(4.8 * k));
                    s.paint.bg = Some(if c < lit { on.clone() } else { l.strong.clone() });
                })
            })
            .collect();
        View::down(id, 4.4 * k, vec![head, View::across(format!("{id}.bar"), 1.4 * k, bar)])
    }

    // ---------------------------------------------------------------- tabs

    /// A strip of names, and what the chosen one holds.
    pub fn tabs(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let repeats = self.repeats(n, i).is_some();
        let tabs = self.listed(n, i, |k| k.kind == "tab" || k.text.is_some());
        let first = tabs.first()?;
        let names: Vec<String> = tabs.iter().map(|(k, i)| self.known(k, i, repeats)).collect();
        // `=telemetry` is "Telemetry".
        let now = text(&self.value(n, i)).to_lowercase();
        let at = names.iter().position(|v| v.to_lowercase() == now);
        if let (None, Some(own)) = (at, &n.id) {
            self.out.seeds.push((own.clone(), Value::String(names[0].clone())));
        }
        let (chosen, place) = at.map_or(first, |k| &tabs[k]).clone();
        let options = tabs
            .iter()
            .zip(&names)
            .map(|((k, i), value)| {
                let glyph = self.said(k, "icon", i);
                Opt { value: value.clone(), label: self.worded(k, i), sub: self.said(k, "badge", i), icon: (!glyph.is_empty()).then(|| icon(&glyph)), off: self.off(k, i), ..Opt::default() }
            })
            .collect();
        let tall = if self.phone() { 44. } else { 36. };
        let strip = View::new(&id, Part::Segmented { options, value: names[at.unwrap_or(0)].clone(), strip: true }).style(|s| s.min_h = Some(Len::Pt(tall))).said(|s| {
            s.role = Some(Role::TabList);
            s.label = self.name(n, i);
        });
        if !self.off(n, i) {
            let (n, at) = (n.clone(), i.at.clone());
            self.hand(&id, move |ui, e| {
                let Event::Change { value } = e else { return };
                let name = text(value);
                let own = names.iter().position(|v| *v == *name).map(|k| &tabs[k]).filter(|(k, i)| does(ui, k, &i.at));
                let Some((k, i)) = own else { return choose(ui, &n, &at, value.clone()) };
                let (n, at, v) = (n.clone(), at.clone(), value.clone());
                own_first(ui, k, &i.at, value.clone(), move |ui| choose(ui, &n, &at, v.clone()));
            });
        }
        let inner = In { lay: Lay::Down, flush: i.alone(), set: false, ..place };
        let mut kids = vec![strip.edge(2, Weight::Hair)];
        kids.extend(self.node(&chosen, &inner));
        Some(View::down(format!("{id}.all"), 0., kids))
    }
}

/// What a slider goes by when nothing says: one at a time between whole numbers, else about a hundredth of the way.
fn stepped(least: f64, most: f64) -> f64 {
    if least.fract() == 0. && most.fract() == 0. && most - least > 1. { 1. } else { 10f64.powf(((most - least) / 100.).log10().floor()).min(0.1) }
}

/// Flips what a control holds. One that calls a tool only asks: what comes back flips it.
pub(super) fn flip(ui: &mut Ui, n: &Rc<Node>, at: &At) {
    if ui.pending(&at.name(&n.key)) {
        return;
    }
    let next = Value::Bool(!truthy(&ui.value(n, at)));
    if calls(n) {
        ui.fire(n, at, Press { value: next, ..Press::default() });
    } else {
        choose(ui, n, at, next);
    }
}

/// A key's face, from its `variant:` and `tone:`: the green one acts, a glyph alone is bare.
pub(super) fn key_look(t: &Tokens, bare: bool) -> KeyLook {
    let variant = t.said("variant");
    match (variant.as_str(), t.tone()) {
        ("ghost" | "link" | "plain", Some(Tone::Danger)) | (_, Some(Tone::Danger)) => KeyLook::Danger,
        ("ghost" | "link" | "plain", _) => KeyLook::Flat,
        ("solid", _) | (_, Some(Tone::Accent | Tone::Positive)) => KeyLook::Go,
        ("outline" | "soft", _) => KeyLook::Key,
        _ if bare => KeyLook::Flat,
        _ => KeyLook::Key,
    }
}

pub(super) fn key_size(t: &Tokens) -> KeySize {
    match t.said("size").as_str() {
        "xs" | "sm" => KeySize::Small,
        "lg" | "xl" | "2xl" => KeySize::Large,
        _ => KeySize::Regular,
    }
}

/// A list with one of its choices put in or taken out, in the choices' own order.
pub(crate) fn flipped(ui: &Ui, n: &Node, at: &At, choices: &[Choice], value: &Value) -> Value {
    let on = |v: &Value| ui.store.holds(n, at, v) != jot_runtime::value::same(v, value);
    Value::Array(choices.iter().map(|c| &c.value).filter(|v| on(v)).cloned().collect())
}

fn capital(s: &str) -> String {
    let mut c = s.chars();
    c.next().map_or_else(String::new, |f| f.to_uppercase().chain(c).collect())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::made::{Made, find, says};

    fn key(v: &View) -> (KeyLook, bool, bool) {
        let Part::Key { look, latched, busy, .. } = v.part else { panic!("{} is no key: {:?}", v.id, v.part) };
        (look, latched, busy)
    }

    fn words(v: &View) -> String {
        let mut out = vec![];
        crate::made::each(v, &mut |v| out.push(says(v)));
        out.retain(|w| !w.is_empty());
        out.join(" ")
    }

    #[test]
    fn a_slider_down_a_widget_has_the_houses_line_under_it() {
        let line = |v: &View| v.style.paint.lines[2].is_some();
        let mut m = Made::of("col\n  slider #w =40 max:100 \"Width\"\n  row\n    slider #h =4 max:10 \"Hole\"\n");
        assert!(line(&m.at("n2")) && !line(&m.at("n4")));
        // What went wrong is over the line.
        let mut m = Made::of("slider #w =40 max:100 \"Width\" !save\n");
        m.send("n1", Event::Commit { value: json!(60) });
        m.answer(Err("Too wide"));
        assert!(line(&m.at("n1.told")) && !line(&m.at("n1")));
    }

    #[test]
    fn a_key_calls_and_says_how_it_went() {
        let mut m = Made::with("button \"Save\" args:id,to=home tone:accent !save\n", json!({ "id": 7 }));
        assert_eq!(key(&m.at("n1")).0, KeyLook::Go);
        m.press("n1");
        m.press("n1");
        assert_eq!(m.calls(), vec![("save".into(), json!({ "id": 7, "to": "home" }))], "one press, one call");
        assert!(key(&m.at("n1")).2, "a spinner while it's out");
        m.answer(Err("no room left"));
        let v = m.at("n1");
        assert_eq!((key(&v).2, v.tip.as_deref()), (false, Some("no room left")));
        m.press("n1");
        m.answer(Ok(json!({})));
        assert_eq!(m.at("n1").tip, None);
    }

    #[test]
    fn a_key_asks_again_first() {
        let mut m = Made::of("button \"Delete\" confirm:\"Really delete\" !delete\n");
        m.press("n1");
        assert!(m.calls().is_empty());
        assert_eq!(words(&m.at("n1")), "Really delete");
        assert_eq!(key(&m.at("n1")).0, KeyLook::Danger);
        m.wait(3100.);
        assert_eq!(words(&m.at("n1")), "Delete", "left alone, it's what it was");
        m.press("n1");
        m.press("n1");
        assert_eq!(m.calls().len(), 1);
    }

    #[test]
    fn a_stepper_stops_at_its_ends() {
        let mut m = Made::of("row\n  button icon:minus label:Less dec:#n min:0\n  text \"{#n}\"\n  button icon:plus label:More inc:#n max:0.2 step:0.1\n  slider #n 0..1 step:0.1\n");
        assert!(m.at("n2").said.off && !m.at("n4").said.off);
        m.press("n2");
        m.press("n4");
        m.press("n4");
        m.press("n4");
        assert_eq!(m.get("n"), json!(0.2));
        assert!(m.at("n4").said.off && !m.at("n2").said.off);
        assert_eq!(m.at("n4").tip.as_deref(), Some("More"));
    }

    #[test]
    fn copied_says_so_for_a_moment() {
        let mut m = Made::with("button \"Copy\" icon:copy copy:@list\n", json!({ "list": ["one", "two"] }));
        let asked = m.press("n1");
        assert!(asked.iter().any(|e| matches!(e, crate::Effect::Copy { text } if text == "one\ntwo")));
        let glyph = |m: &mut Made| match &m.at("n1").kids[0].part {
            Part::Icon { name, .. } => name.clone(),
            p => panic!("{p:?}"),
        };
        assert_eq!(glyph(&mut m), "check");
        m.wait(1700.);
        assert_eq!(glyph(&mut m), "copy");
    }

    #[test]
    fn a_line_ticks_only_when_its_tool_says() {
        let jot = "col @todo\n  checkbox ^done \"{^label}\" \"{^detail}\" args:id !todo_toggle\n";
        let mut m = Made::with(jot, json!({ "todo": [{ "id": "a", "label": "Boxes", "detail": "today", "done": false }] }));
        m.press("n1/a/n2");
        assert_eq!(m.calls(), vec![("todo_toggle".into(), json!({ "id": "a" }))]);
        assert!(matches!(&m.at("n1/a/n2").part, Part::Tick { done: false, busy: true, label, detail, .. } if label == "Boxes" && detail == "today"));
        m.answer(Err("the list is locked"));
        assert!(matches!(&m.at("n1/a/n2").part, Part::Tick { done: false, busy: false, error, .. } if error == "the list is locked"));
        m.ui.data("/todo", json!([{ "id": "a", "label": "Boxes", "detail": "today", "done": true }]));
        assert!(matches!(m.at("n1/a/n2").part, Part::Tick { done: true, .. }));
    }

    #[test]
    fn its_whole_line_flips_a_switch() {
        let mut m = Made::of("col\n  switch #wifi \"Wi-Fi\"\n  checkbox #terms \"I agree\" \"Required\" :checked strike\n");
        m.press("n2.line");
        assert_eq!(m.get("wifi"), json!(true));
        assert!(matches!(m.at("n2").part, Part::Switch { value: true }));
        m.change("n3", json!(true));
        assert_eq!(m.get("terms"), json!(true));
        let Part::Text(t) = m.at("n3.t").part else { panic!() };
        assert!(t.runs[0].strike);
        assert!(m.at("n3.line").on.press && m.at("n3.line").style.min_h == Some(Len::Pt(24.)));
    }

    #[test]
    fn a_no_puts_it_back() {
        let mut m = Made::of("col\n  switch #lock \"Lock\" ?lock\n  slider #heat 0..80 =20 \"Heat\" ?heat\n");
        m.press("n2.line");
        assert_eq!(m.get("lock"), json!(false), "it waits for the word");
        let ask = |m: &Made| m.asked.iter().rev().find_map(|e| match e { crate::Effect::Ask { call, .. } => Some(call.clone()), _ => None }).unwrap();
        let call = ask(&m);
        m.ui.answered(&call, true, "");
        assert_eq!(m.get("lock"), json!(true));
        m.change("n3", json!(60));
        m.commit("n3", json!(60));
        let call = ask(&m);
        m.ui.answered(&call, false, "too hot");
        assert_eq!(m.get("heat"), json!(20));
        assert_eq!(m.at("n3.wrong").said.role, Some(Role::Alert));
        assert!(m.words().contains("too hot"));
    }

    #[test]
    fn a_slider_says_its_value_once() {
        let mut m = Made::with("col\n  col @rows\n    slider ^value min:^min max:^max steps:^steps unit:^unit \"{^label}\"\n  slider #n 1..14 =5 \"Nights: {#n}\"\n  slider #pct =40 \"Size\" suffix:% ticks:0,50,100\n", json!({ "rows": [{ "label": "Width", "value": 0.6, "min": 0, "max": 12, "steps": 20, "unit": "mm" }] }));
        let Part::Slider { label, figure, step, .. } = m.at("n2/r0/n3").part else { panic!() };
        assert_eq!((label.as_str(), figure.as_str(), step), ("Width", "0.6 mm", Some(0.6)));
        m.change("n2/r0/n3", json!(3));
        assert!(matches!(&m.at("n2/r0/n3").part, Part::Slider { figure, .. } if figure == "3.0 mm"));
        assert_eq!(m.get("rows")[0]["value"], json!(3));
        assert!(matches!(&m.at("n4").part, Part::Slider { label, figure, .. } if label == "Nights: 5" && figure.is_empty()));
        assert!(matches!(&m.at("n5").part, Part::Slider { ticks, .. } if ticks[1] == (50., "50%".into())));
    }

    #[test]
    fn a_slider_goes_by_ones_or_hundredths() {
        let of = |said: &str| match Made::of(&format!("slider #n {said}\n")).at("n1").part {
            Part::Slider { step, figure, .. } => (step, figure),
            p => panic!("{p:?}"),
        };
        assert_eq!(of("0..100 =40"), (Some(1.), "40".into()));
        assert_eq!(of("0..1 =0.5"), (Some(0.01), "0.50".into()));
        assert_eq!(of("0.5..20.5 =3"), (Some(0.1), "3.0".into()));
        assert_eq!(of("0..100 =40 step:5"), (Some(5.), "40".into()));
    }

    #[test]
    fn a_choice_is_written_as_its_data_has_it() {
        let mut m = Made::with("col\n  select #room @rooms !pick\n  segmented #tone \"Color\" accent | danger\n  select #days mon | tue | wed multiple placeholder:Days\n", json!({ "rooms": [{ "id": 4, "name": "Attic" }, { "id": 9, "name": "Cellar" }] }));
        assert_eq!(m.get("room"), json!(4), "it starts on its first row");
        m.change("n2", json!("9"));
        assert_eq!(m.get("room"), json!(9));
        let Some(crate::Effect::Act { value, .. }) = m.asked.iter().find(|e| matches!(e, crate::Effect::Act { .. })) else { panic!() };
        assert_eq!(value, &json!(9));
        assert!(matches!(&m.at("n3").part, Part::Segmented { options, .. } if options[1].swatch.as_deref() == Some("#d42a1f")));
        m.change("n4", json!(["mon", "wed"]));
        assert_eq!(m.get("days"), json!(["mon", "wed"]));
    }

    #[test]
    fn words_wait_for_their_tool() {
        let mut m = Made::of("input placeholder:\"Add a step\" args:list=move-in field:label !todo_add\n");
        m.commit("n1", json!("  "));
        assert!(m.calls().is_empty());
        m.commit("n1", json!(" Call the bank "));
        assert_eq!(m.calls(), vec![("todo_add".into(), json!({ "list": "move-in", "label": "Call the bank" }))]);
        let seq = |m: &mut Made| match m.at("n1").part {
            Part::Entry { seq, busy, error, .. } => (seq, busy, error),
            p => panic!("{p:?}"),
        };
        let before = seq(&mut m).0;
        m.answer(Err("full"));
        assert_eq!(seq(&mut m), (before, false, "full".into()), "its words are kept");
        m.commit("n1", json!("Call the bank"));
        m.answer(Ok(json!({})));
        assert_eq!(seq(&mut m), (before + 1, false, String::new()));
    }

    #[test]
    fn typing_is_never_handed_back() {
        let mut m = Made::of("col\n  input #name \"Name\" !go\n  button \"Clear\" set:#name to:\"\"\n");
        let field = |m: &mut Made| match m.at("n2").part {
            Part::Field(f) => (f.value, f.seq),
            p => panic!("{p:?}"),
        };
        let (_, seq) = field(&mut m);
        m.change("n2", json!("Ada"));
        assert_eq!(field(&mut m), ("Ada".into(), seq));
        m.press("n3");
        assert_eq!(field(&mut m), (String::new(), seq + 1), "set by something else, the field takes it");
        assert_eq!(says(&m.at("n2.label")), "Name");
    }

    #[test]
    fn along_a_line_an_inputs_words_are_what_it_asks_for() {
        let mut m = Made::of("col\n  row\n    input #who \"Name\"\n    button \"Add\" !add\n  input #city \"City\"\n  row\n    input #zip \"Postal\" placeholder:\"00000\"\n");
        let asks = |m: &mut Made, id: &str| match m.at(id).part {
            Part::Field(f) => f.placeholder,
            p => panic!("{p:?}"),
        };
        assert_eq!((asks(&mut m, "n3"), m.there("n3.label")), ("Name".into(), false));
        assert_eq!((asks(&mut m, "n5"), says(&m.at("n5.label"))), (String::new(), "City".into()));
        assert_eq!((asks(&mut m, "n7"), says(&m.at("n7.label"))), ("00000".into(), "Postal".into()));
        assert_eq!(m.at("n3").said.label, "Name");
    }

    #[test]
    fn stars() {
        let mut m = Made::of("col\n  rating #stars =2\n  rating 3.5\n");
        m.press("n2.4");
        assert_eq!(m.get("stars"), json!(4));
        m.key("n2", "ArrowRight");
        assert_eq!(m.at("n2").said.value, "5 of 5");
        let still = m.at("n3");
        assert!(!still.kids[0].on.press);
        assert!(find(&still, &|v| v.id == "n3.4.cut").is_some_and(|v| v.style.w == Some(Len::Pt(9.))), "half of the fourth is lit");
    }

    #[test]
    fn meters_and_gauges() {
        let mut m = Made::with(
            "col\n  meter @cpu max:100 \"CPU\" fmt:int suffix:%\n  grid cols:2 gap:4\n    meter @cpu max:100 \"CPU\" segments:10 fmt:int suffix:% alert:true\n    meter @load normal | warn | critical \"Load\" segments:3\n  progress at:@at of:200000 asof:1797645590000 running:@on\n  progress\n",
            json!({ "cpu": 41.6, "load": "Warn", "at": 40000, "on": true }),
        );
        assert!(matches!(&m.at("n2").part, Part::Meter { label, figure, unit, cells: 0, .. } if label == "CPU" && figure == "42%" && unit.is_empty()));
        let mut memory = Made::with("meter @used max:16 \"Memory\" fmt:short suffix:GB\n", json!({ "used": 15.1 }));
        assert!(matches!(&memory.at("n1").part, Part::Meter { figure, unit, .. } if figure == "15" && unit == " GB"));
        let bar = |m: &mut Made, id: &str, ink: &str| m.at(id).kids.iter().filter(|c| c.style.paint.bg.as_deref() == Some(ink)).count();
        assert_eq!(bar(&mut m, "n4.bar", "#d42a1f"), 4);
        assert_eq!(bar(&mut m, "n5.bar", "#0a0a0a"), 2, "warn is the second of three");
        let warned = |m: &mut Made, id: &str| find(&m.at(id), &|v| matches!(v.part, Part::Mark { mark: Mark::Warn, .. })).is_some();
        assert_eq!((warned(&mut m, "n4"), warned(&mut m, "n5")), (true, false), "one that's worth a look has the triangle");
        let inked = |v: View| if let Part::Text(t) = v.part { t.ink } else { None };
        assert_eq!(inked(m.at("n4.f")), inked(m.at("n5.f")), "its figure stays in ink");
        assert_eq!(m.at("n4.a").style.margin, [0.; 4], "and the triangle keeps its room from the name");
        let line = |v: View| match v.part {
            Part::Text(t) => (t.size, t.line),
            p => panic!("{p:?}"),
        };
        assert_eq!((words(&m.at("n5.l")), words(&m.at("n5.f"))), ("LOAD".into(), "\u{a0}".into()));
        assert_eq!(line(m.at("n4.f")), line(m.at("n5.f")), "one with no figure is as tall");
        let done = |m: &mut Made| m.at("n6.in").style.w;
        assert_eq!(done(&mut m), Some(Len::Of { of: 0.25 }));
        m.wait(20_000.);
        assert_eq!(done(&mut m), Some(Len::Of { of: 0.35 }), "it runs on by itself");
        assert!(matches!(m.at("n7").part, Part::Meter { waiting: true, .. }));
    }

    #[test]
    fn tabs_show_one_at_a_time() {
        let mut m = Made::of("tabs #view =files\n  tab \"Overview\" badge:3\n    text \"All of it\"\n  tab \"Files\"\n    text \"Two files\"\n");
        assert_eq!(m.words(), "Two files");
        m.change("n1", json!("Overview"));
        assert_eq!((m.words(), m.get("view")), ("All of it".into(), json!("Overview")));
        let mut m = Made::phone("tabs #at\n  tab \"One\"\n    text \"1\"\n  tab \"Two\"\n    text \"2\"\n", json!({}));
        assert_eq!((m.get("at"), m.words()), (json!("One"), "1".into()));
        assert_eq!(m.at("n1").style.min_h, Some(Len::Pt(44.)));
    }

    #[test]
    fn keys_that_stay_down() {
        let mut m = Made::of("col\n  toggle #pin \"Pin\" icon:star\n  toggles #fmt bold | italic | underline multiple\n  toggles #side left | right\n");
        m.press("n2");
        assert!(key(&m.at("n2")).1 && m.get("pin") == json!(true));
        m.press("n3.underline");
        m.press("n3.bold");
        assert_eq!(m.get("fmt"), json!(["bold", "underline"]), "in the options' order");
        m.press("n4.right");
        assert_eq!(m.get("side"), json!("right"));
        m.press("n4.right");
        assert_eq!(m.get("side"), json!(""));
    }

    #[test]
    fn sides_and_struck_words_are_glyphs() {
        let mut m = Made::of("col\n  toggles #side left | center | right | justify\n  toggles #fmt bold | strike | plain multiple\n");
        let mut glyph = |id: &str| {
            let v = m.at(id);
            crate::made::find(&v, &|v| matches!(v.part, Part::Icon { .. })).map(|v| if let Part::Icon { name, .. } = &v.part { name.clone() } else { String::new() })
        };
        assert_eq!(glyph("n2.center").as_deref(), Some("align-center"));
        assert_eq!(glyph("n3.strike").as_deref(), Some("strikethrough"));
        assert_eq!(glyph("n3.plain"), None);
    }
}
