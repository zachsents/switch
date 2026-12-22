//! Lists to pick from and orders to follow: comboboxes, list boxes, commands, trees, mentions, pages, steps,
//! timelines and waterfalls.

use std::collections::HashSet;

use jot_runtime::store::{Offer, Opt as Choice, row_option};
use jot_runtime::tree::Place as Placed;
use jot_runtime::value::{Obj, num, same, text};

use super::traits::spelled;
use super::*;
use crate::event::Effect;

/// Words on a list's own line that say how it works, never one of its choices.
const FLAGS: [&str; 9] = ["multiple", "creatable", "checks", "horizontal", "vertical", "open", "disabled", "free", "inline"];
/// How many lines a palette shows before it scrolls.
const LONG: usize = 12;
/// How long letters typed at a list make one word, and how long a field's list outlasts the keyboard in case
/// it went to one of its lines, ms.
const TYPING: f64 = 500.;
const PASSING: f64 = 60.;
/// The least room something on a timeline takes when they're side by side.
const SIDE: f32 = 88.;

// ---------------------------------------------------------------- what a list holds

/// Something to pick in a list.
#[derive(Clone)]
struct Entry {
    /// Its line's name: its element's, its row's, or its word's.
    id: String,
    choice: Choice,
    /// The element that says it, when one does.
    node: Option<Rc<Node>>,
    /// Its row, when it's of one; else where its list is.
    at: At,
    /// Keys that run it ("mod+k").
    keys: String,
    tone: String,
}

impl Entry {
    fn of(list: &str, at: &At, choice: Choice) -> Entry {
        Entry { id: format!("{list}.o.{}", choice.name()), choice, node: None, at: at.clone(), keys: String::new(), tone: String::new() }
    }
}

/// A line the keyboard goes through.
struct Stop {
    id: String,
    label: String,
    off: bool,
    picked: bool,
}

fn flag(ui: &Ui, n: &Node, name: &str, at: &At) -> bool {
    n.options.iter().any(|o| o == name) || truthy(&ui.store.prop(n, name, at))
}

/// A field of a row, in words.
fn field(row: &Value, name: &str) -> String {
    row.get(name).map(|v| text(v).into_owned()).unwrap_or_default()
}

/// A list's choices, each with the element that says it and the row it's from. Rows of one group come together.
fn entries(ui: &Ui, n: &Node, at: &At) -> Vec<Entry> {
    let list = at.name(&n.key);
    let given = n.prop("options").is_some();
    let rows = n.bind.is_some() && !given;
    let mut out = vec![];
    for o in ui.store.offers(n, at) {
        let row = if rows { ui.store.row(&o.at) } else { &Value::Null };
        let (mut keys, tone) = (field(row, "shortcut"), field(row, "tone"));
        let mut choice = o.opt;
        let id = match &o.node {
            Some(k) => {
                choice.off |= flag(ui, k, "disabled", &o.at);
                if k.prop("shortcut").is_some() {
                    keys = ui.store.said(k, "shortcut", &o.at);
                }
                o.at.name(&k.key)
            }
            None if rows => o.at.name(&n.key),
            // A word on its line that says how it works.
            None if !given && FLAGS.contains(&choice.label.as_str()) => continue,
            None => format!("{list}.o.{}", choice.name()),
        };
        out.push(Entry { id, choice, node: o.node, at: o.at, keys, tone });
    }
    if rows {
        let mut groups: Vec<String> = vec![];
        for e in &out {
            if !groups.contains(&e.choice.group) {
                groups.push(e.choice.group.clone());
            }
        }
        out.sort_by_key(|e| groups.iter().position(|g| *g == e.choice.group));
    }
    out
}

/// What a list holds, as a list: several written as words ("a,b") are read apart.
pub(super) fn chosen(ui: &Ui, n: &Node, at: &At, many: bool) -> Vec<Value> {
    match ui.value(n, at).into_owned() {
        Value::Array(a) => a,
        Value::String(s) if many => s.split(',').map(str::trim).filter(|w| !w.is_empty()).map(|w| Value::String(w.into())).collect(),
        v if blank(&v) => vec![],
        v => vec![v],
    }
}

pub(super) fn among(held: &[Value], v: &Value) -> bool {
    held.iter().any(|h| same(h, v))
}

/// What several are once one of them is flipped, in the list's own order.
fn turned(held: &[Value], order: &[Value], v: &Value) -> Value {
    Value::Array(order.iter().filter(|o| among(held, o) != same(o, v)).cloned().collect())
}

/// Picks one; the one that's picked already is no news.
fn pick(ui: &mut Ui, n: &Rc<Node>, at: &At, v: &Value) {
    if !among(&chosen(ui, n, at, false), v) {
        choose(ui, n, at, v.clone());
    }
}

/// Does what a line is for: what it does of its own, then its list's actions, in its row.
fn run(ui: &mut Ui, n: &Rc<Node>, e: &Entry, own: Value, whole: Value) {
    let Some(k) = &e.node else {
        return ui.fire(n, &e.at, Press { value: whole, ..Press::default() });
    };
    let (list, at) = (n.clone(), e.at.clone());
    own_first(ui, k, &e.at, own, move |ui| ui.fire(&list, &at, Press { value: whole.clone(), ..Press::default() }));
}

// ---------------------------------------------------------------- finding

/// Words as they're looked for: no case, and Latin letters without their marks ("São" is "sao").
fn plain(s: &str) -> String {
    s.to_lowercase()
        .chars()
        .map(|c| match c {
            'à'..='å' | 'ā' | 'ă' | 'ą' => 'a',
            'ç' | 'ć' | 'č' => 'c',
            'è'..='ë' | 'ē' | 'ę' | 'ě' => 'e',
            'ì'..='ï' | 'ī' => 'i',
            'ñ' | 'ń' | 'ň' => 'n',
            'ò'..='ö' | 'ø' | 'ō' | 'ő' => 'o',
            'š' | 'ś' | 'ş' => 's',
            'ù'..='ü' | 'ū' | 'ů' | 'ű' => 'u',
            'ý' | 'ÿ' => 'y',
            'ž' | 'ź' | 'ż' => 'z',
            c => c,
        })
        .collect()
}

/// How far a name is from what's looked for: 0 starts with it, 1 has a word that does, 2 has it somewhere,
/// 3 has its letters in order.
fn far(name: &str, sub: &str, q: &str) -> Option<u8> {
    let (name, sub) = (plain(name), plain(sub));
    let all = format!("{name} {sub}");
    if name.starts_with(q) {
        return Some(0);
    }
    if name.split(|c: char| !c.is_alphanumeric()).any(|w| w.starts_with(q)) {
        return Some(1);
    }
    if q.split_whitespace().all(|w| all.contains(w)) {
        return Some(2);
    }
    let mut left = name.chars();
    q.chars().filter(|c| !c.is_whitespace()).all(|c| left.any(|l| l == c)).then_some(3)
}

/// The lines that hold what's typed, in their order.
fn holding(all: Vec<Entry>, q: &str) -> Vec<Entry> {
    let q = plain(q.trim());
    all.into_iter().filter(|e| q.is_empty() || far(&e.choice.label, "", &q).is_some_and(|f| f < 3)).collect()
}

/// The commands nearest what's typed first, group by group; loose ones only while nothing's closer.
fn nearest(all: Vec<Entry>, q: &str) -> Vec<Entry> {
    let q = plain(q.trim());
    if q.is_empty() {
        return all;
    }
    let mut found: Vec<(u8, Entry)> = all.into_iter().filter_map(|e| Some((far(&e.choice.label, &e.choice.sub, &q)?, e))).collect();
    if found.iter().any(|(f, _)| *f < 3) {
        found.retain(|(f, _)| *f < 3);
    }
    let mut groups: Vec<(u8, String)> = vec![];
    for (f, e) in &found {
        match groups.iter_mut().find(|(_, g)| *g == e.choice.group) {
            Some(g) => g.0 = g.0.min(*f),
            None => groups.push((*f, e.choice.group.clone())),
        }
    }
    groups.sort_by_key(|(f, _)| *f);
    found.sort_by_key(|(f, e)| (groups.iter().position(|(_, g)| *g == e.choice.group), *f));
    found.into_iter().map(|(_, e)| e).collect()
}

// ---------------------------------------------------------------- the keyboard

fn names(keys: &[&str]) -> Vec<String> {
    keys.iter().map(|k| k.to_string()).collect()
}

/// Where a key goes from one line, past those that are off; round the ends when it `loops`.
fn stepped(off: &[bool], from: Option<usize>, key: &str, loops: bool) -> Option<usize> {
    let mut on = (0..off.len()).filter(|k| !off[*k]);
    let first = on.clone().next()?;
    let last = on.clone().next_back()?;
    Some(match key {
        "Home" => first,
        "End" => last,
        "ArrowDown" | "ArrowRight" => on.find(|k| from.is_none_or(|f| *k > f)).unwrap_or(if loops { first } else { last }),
        "ArrowUp" | "ArrowLeft" => on.rfind(|k| from.is_none_or(|f| *k < f)).unwrap_or(if loops { last } else { first }),
        _ => return None,
    })
}

/// The line a letter goes to, with those typed just before it: the next that starts with them.
fn lettered(ui: &mut Ui, list: &str, stops: &[Stop], from: Option<usize>, key: &str) -> Option<usize> {
    if key.chars().count() != 1 || key == " " {
        return None;
    }
    let typing = format!("{list}.typing");
    let letter = plain(key);
    let word = format!("{}{letter}", ui.held(&typing).words);
    ui.typed(&typing, &word);
    let clear = typing.clone();
    ui.later(&typing, TYPING, move |ui| ui.typed(&clear, ""));
    let find = |word: &str, start: usize| (0..stops.len()).map(|k| (k + start) % stops.len()).find(|k| !stops[*k].off && plain(stops[*k].label.trim()).starts_with(word));
    let here = from.unwrap_or(0);
    // The same letter again goes on to the next that starts with it.
    let again = word.chars().count() > 1 && word.chars().all(|c| letter.starts_with(c));
    let next = if from.is_some() { here + 1 } else { here };
    find(&word, if word == letter { next } else { here }).or_else(|| if again { find(&letter, next) } else { None })
}

/// The line the keyboard stops at in a list: the one it was last on, else the first picked, else the first.
fn stop(ui: &Ui, list: &str, stops: &[Stop]) -> Option<usize> {
    let last = ui.held(list).at.as_deref();
    let find = |is: &dyn Fn(&Stop) -> bool| stops.iter().position(|s| !s.off && is(s));
    find(&|s| Some(s.id.as_str()) == last).or_else(|| find(&|s| s.picked)).or_else(|| find(&|_| true))
}

/// Takes the keyboard to a line of a list.
fn go(ui: &mut Ui, list: &str, line: &str) {
    ui.hold(list).at = Some(line.into());
    ui.effect(Effect::Focus { view: line.into() });
    ui.effect(Effect::Reveal { view: line.into() });
}

/// Which line is lit under a field: the one the keys went to, else the `first`.
fn lit(ui: &Ui, pop: &str, lines: &[Entry], first: bool) -> Option<usize> {
    let at = ui.held(pop).at.as_deref();
    lines.iter().position(|e| !e.choice.off && Some(e.id.as_str()) == at).or_else(|| if first { lines.iter().position(|e| !e.choice.off) } else { None })
}

/// Lights the next line a key goes to, the keyboard staying in the field.
fn light(ui: &mut Ui, pop: &str, lines: &[Entry], now: Option<usize>, key: &str) {
    let off: Vec<bool> = lines.iter().map(|e| e.choice.off).collect();
    let Some(e) = stepped(&off, now, key, true).map(|k| &lines[k]) else { return };
    ui.hold(pop).at = Some(e.id.clone());
    ui.effect(Effect::Reveal { view: e.id.clone() });
    ui.say(&e.choice.label, true);
}

/// Shuts a field's list; what was typed to find something goes with it.
fn shut(ui: &mut Ui, pop: &str) {
    ui.cancel(pop);
    let h = ui.held(pop);
    if h.open || h.at.is_some() || !h.value.is_null() {
        let h = ui.hold(pop);
        (h.open, h.at, h.value) = (false, None, Value::Null);
    }
}

/// How a line is drawn now.
#[derive(Clone, Copy, Default)]
struct Drawn {
    picked: bool,
    lit: bool,
    /// Its box, when the list picks several.
    ticked: Option<bool>,
    /// Tab stops at it.
    stop: bool,
}

impl Cx<'_> {
    // ---------------------------------------------------------------- lines to pick

    /// A line of a list: its box, its glyph, its name, what's said of it, and its keys at the end.
    fn option(&mut self, e: &Entry, i: &In, how: Drawn) -> View {
        let (s, l, id) = (self.sizes(), self.look(), &e.id);
        let inner = In { picked: how.picked, lit: how.lit, held: true, off: i.off || e.choice.off, ..i.at(&e.at) };
        let t = self.styled_line(e.node.as_ref(), &e.tone, &inner);
        let mut kids = vec![];
        if let Some(on) = how.ticked {
            kids.push(self.ticked(id, on, false, inner.off));
        }
        if !e.choice.icon.is_empty() {
            kids.push(self.glyph(format!("{id}.i"), &e.choice.icon, Some(&l.ink2)));
        }
        let named = self.named(id, &e.choice.label, &e.choice.sub, &t);
        // What its element holds is under its name.
        let more = e.node.as_ref().map(|k| self.each(&k.kids, &In { lay: Lay::Down, flush: false, set: false, ..inner.clone() })).unwrap_or_default();
        let tall = !more.is_empty();
        if tall {
            let name = View::across(format!("{id}.h"), 8., named);
            kids.push(View::down(format!("{id}.w"), 2., std::iter::once(name).chain(more).collect()).style(|s| s.grow = 1.));
        } else {
            kids.extend(named);
        }
        if !e.keys.is_empty() && !self.phone() {
            kids.push(self.words(format!("{id}.k"), spelled(&e.keys, self.ui.env.keys), s.figure, Some(&l.ink2)).style(|s| s.keep = true));
        }
        if self.ui.pending(id) {
            kids.push(View::new(format!("{id}.spin"), Part::Mark { mark: crate::view::Mark::Spin, size: s.glyph }));
        }
        let mut v = View::across(id.clone(), 8., kids).style(|st| {
            let y = if tall { 6. } else { 0. };
            st.min_h = Some(Len::Pt(s.row));
            st.pad = [y, s.inset, y, s.inset];
            if how.lit || (how.picked && how.ticked.is_none()) {
                st.paint.bg = Some(l.hover.clone());
            }
        });
        v.on.press = !inner.off;
        v.on.focus = Some(if how.stop { Focus::Tab } else { Focus::Quiet });
        v.said = Said { role: Some(Role::Option), picked: Some(how.picked), checked: how.ticked, off: inner.off, ..Said::default() };
        match &e.node {
            Some(k) => self.finish(k, &inner, &t, &mut v),
            None => v.tip = Some(self.ui.error(id).to_string()).filter(|w| !w.is_empty()),
        }
        v
    }

    /// How a line is styled: as its element says, in its row's tone when that says none.
    fn styled_line(&self, n: Option<&Rc<Node>>, tone: &str, i: &In) -> Tokens {
        let mut t = n.map(|n| self.tokens(n, i)).unwrap_or_default();
        if !tone.is_empty() && !t.has("tone") {
            t.0.push(("tone".into(), Value::String(tone.into())));
        }
        t
    }

    /// A line's name, and what's said of it after it, each cut to its one line.
    fn named(&self, id: &str, label: &str, sub: &str, t: &Tokens) -> Vec<View> {
        let s = self.sizes();
        let one = |mut v: View| {
            if let Part::Text(t) = &mut v.part {
                t.lines = 1;
            }
            v
        };
        let name = one(self.lettered(format!("{id}.t"), vec![Run { t: label.into(), ..Run::default() }], t, s.body, None));
        if sub.is_empty() {
            return vec![name.style(|s| s.grow = 1.)];
        }
        vec![name, one(self.words(format!("{id}.s"), sub, s.small, Some(&self.look.ink2))).style(|s| s.grow = 1.)]
    }

    /// A line's box. The line is what the keyboard and a screen reader come to.
    fn ticked(&self, id: &str, value: bool, mixed: bool, off: bool) -> View {
        let mut v = View::new(format!("{id}.c"), Part::Check { value, mixed, round: false }).style(|s| s.keep = true).said(|s| (s.hidden, s.off) = (true, off));
        v.on.focus = Some(Focus::Quiet);
        v
    }

    /// The lines with their groups' names over them.
    fn with_heads(&self, all: &[Entry], lines: Vec<View>) -> Vec<View> {
        let s = self.sizes();
        let mut out: Vec<View> = vec![];
        let mut group = "";
        for (e, v) in all.iter().zip(lines) {
            if e.choice.group != group {
                group = &e.choice.group;
                match out.last_mut() {
                    Some(last) if group.is_empty() => last.style.paint.lines[2] = Some(Edge { weight: Weight::Hair, ink: None }),
                    _ => {}
                }
                if !group.is_empty() {
                    let y = self.room(s.small.line);
                    out.push(self.words(format!("{}.group", e.id), group, s.small.weight(600), Some(&self.look.ink2)).style(|st| st.pad = [y, s.inset, y, s.inset]).said(|s| s.role = Some(Role::Heading)));
                }
            }
            out.push(v);
        }
        out
    }

    /// What a list says while nothing's in it, or nothing's found.
    fn none(&self, n: &Node, id: &str, i: &In) -> View {
        let s = self.sizes();
        let words = Some(self.said(n, "empty", i)).filter(|w| !w.is_empty()).unwrap_or_else(|| "Nothing".into());
        let y = self.room(s.body.line);
        self.words(format!("{id}.none"), words, s.body, Some(&self.look.ink3)).style(|st| st.pad = [y, s.inset, y, s.inset]).said(|s| s.role = Some(Role::Status))
    }

    /// A list in place: its name over it, what's said of it and what went wrong with it under it.
    fn headed(&self, n: &Node, i: &In, list: View) -> View {
        let (s, id) = (self.sizes(), self.id(n, i));
        let label = self.label(n, i);
        let mut kids = vec![];
        if !label.is_empty() {
            let y = self.room(s.heading.line);
            kids.push(self.words(format!("{id}.label"), label, s.heading, None).style(|st| st.pad = [y, s.inset, y, s.inset]));
        }
        kids.push(list);
        let v = if kids.len() == 1 { kids.remove(0) } else { View::down(format!("{id}.all"), 0., kids) };
        self.noted(n, i, self.housed(i, v))
    }

    /// The control, what its last call said went wrong, and its second string, small, under it.
    fn noted(&self, n: &Node, i: &In, v: View) -> View {
        let (s, id) = (self.sizes(), self.id(n, i));
        let v = self.told(n, i, v);
        let sub = self.second(n, i);
        if sub.is_empty() {
            return v;
        }
        let sub = self.words(format!("{id}.sub"), sub, s.small, Some(&self.look.ink2));
        let sub = if i.alone() { sub.style(|st| st.pad = [4., s.inset, 4., s.inset]) } else { sub };
        View::down(format!("{id}.noted"), 0., vec![v, sub])
    }

    /// The line the keyboard came to, by a press or a key, is where it stops in its list from then on.
    fn follows(&mut self, list: &str, line: &str) {
        let (list, id) = (list.to_string(), line.to_string());
        self.hand(line, move |ui, e| {
            if matches!(e, Event::Focus { on: true }) && ui.held(&list).at.as_deref() != Some(&id) {
                ui.hold(&list).at = Some(id.clone());
            }
        });
    }

    // ---------------------------------------------------------------- a list in place

    /// Lines to pick one of, or several with a box each. Arrows go through them, letters to one by its name, and
    /// the only one picked goes with them.
    pub fn listbox(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let (many, across, off) = (self.on(n, "multiple", i), self.on(n, "horizontal", i), self.off(n, i));
        let all = entries(self.ui, n, &i.at);
        let held = chosen(self.ui, n, &i.at, many);
        let at = stop(self.ui, &id, &stops(&all, &held));
        let inner = In { off, ..i.framed() };
        let mut lines = vec![];
        for (k, e) in all.iter().enumerate() {
            let picked = among(&held, &e.choice.value);
            lines.push(self.option(e, &inner, Drawn { picked, ticked: many.then_some(picked), stop: at == Some(k), ..Drawn::default() }));
            if off || e.choice.off {
                continue;
            }
            self.follows(&id, &e.id);
            for part in [e.id.clone(), format!("{}.c", e.id)] {
                let (n, at, v) = (n.clone(), i.at.clone(), e.choice.value.clone());
                self.hand(&part, move |ui, e| {
                    if !matches!(e, Event::Press { .. } | Event::Change { .. }) {
                        return;
                    }
                    if many {
                        flip(ui, &n, &at, &v);
                    } else if !among(&chosen(ui, &n, &at, false), &v) {
                        elect(ui, &n, &at, v.clone());
                    }
                });
            }
        }
        let mut kids = self.with_heads(&all, lines);
        if kids.is_empty() {
            kids.push(self.none(n, &id, i));
        }
        let mut v = if across {
            View::new(id.clone(), Part::Flow { dir: Dir::Across, gap: 0., line_gap: 0., align: Align::Center, justify: Justify::Start, wrap: true })
        } else {
            self.ruled(&mut kids, Weight::Hair);
            View::down(id.clone(), 0., vec![])
        };
        v.kids = kids;
        v.said = Said { role: Some(Role::ListBox), label: self.name(n, i), off, ..Said::default() };
        if !off {
            v.on.letters = true;
            v.on.keys = names(if across { &["ArrowLeft", "ArrowRight", "Home", "End"] } else { &["ArrowUp", "ArrowDown", "Home", "End"] });
            if many {
                v.on.keys.push("mod+a".into());
            }
            let (n, at) = (n.clone(), i.at.clone());
            self.hand(&id.clone(), move |ui, e| {
                if let Event::Key { key } = e {
                    listed(ui, &n, &at, &id, many, key);
                }
            });
        }
        Some(self.headed(n, i, v))
    }

    // ---------------------------------------------------------------- a field with a list under it

    /// One of a list (or several) found by typing: the kit's own select with a search, unless what's typed can be
    /// a choice of its own (`creatable`) or is the value itself (an autocomplete).
    pub fn combobox(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        if n.kind == "autocomplete" {
            return Some(self.suggested(n, i));
        }
        let many = self.on(n, "multiple", i);
        if self.on(n, "creatable", i) {
            return Some(self.made(n, i, many));
        }
        let all = entries(self.ui, n, &i.at);
        let off = self.off(n, i);
        let placeholder = self.asking(n, i, finds(many));
        let v = View::new(self.id(n, i), Part::Select {
            options: all.iter().map(|e| Opt { off: e.choice.off, ..self.choice(&e.choice) }).collect(),
            value: chosen(self.ui, n, &i.at, many).iter().map(|v| text(v).into_owned()).collect(),
            placeholder,
            many,
            find: true,
        })
        .said(|s| (s.label, s.off) = (self.name(n, i), off));
        self.picks(n, i, all.into_iter().map(|e| e.choice).collect());
        let label = self.label(n, i);
        let wide = t.has("grow") || t.has("w");
        let v = if label.is_empty() && i.alone() && !wide { self.placed(i, v) } else { self.labelled(i, &label, v, wide) };
        Some(self.noted(n, i, v))
    }

    /// Free words, and what they may be under them. The words are the value as they're typed; Enter, or picking
    /// one, is its action.
    fn suggested(&mut self, n: &Rc<Node>, i: &In) -> View {
        let (id, off) = (self.id(n, i), self.off(n, i));
        let pop = format!("{id}.pop");
        let words = text(&self.first(n, i)).into_owned();
        let lines = if self.ui.held(&pop).open { suggestions(self.ui, n, &i.at, &words) } else { vec![] };
        let now = lit(self.ui, &pop, &lines, false);
        let field = self.typed_in(n, i, words, (1, 1), "");
        let (kn, at) = (n.clone(), i.at.clone());
        let take = move |ui: &mut Ui, e: &Entry| {
            let (id, pop) = (at.name(&kn.key), format!("{}.pop", at.name(&kn.key)));
            shut(ui, &pop);
            back(ui, &id);
            choose(ui, &kn, &at, Value::String(e.choice.label.clone()));
        };
        let rows = self.offered(i, &pop, &lines, &[], now, take.clone());
        if !off {
            let (n, at, id, pop) = (n.clone(), i.at.clone(), id.clone(), pop.clone());
            self.hand(&id.clone(), move |ui, e| {
                let lines = |ui: &Ui, words: &str| if ui.held(&pop).open { suggestions(ui, &n, &at, words) } else { vec![] };
                match e {
                    Event::Change { value } => {
                        ui.typed(&id, &text(value));
                        ui.put(&n, &at, value.clone());
                        let h = ui.hold(&pop);
                        (h.open, h.at) = (true, None);
                    }
                    Event::Commit { value } => {
                        let all = lines(ui, &text(value));
                        match lit(ui, &pop, &all, false) {
                            Some(k) => take(ui, &all[k]),
                            None => {
                                shut(ui, &pop);
                                ui.fire(&n, &at, Press { value: value.clone(), ..Press::default() });
                            }
                        }
                    }
                    Event::Key { key } => {
                        ui.hold(&pop).open = true;
                        let all = lines(ui, &text(&ui.value(&n, &at)));
                        let now = lit(ui, &pop, &all, false);
                        light(ui, &pop, &all, now, key);
                    }
                    _ => {}
                }
            });
        }
        let v = self.dropped(n, i, field, rows);
        let v = self.labelled(i, &self.label(n, i), v, true);
        self.noted(n, i, v)
    }

    /// A choice that can be made as it's typed: the words find one, and a last line makes one of them. Several are
    /// small keys over the field, a press taking one out.
    fn made(&mut self, n: &Rc<Node>, i: &In, many: bool) -> View {
        let (id, off) = (self.id(n, i), self.off(n, i));
        let pop = format!("{id}.pop");
        let held = chosen(self.ui, n, &i.at, many);
        let all = kept(self.ui, n, &i.at, many);
        let named = |v: &Value| all.iter().find(|e| same(&e.choice.value, v)).map_or_else(|| text(v).into_owned(), |e| e.choice.label.clone());
        let typed = self.ui.held(&pop).value.as_str().map(str::to_string);
        let words = typed.clone().unwrap_or_else(|| if many { String::new() } else { held.first().map(named).unwrap_or_default() });
        let asked = typed.unwrap_or_default();
        let lines = if self.ui.held(&pop).open { findable(self.ui, n, &i.at, many, &asked) } else { vec![] };
        let now = lit(self.ui, &pop, &lines, !asked.trim().is_empty());
        let bare = words.is_empty();
        let mut field = self.typed_in(n, i, words, (1, 1), finds(many));
        if many && bare && !held.is_empty() {
            own(&mut field, &id).on.keys.push("Backspace".into());
        }
        let (kn, at) = (n.clone(), i.at.clone());
        let take = move |ui: &mut Ui, e: &Entry| {
            back(ui, &at.name(&kn.key));
            make(ui, &kn, &at, many, e);
        };
        let rows = self.offered(i, &pop, &lines, &held, now, take);
        if !off {
            let (n, at) = (n.clone(), i.at.clone());
            self.hand(&id, move |ui, e| making(ui, &n, &at, many, e));
        }
        let v = self.dropped(n, i, field, rows);
        let label = self.label(n, i);
        let mut v = self.labelled(i, &label, v, true);
        if many && !held.is_empty() {
            let x = if i.alone() { self.sizes().inset } else { 0. };
            let keys = held.iter().map(|v| self.chosen_key(n, i, v, &named(v), off)).collect();
            let mut keys = View::across(format!("{id}.chosen"), 4., keys).style(|s| s.pad = [4., x, 4., x]).said(|s| s.role = Some(Role::Group));
            if let Part::Flow { wrap, line_gap, .. } = &mut keys.part {
                (*wrap, *line_gap) = (true, 4.);
            }
            v = View::down(format!("{id}.many"), 0., vec![keys, v]);
        }
        self.noted(n, i, v)
    }

    /// One of several that are chosen, as a small key that takes it out.
    fn chosen_key(&mut self, n: &Rc<Node>, i: &In, v: &Value, label: &str, off: bool) -> View {
        let id = format!("{}.chosen.{}", self.id(n, i), text(v));
        let mut key = self.key(&id, KeyLook::Key, label, "").said(|s| (s.label, s.off) = (format!("Remove {label}"), off));
        if let Part::Key { size, .. } = &mut key.part {
            *size = KeySize::Small;
        }
        key.kids.push(self.glyph_at(format!("{id}.x"), "x", self.sizes().glyph - 3., Some(&self.look.ink2)));
        if !off {
            let (n, at, v) = (n.clone(), i.at.clone(), v.clone());
            self.on_press(&id, move |ui| drop_one(ui, &n, &at, &v));
        }
        key
    }

    /// What an empty field asks for: its `placeholder:`, else these words.
    fn asking(&self, n: &Node, i: &In, words: &str) -> String {
        Some(self.said(n, "placeholder", i)).filter(|p| !p.is_empty()).unwrap_or_else(|| words.into())
    }

    /// The field of a control that's typed in, bare on a line of its own, its glyph before it. Empty, it `asks`.
    fn typed_in(&mut self, n: &Rc<Node>, i: &In, words: String, lines: (u16, u16), asks: &str) -> View {
        let (id, off) = (self.id(n, i), self.off(n, i));
        let field = Field { seq: self.seq(&id, &words), value: words, placeholder: self.asking(n, i, asks), lines, long: lines != (1, 1), bare: i.alone(), ..Field::default() };
        let mut v = View::new(&id, Part::Field(field)).said(|s| (s.label, s.off) = (self.name(n, i), off)).style(|s| s.grow = 1.);
        v.on.keys = names(&["ArrowDown", "ArrowUp"]);
        let glyph = self.said(n, "icon", i);
        if glyph.is_empty() {
            return v;
        }
        View::across(format!("{id}.glyphed"), 6., vec![self.glyph(format!("{id}.i"), &glyph, Some(&self.look.ink2)), v])
    }

    /// The lines under a field, `take`n by a press.
    fn offered(&mut self, i: &In, pop: &str, lines: &[Entry], held: &[Value], now: Option<usize>, take: impl Fn(&mut Ui, &Entry) + Clone + 'static) -> Vec<View> {
        let mut out = vec![];
        for (k, e) in lines.iter().enumerate() {
            let picked = among(held, &e.choice.value);
            let mut v = self.option(e, &i.framed(), Drawn { picked, lit: now == Some(k), ..Drawn::default() });
            v.style.paint.bg = v.style.paint.bg.filter(|_| now == Some(k));
            if picked {
                v.kids.push(self.glyph(format!("{}.on", e.id), "check", None));
            }
            out.push(v);
            if e.choice.off {
                continue;
            }
            let (pop, e, take) = (pop.to_string(), e.clone(), take.clone());
            self.hand(&e.id.clone(), move |ui, ev| match ev {
                Event::Focus { on: true } => ui.cancel(&pop),
                Event::Press { .. } => take(ui, &e),
                _ => {}
            });
        }
        self.with_heads(lines, out)
    }

    /// A field, and while it has lines to offer, those floating by it. Escape, a press outside and Tab shut them.
    fn dropped(&mut self, n: &Rc<Node>, i: &In, field: View, rows: Vec<View>) -> View {
        let id = self.id(n, i);
        let pop = format!("{id}.pop");
        let side = match n.part("popup").and_then(|p| p.place) {
            Some(Placed::Top) => Side::Top,
            _ => Side::Bottom,
        };
        let mut v = View::new(&pop, Part::Popup { open: !rows.is_empty(), side, align: Align::Start, hover: false, match_width: true, delay: 0 });
        v.kids = vec![field.style(|s| s.w = Some(Len::Of { of: 1. }))];
        if !rows.is_empty() {
            let most = self.sizes().row * if self.phone() { 6. } else { 10. };
            let list = View::down(format!("{id}.list"), 0., rows).said(|s| (s.role, s.label) = (Some(Role::ListBox), self.name(n, i)));
            v.kids.push(self.scrolled(&format!("{id}.scroll"), list, Axis::Down, false).style(|s| s.max_h = Some(Len::Pt(most))));
        }
        let key = pop.clone();
        self.hand(&pop.clone(), move |ui, e| {
            if matches!(e, Event::Dismiss) {
                shut(ui, &key);
            }
        });
        if !self.phone() {
            self.hand(&id, move |ui, e| match e {
                Event::Focus { on: true } => ui.cancel(&pop),
                Event::Focus { on: false } => {
                    let key = pop.clone();
                    ui.later(&pop, PASSING, move |ui| shut(ui, &key));
                }
                _ => {}
            });
        }
        v
    }

    // ---------------------------------------------------------------- a palette

    /// A search over things to do, in groups: Enter does the one that's lit, the nearest at first. What's looked
    /// for is its value.
    pub fn command(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let (s, id, off) = (self.sizes(), self.id(n, i), self.off(n, i));
        let label = self.label(n, i);
        let words = text(&self.value(n, i)).into_owned();
        let list = format!("{id}.list");
        let lines = nearest(entries(self.ui, n, &i.at), &words);
        let now = lit(self.ui, &list, &lines, true);
        let mut keys = names(&["ArrowDown", "ArrowUp"]);
        if !words.is_empty() {
            keys.push("Escape".into());
        }
        let field = View::new(&id, Part::Field(Field {
            seq: self.seq(&id, &words),
            value: words,
            placeholder: [self.said(n, "placeholder", i), label.clone(), "Find…".into()].into_iter().find(|w| !w.is_empty()).unwrap_or_default(),
            kind: FieldKind::Search,
            lines: (1, 1),
            bare: true,
            ..Field::default()
        }))
        .style(|s| s.grow = 1.)
        .on(|o| o.keys = keys)
        .said(|s| (s.label, s.off) = (self.name(n, i).trim_end_matches(['.', '…']).to_string(), off));
        if !off {
            let (n, at) = (n.clone(), i.at.clone());
            self.hand(&id, move |ui, e| searched(ui, &n, &at, e));
        }
        let search = View::across(format!("{id}.line"), 8., vec![self.glyph(format!("{id}.i"), "search", Some(&self.look.ink2)), field])
            .style(|st| {
                st.min_h = Some(Len::Pt(s.field.max(s.row)));
                st.pad = [0., s.inset, 0., s.inset];
            })
            .edge(2, Weight::Hair);
        let inner = In { off, ..i.framed() };
        let mut rows = vec![];
        for (k, e) in lines.iter().enumerate() {
            let mut v = self.option(e, &inner, Drawn { lit: now == Some(k), ..Drawn::default() });
            v.on.shortcut = e.keys.clone();
            rows.push(v);
            if !off && !e.choice.off {
                let (n, e) = (n.clone(), e.clone());
                self.on_press(&e.id.clone(), move |ui| run(ui, &n, &e, e.choice.value.clone(), e.choice.value.clone()));
            }
        }
        let count = rows.len();
        let mut rows = self.with_heads(&lines, rows);
        if rows.is_empty() {
            rows.push(self.none(n, &id, i));
        }
        let mut under = View::down(&list, 0., rows).said(|s| s.role = Some(Role::ListBox));
        if count > LONG {
            under = self.scrolled(&format!("{id}.scroll"), under, Axis::Down, false).style(|st| st.max_h = Some(Len::Pt(s.row * LONG as f32)));
        }
        let v = View::down(format!("{id}.all"), 0., vec![search, under]);
        Some(self.housed(i, v))
    }

    // ---------------------------------------------------------------- a message with people in it

    /// A message to write. A word that starts with the trigger opens who it may be, and picking one finishes it.
    pub fn mention(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let (s, id, off) = (self.sizes(), self.id(n, i), self.off(n, i));
        let pop = format!("{id}.pop");
        let words = text(&self.first(n, i)).into_owned();
        let lines = if self.ui.held(&pop).open { called(self.ui, n, &i.at, upto(self.ui, &id, &words).0).map(|c| c.lines).unwrap_or_default() } else { vec![] };
        let now = lit(self.ui, &pop, &lines, true);
        let caret = number(&self.ui.held(&format!("{id}.caret")).value).map(|k| k as u32);
        let least = self.num(n, "rows", i).filter(|r| *r >= 1.).map_or(3, |r| r.min(20.) as u16);
        let asks = format!("Type {} to mention someone…", trigger_of(self.ui, n, &i.at));
        let mut field = self.typed_in(n, i, words, (least, 0), &asks);
        {
            let own = own(&mut field, &id);
            own.on.keys = if lines.is_empty() { vec![] } else { names(&["ArrowDown", "ArrowUp", "Enter", "Tab"]) };
            if let Part::Field(f) = &mut own.part {
                (f.tells, f.caret) = (true, caret);
            }
        }
        let (kn, at) = (n.clone(), i.at.clone());
        let take = move |ui: &mut Ui, e: &Entry| {
            back(ui, &at.name(&kn.key));
            call(ui, &kn, &at, e);
        };
        let rows = self.offered(i, &pop, &lines, &[], now, take);
        if !off {
            let (n, at, id) = (n.clone(), i.at.clone(), id.clone());
            let caret = format!("{id}.caret");
            self.hand(&id.clone(), move |ui, e| match e {
                Event::Caret { at } => {
                    let h = ui.gathered(&caret);
                    (h.open, h.n) = (true, f64::from(*at));
                    if ui.held(&pop).open {
                        ui.touch();
                    }
                }
                Event::Change { value } => {
                    ui.typed(&id, &text(value));
                    ui.put(&n, &at, value.clone());
                    // Told with no word of its caret, it's after what was typed.
                    let h = ui.gathered(&caret);
                    if !std::mem::take(&mut h.open) {
                        h.n = text(value).chars().count() as f64;
                    }
                    h.value = Value::Null;
                    let h = ui.hold(&pop);
                    (h.open, h.at) = (true, None);
                }
                Event::Key { key } => {
                    let words = text(&ui.value(&n, &at)).into_owned();
                    let Some(c) = called(ui, &n, &at, upto(ui, &id, &words).0) else { return };
                    let now = lit(ui, &pop, &c.lines, true);
                    match (key.as_str(), now) {
                        ("Enter" | "Tab", Some(k)) => call(ui, &n, &at, &c.lines[k]),
                        _ => light(ui, &pop, &c.lines, now, key),
                    }
                }
                _ => {}
            });
        }
        let v = self.dropped(n, i, field, rows);
        let label = self.label(n, i);
        let mut kids = vec![];
        if !label.is_empty() {
            kids.push(self.words(format!("{id}.label"), label, s.body, Some(&self.look.ink2)));
        }
        kids.push(v);
        let v = View::down(format!("{id}.line"), 4., kids);
        let v = if i.alone() { v.style(|st| st.pad = [4., s.inset, 6., s.inset]).edge(2, Weight::Hair) } else { v };
        Some(self.noted(n, i, v))
    }
}

// ---------------------------------------------------------------- what a list does

fn stops(all: &[Entry], held: &[Value]) -> Vec<Stop> {
    all.iter().map(|e| Stop { id: e.id.clone(), label: e.choice.label.clone(), off: e.choice.off, picked: among(held, &e.choice.value) }).collect()
}

fn flip(ui: &mut Ui, n: &Rc<Node>, at: &At, v: &Value) {
    let order: Vec<Value> = entries(ui, n, at).into_iter().map(|e| e.choice.value).collect();
    let next = turned(&chosen(ui, n, at, true), &order, v);
    elect(ui, n, at, next);
}

/// A key at a list in place.
fn listed(ui: &mut Ui, n: &Rc<Node>, at: &At, list: &str, many: bool, key: &str) {
    let all = entries(ui, n, at);
    let held = chosen(ui, n, at, many);
    if key == "mod+a" {
        // Every one that can be, or none when they all are.
        let can: Vec<Value> = all.iter().filter(|e| !e.choice.off).map(|e| e.choice.value.clone()).collect();
        let every = can.iter().all(|v| among(&held, v));
        let next = all.iter().map(|e| &e.choice.value).filter(|v| if among(&can, v) { !every } else { among(&held, v) }).cloned().collect();
        return choose(ui, n, at, Value::Array(next));
    }
    let stops = stops(&all, &held);
    let now = stop(ui, list, &stops);
    let off: Vec<bool> = stops.iter().map(|s| s.off).collect();
    let Some(to) = stepped(&off, now, key, true).or_else(|| lettered(ui, list, &stops, now, key)) else { return };
    go(ui, list, &stops[to].id);
    // Not when picking asks the agent first: going through a list isn't asking.
    let v = &all[to].choice.value;
    if !many && !n.before() && !all[to].node.as_ref().is_some_and(|k| k.before()) && !among(&held, v) {
        elect(ui, n, at, v.clone());
    }
}

/// What happens to a palette's search.
fn searched(ui: &mut Ui, n: &Rc<Node>, at: &At, e: &Event) {
    let id = at.name(&n.key);
    let list = format!("{id}.list");
    match e {
        Event::Change { value } => {
            ui.typed(&id, &text(value));
            ui.put(n, at, value.clone());
            ui.hold(&list).at = None;
        }
        Event::Key { key } if key == "Escape" => ui.put(n, at, Value::String(String::new())),
        Event::Key { key } => {
            let lines = nearest(entries(ui, n, at), &text(&ui.value(n, at)));
            let now = lit(ui, &list, &lines, true);
            light(ui, &list, &lines, now, key);
        }
        Event::Commit { value } => {
            let lines = nearest(entries(ui, n, at), &text(value));
            if let Some(k) = lit(ui, &list, &lines, true) {
                let v = lines[k].choice.value.clone();
                run(ui, n, &lines[k], v.clone(), v);
            }
        }
        _ => {}
    }
}

/// The keyboard goes back to a field one of whose lines was pressed. That isn't someone coming to it.
fn back(ui: &mut Ui, id: &str) {
    if !ui.env.phone() {
        ui.hold(&format!("{id}.pop")).n = 1.;
        ui.effect(Effect::Focus { view: id.into() });
    }
}

/// What words may turn out to be; nothing once they're just that.
fn suggestions(ui: &Ui, n: &Node, at: &At, words: &str) -> Vec<Entry> {
    let found = holding(entries(ui, n, at), words);
    if matches!(found.as_slice(), [one] if one.choice.label == words) { vec![] } else { found }
}

/// What a list's empty field says: another can be added, or one found.
fn finds(many: bool) -> &'static str {
    if many { "Add…" } else { "Search…" }
}

/// A creatable list's choices, with those made here and any it holds that nothing else names.
fn kept(ui: &Ui, n: &Node, at: &At, many: bool) -> Vec<Entry> {
    let id = at.name(&n.key);
    let mut all = entries(ui, n, at);
    let made = ui.held(&format!("{id}.made")).value.as_array().cloned().unwrap_or_default();
    for v in made.into_iter().chain(chosen(ui, n, at, many)) {
        if !all.iter().any(|e| same(&e.choice.value, &v)) {
            all.push(Entry::of(&id, at, row_option(&v)));
        }
    }
    all
}

/// Those that hold what's typed, and a last line that makes one of it.
fn findable(ui: &Ui, n: &Node, at: &At, many: bool, typed: &str) -> Vec<Entry> {
    let words = typed.trim();
    let all = kept(ui, n, at, many);
    let known = words.is_empty() || all.iter().any(|e| plain(&e.choice.label) == plain(words));
    let mut out = holding(all, words);
    if !known {
        let choice = Choice { value: Value::String(words.into()), label: format!("Create “{words}”"), icon: "plus".into(), ..Choice::default() };
        out.push(Entry { id: format!("{}.new", at.name(&n.key)), ..Entry::of("", at, choice) });
    }
    out
}

/// Takes a line of a creatable list, making it one of its choices first when it's new.
fn make(ui: &mut Ui, n: &Rc<Node>, at: &At, many: bool, e: &Entry) {
    let id = at.name(&n.key);
    let pop = format!("{id}.pop");
    let v = e.choice.value.clone();
    let held = chosen(ui, n, at, many);
    let next = if many {
        let mut order: Vec<Value> = kept(ui, n, at, many).into_iter().map(|e| e.choice.value).collect();
        if !among(&order, &v) {
            order.push(v.clone());
        }
        let h = ui.hold(&pop);
        (h.at, h.value) = (None, Value::String(String::new()));
        turned(&held, &order, &v)
    } else {
        shut(ui, &pop);
        if among(&held, &v) {
            return;
        }
        v.clone()
    };
    if e.id != format!("{id}.new") {
        return choose(ui, n, at, next);
    }
    let made = format!("{id}.made");
    let keep = move |ui: &mut Ui| match &mut ui.hold(&made).value {
        Value::Array(a) => a.push(v.clone()),
        none => *none = Value::Array(vec![v.clone()]),
    };
    if n.before() {
        let (k, a, value) = (n.clone(), at.clone(), next.clone());
        let then = when_done(move |ui, _| {
            keep(ui);
            ui.put(&k, &a, next.clone());
        });
        return ui.fire(n, at, Press { value, then: Some(then), ..Press::default() });
    }
    keep(ui);
    choose(ui, n, at, next);
}

/// Takes one of several out.
fn drop_one(ui: &mut Ui, n: &Rc<Node>, at: &At, v: &Value) {
    let left = chosen(ui, n, at, true).into_iter().filter(|h| !same(h, v)).collect();
    choose(ui, n, at, Value::Array(left));
}

/// What happens to a creatable list's field.
fn making(ui: &mut Ui, n: &Rc<Node>, at: &At, many: bool, e: &Event) {
    let id = at.name(&n.key);
    let pop = format!("{id}.pop");
    let asked = |ui: &Ui| ui.held(&pop).value.as_str().unwrap_or_default().to_string();
    match e {
        Event::Focus { on: true } => {
            let h = ui.hold(&pop);
            if std::mem::take(&mut h.n) == 0. {
                h.open = true;
            }
        }
        Event::Change { value } => {
            let words = text(value);
            ui.typed(&id, &words);
            let h = ui.hold(&pop);
            (h.open, h.at, h.value) = (true, None, Value::String(words.to_string()));
            // Emptied, a single one is let go of.
            if words.is_empty() && !many && !chosen(ui, n, at, false).is_empty() {
                choose(ui, n, at, Value::String(String::new()));
            }
        }
        Event::Commit { value } if ui.held(&pop).open => {
            // The words as they were sent: the last letter may not have been told yet.
            let typed = !ui.held(&pop).value.is_null();
            let words = if typed { text(value).into_owned() } else { String::new() };
            let lines = findable(ui, n, at, many, &words);
            match lit(ui, &pop, &lines, !words.trim().is_empty()) {
                Some(k) => make(ui, n, at, many, &lines[k]),
                None => shut(ui, &pop),
            }
        }
        Event::Key { key } if key == "Backspace" => {
            if let Some(last) = chosen(ui, n, at, true).last() {
                drop_one(ui, n, at, last);
            }
        }
        Event::Key { key } => {
            ui.hold(&pop).open = true;
            let words = asked(ui);
            let lines = findable(ui, n, at, many, &words);
            let now = lit(ui, &pop, &lines, !words.trim().is_empty());
            light(ui, &pop, &lines, now, key);
        }
        _ => {}
    }
}

/// Someone being named in a message: by which trigger, where their name starts, and who they may be.
struct Called {
    trigger: String,
    from: usize,
    lines: Vec<Entry>,
}

/// A message's words up to its caret, and those after it.
fn upto<'w>(ui: &Ui, id: &str, words: &'w str) -> (&'w str, &'w str) {
    let at = ui.held(&format!("{id}.caret")).n as usize;
    words.split_at(words.char_indices().nth(at).map_or(words.len(), |(byte, _)| byte))
}

/// What names someone in a message: `trigger:`, else "@".
fn trigger_of(ui: &Ui, n: &Node, at: &At) -> String {
    Some(ui.store.said(n, "trigger", at)).filter(|t| !t.is_empty()).unwrap_or_else(|| "@".into())
}

/// Everyone a message may name: its rows, said as its item says them, and what each section holds beside them.
/// A section never says a row.
fn nameable(ui: &Ui, n: &Node, at: &At) -> Vec<Entry> {
    if n.bind.is_none() {
        return entries(ui, n, at);
    }
    let (mut rows, mut said) = (n.clone(), n.clone());
    rows.kids.retain(|k| k.kind != "section");
    said.kids.retain(|k| k.kind == "section");
    said.bind = None;
    said.options.clear();
    said.props.retain(|k, _| k.as_str() != "options");
    let mut all = entries(ui, &rows, at);
    all.iter_mut().for_each(|e| e.choice.group.clear());
    all.extend(entries(ui, &said, at));
    all
}

/// Who the last of these words may name. A section's name is a trigger of its own; "/" only starts one.
fn called(ui: &Ui, n: &Node, at: &At, words: &str) -> Option<Called> {
    let mut from = words.rfind(char::is_whitespace).map_or(0, |k| k + words[k..].chars().next().map_or(1, char::len_utf8));
    from += words[from..].len() - words[from..].trim_start_matches(['(', '[', '{', '"', '\'']).len();
    let word = &words[from..];
    let own = trigger_of(ui, n, at);
    let all = nameable(ui, n, at);
    let mut triggers = vec![own.clone()];
    triggers.extend(all.iter().map(|e| e.choice.group.trim().to_string()).filter(|g| !g.is_empty()));
    let trigger = triggers.into_iter().find(|t| word.starts_with(t.as_str()) && (t != "/" || from == 0))?;
    let asked = &word[trigger.len()..];
    if !asked.chars().all(|c| c.is_alphanumeric() || "_-.".contains(c)) {
        return None;
    }
    let mine = |e: &Entry| if e.choice.group.is_empty() { trigger == own } else { e.choice.group.trim() == trigger };
    let mut lines = holding(all.into_iter().filter(mine).collect(), asked);
    lines.iter_mut().for_each(|e| e.choice.group.clear());
    lines.truncate(8);
    (!lines.is_empty()).then_some(Called { trigger, from, lines })
}

/// Finishes the word with who was picked, and tells their action and the message's.
fn call(ui: &mut Ui, n: &Rc<Node>, at: &At, e: &Entry) {
    let words = text(&ui.value(n, at)).into_owned();
    let id = at.name(&n.key);
    let (before, after) = upto(ui, &id, &words);
    let Some(c) = called(ui, n, at, before) else { return };
    shut(ui, &format!("{id}.pop"));
    let named = format!("{}{}{} ", &before[..c.from], c.trigger, e.choice.label);
    let caret = named.chars().count();
    ui.put(n, at, Value::String(format!("{named}{}", after.strip_prefix(' ').unwrap_or(after))));
    let h = ui.hold(&format!("{id}.caret"));
    (h.n, h.value) = (caret as f64, if after.is_empty() { Value::Null } else { num(caret as f64) });
    let who: Obj = [("value", e.choice.value.clone()), ("label", Value::String(e.choice.label.clone())), ("trigger", Value::String(c.trigger))].into_iter().map(|(k, v)| (k.to_string(), v)).collect();
    run(ui, n, e, e.choice.value.clone(), Value::Object(who));
}

// ---------------------------------------------------------------- lines in lines

/// A line of a tree, with those in it.
#[derive(Clone)]
struct Leaf {
    /// Its line's name.
    id: String,
    /// What it's known by while it moves: its element's key, or its value.
    key: String,
    value: Value,
    label: String,
    sub: String,
    icon: String,
    tone: String,
    off: bool,
    /// It starts open.
    open: bool,
    /// It holds others, or could.
    branch: bool,
    kids: Vec<Leaf>,
    /// The element that says it, and where that reads from.
    node: Option<Rc<Node>>,
    at: At,
    row: Value,
    /// Where it is in what the tree is written from: its place among each level's.
    path: Vec<usize>,
}

impl Leaf {
    fn each<'a>(&'a self, f: &mut impl FnMut(&'a Leaf)) {
        f(self);
        self.kids.iter().for_each(|k| k.each(f));
    }

    /// The lines at the bottom of it, which are what's checked: itself, when nothing's in it.
    fn ends(&self) -> Vec<&Leaf> {
        if self.kids.is_empty() { vec![self] } else { self.kids.iter().flat_map(Leaf::ends).collect() }
    }

    /// The same, but not those that are off, nor what's in them.
    fn free(&self) -> Vec<&Leaf> {
        if self.kids.is_empty() { vec![self] } else { self.kids.iter().filter(|k| !k.off).flat_map(Leaf::free).collect() }
    }
}

fn every(all: &[Leaf]) -> Vec<&Leaf> {
    let mut out = vec![];
    all.iter().for_each(|l| l.each(&mut |l| out.push(l)));
    out
}

fn by_key<'a>(all: &'a [Leaf], key: &str) -> Option<&'a Leaf> {
    every(all).into_iter().find(|l| l.key == key)
}

/// Rows as lines, each said by the same element at every level when there's one, those among their `children` in them.
fn of_rows(ui: &Ui, n: &Node, rows: Vec<Offer>, over: &[usize]) -> Vec<Leaf> {
    let one = |o: Offer| {
        let row = ui.store.row(&o.at).clone();
        let path = [over, &[o.at.index()]].concat();
        let opens = o.node.as_ref().filter(|k| k.prop("open").is_some() || k.options.iter().any(|w| w == "open"));
        Leaf {
            id: String::new(),
            key: o.opt.name(),
            sub: o.opt.sub,
            value: o.opt.value,
            label: o.opt.label,
            icon: o.opt.icon,
            tone: field(&row, "tone"),
            off: o.opt.off || o.node.as_ref().is_some_and(|k| flag(ui, k, "disabled", &o.at)),
            open: opens.map_or_else(|| row.get("open").is_some_and(truthy), |k| flag(ui, k, "open", &o.at)),
            branch: row.get("children").is_some_and(Value::is_array),
            kids: of_rows(ui, n, ui.store.offers_in(n, &o.at, "children"), &path),
            node: o.node,
            at: o.at,
            row,
            path,
        }
    };
    rows.into_iter().map(one).collect()
}

fn of_node(ui: &Ui, n: &Rc<Node>, at: &At, path: Vec<usize>) -> Leaf {
    let label = ui.store.label(n, at);
    let given = ui.store.prop(n, "value", at).into_owned();
    let kids = inside(&n.kids);
    Leaf {
        id: at.name(&n.key),
        key: n.key.clone(),
        value: if given.is_null() { Value::String(label.clone()) } else { given },
        label,
        sub: ui.store.second(n, at),
        icon: ui.store.said(n, "icon", at),
        tone: String::new(),
        off: flag(ui, n, "disabled", at),
        open: flag(ui, n, "open", at),
        branch: !kids.is_empty(),
        kids: kids.into_iter().enumerate().map(|(k, n)| of_node(ui, &n, at, [path.as_slice(), &[k]].concat())).collect(),
        node: Some(n.clone()),
        at: at.clone(),
        row: Value::Null,
        path,
    }
}

/// The elements that are lines of a tree.
fn inside(kids: &[Rc<Node>]) -> Vec<Rc<Node>> {
    kids.iter().filter(|k| matches!(k.kind.as_str(), "item" | "section") || (k.text.is_some() && k.kind != "data")).cloned().collect()
}

/// A tree's lines: its rows with their `children`, or its nested items, where they were moved to. A name said
/// twice is told apart by what it's in ("src/index.ts").
fn leaves(ui: &Ui, n: &Node, at: &At) -> Vec<Leaf> {
    let mut all: Vec<Leaf> = if n.bind.is_some() {
        of_rows(ui, n, ui.store.offers(n, at), &[])
    } else {
        let own = inside(&n.kids).iter().enumerate().map(|(k, n)| of_node(ui, n, at, vec![k])).collect();
        moved_to(own, &ui.held(&format!("{}.shape", at.name(&n.key))).value)
    };
    let mut seen: HashMap<String, usize> = HashMap::new();
    for l in every(&all) {
        *seen.entry(text(&l.value).into_owned()).or_default() += 1;
    }
    apart(&mut all, "", &seen);
    if n.bind.is_some() {
        rekey(&mut all, &at.name(&n.key), &mut HashSet::new());
    }
    all
}

fn apart(all: &mut [Leaf], over: &str, seen: &HashMap<String, usize>) {
    for l in all {
        let path = if over.is_empty() { l.label.clone() } else { format!("{over}/{}", l.label) };
        if l.value.as_str() == Some(&l.label) && seen.get(&l.label).is_some_and(|c| *c > 1) {
            l.value = Value::String(path.clone());
        }
        apart(&mut l.kids, &path, seen);
    }
}

/// A row is known by its value, once, and its line is named by that: it keeps its name wherever it's moved.
fn rekey(all: &mut [Leaf], tree: &str, taken: &mut HashSet<String>) {
    for l in all {
        l.key = text(&l.value).into_owned();
        while !taken.insert(l.key.clone()) {
            l.key.push('~');
        }
        l.id = format!("{tree}/{}", l.key);
        rekey(&mut l.kids, tree, taken);
    }
}

/// Lines in the shape someone left them in: `[{key, children}]`. When there are new ones, in their own.
fn moved_to(own: Vec<Leaf>, shape: &Value) -> Vec<Leaf> {
    fn count(shape: &Value) -> usize {
        shape.as_array().into_iter().flatten().map(|s| 1 + count(&s["children"])).sum()
    }
    fn build(shape: &Value, path: &[usize], from: &HashMap<&str, &Leaf>) -> Vec<Leaf> {
        let one = |(k, s): (usize, &Value)| {
            let path = [path, &[k]].concat();
            let l = *from.get(s["key"].as_str()?)?;
            let kids = build(&s["children"], &path, from);
            Some(Leaf { branch: l.branch || !kids.is_empty(), kids, path, ..l.clone() })
        };
        shape.as_array().into_iter().flatten().enumerate().filter_map(one).collect()
    }
    let from: HashMap<&str, &Leaf> = every(&own).into_iter().map(|l| (l.key.as_str(), l)).collect();
    let out = build(shape, &[], &from);
    if every(&out).len() == from.len() && count(shape) == from.len() { out } else { own }
}

fn shape(all: &[Leaf]) -> Value {
    Value::Array(all.iter().map(|l| serde_json::json!({ "key": l.key, "children": shape(&l.kids) })).collect())
}

fn is_open(ui: &Ui, tree: &str, l: &Leaf, all: bool) -> bool {
    l.branch && ui.held(&format!("{tree}.open")).value.get(&l.key).map_or(all || l.open, truthy)
}

fn set_open(ui: &mut Ui, tree: &str, key: &str, on: bool) {
    let h = ui.hold(&format!("{tree}.open"));
    if !h.value.is_object() {
        h.value = Value::Object(Obj::new());
    }
    h.value[key] = Value::Bool(on);
}

/// The lines in sight, each with how deep it is.
fn in_sight<'a>(ui: &Ui, tree: &str, all: &'a [Leaf], every: bool) -> Vec<(&'a Leaf, usize)> {
    fn down<'a>(ui: &Ui, tree: &str, all: &'a [Leaf], every: bool, deep: usize, out: &mut Vec<(&'a Leaf, usize)>) {
        for l in all {
            out.push((l, deep));
            if is_open(ui, tree, l, every) {
                down(ui, tree, &l.kids, every, deep + 1, out);
            }
        }
    }
    let mut out = vec![];
    down(ui, tree, all, every, 0, &mut out);
    out
}

fn leaf_stops(seen: &[(&Leaf, usize)], held: &[Value]) -> Vec<Stop> {
    seen.iter().map(|(l, _)| Stop { id: l.id.clone(), label: l.label.clone(), off: l.off, picked: among(held, &l.value) }).collect()
}

/// A key at a tree: up and down its lines, right into one and left out of it, a letter to the next by that name.
fn walk(ui: &mut Ui, tree: &str, all: &[Leaf], every: bool, held: &[Value], key: &str) {
    let seen = in_sight(ui, tree, all, every);
    let stops = leaf_stops(&seen, held);
    let Some(now) = stop(ui, tree, &stops) else { return };
    let (l, deep) = seen[now];
    let open = is_open(ui, tree, l, every);
    let to = match key {
        "ArrowRight" if l.branch && !open => return set_open(ui, tree, &l.key, true),
        "ArrowRight" => seen.get(now + 1).filter(|(_, d)| open && *d > deep).map(|_| now + 1),
        "ArrowLeft" if open => return set_open(ui, tree, &l.key, false),
        "ArrowLeft" => seen[..now].iter().rposition(|(_, d)| *d < deep),
        _ => {
            let off: Vec<bool> = stops.iter().map(|s| s.off).collect();
            stepped(&off, Some(now), key, false).or_else(|| lettered(ui, tree, &stops, Some(now), key))
        }
    };
    if let Some(to) = to.filter(|to| *to != now) {
        go(ui, tree, &stops[to].id);
    }
}

/// Whether a line of a tree with boxes is checked: all that's at the bottom of it, or some.
fn checked(l: &Leaf, on: &HashSet<&str>) -> (bool, bool) {
    let ends = l.ends();
    let count = ends.iter().filter(|e| on.contains(e.key.as_str())).count();
    (count == ends.len(), count > 0 && count < ends.len())
}

/// What's checked at the bottom of a tree, from the values it holds: a branch's is all that's in it.
fn checks<'a>(all: &'a [Leaf], held: &[Value]) -> HashSet<&'a str> {
    every(all).into_iter().filter(|l| among(held, &l.value)).flat_map(Leaf::ends).map(|l| l.key.as_str()).collect()
}

/// Checks a line and all that's in it, or none of it once they all are.
fn check_all(ui: &mut Ui, n: &Rc<Node>, at: &At, key: &str) {
    let all = leaves(ui, n, at);
    let Some(l) = by_key(&all, key).filter(|l| !l.off) else { return };
    let mut on = checks(&all, &chosen(ui, n, at, true));
    let under = l.free();
    let every_one = under.iter().all(|l| on.contains(l.key.as_str()));
    for l in under {
        if every_one {
            on.remove(l.key.as_str());
        } else {
            on.insert(&l.key);
        }
    }
    let next = every(&all).into_iter().filter(|l| l.kids.is_empty() && on.contains(l.key.as_str())).map(|l| l.value.clone()).collect();
    choose(ui, n, at, Value::Array(next));
}

/// Moves a line of a tree before the one now at `index` in what it goes into (as that is without it): its rows
/// change, or the shape its items are kept in. Its action hears what moved, into what, and where.
fn shift(ui: &mut Ui, n: &Rc<Node>, at: &At, key: &str, into: Option<&str>, index: usize) {
    let tree = at.name(&n.key);
    let all = leaves(ui, n, at);
    let Some(l) = by_key(&all, key) else { return };
    let over = into.and_then(|k| by_key(&all, k));
    let mut to = over.map(|o| o.path.clone()).unwrap_or_default();
    if to.starts_with(&l.path) || into.is_some() != over.is_some() {
        return;
    }
    let beside: Vec<&Leaf> = over.map_or(all.as_slice(), |o| &o.kids).iter().filter(|k| k.key != key).collect();
    let index = index.min(beside.len());
    to.push(match (beside.get(index), beside.last()) {
        (Some(before), _) => before.path[to.len()],
        (None, Some(last)) => last.path[to.len()] + 1,
        _ => 0,
    });
    let from = l.path.clone();
    // Where that is once it's been taken out.
    let d = from.len() - 1;
    if to.len() > d && to[..d] == from[..d] && to[d] > from[d] {
        to[d] -= 1;
    }
    if to == from {
        return;
    }
    let value = serde_json::json!({ "moved": l.value, "parent": over.map(|o| &o.value), "index": index });
    let mut rows = match &n.bind {
        Some(name) => ui.store.read(name).into_owned(),
        None => shape(&all),
    };
    let taken = level(&mut rows, &from[..d]).filter(|a| from[d] < a.len()).map(|a| a.remove(from[d]));
    let Some((taken, list)) = taken.zip(level(&mut rows, &to[..to.len() - 1])) else { return };
    list.insert(to[to.len() - 1].min(list.len()), taken);
    let (bind, key, into, line) = (n.bind.clone(), format!("{tree}.shape"), over.map(|o| o.key.clone()), l.id.clone());
    let write = move |ui: &mut Ui| {
        match &bind {
            Some(name) => ui.set(name, rows.clone()),
            None => ui.hold(&key).value = rows.clone(),
        }
        if let Some(into) = &into {
            set_open(ui, &tree, into, true);
        }
        go(ui, &tree, &line);
    };
    if n.before() {
        return ui.fire(n, at, Press { value, then: Some(when_done(move |ui, _| write(ui))), ..Press::default() });
    }
    write(ui);
    ui.fire(n, at, Press { value, ..Press::default() });
}

/// A level of nested rows, by the way down to it.
fn level<'a>(rows: &'a mut Value, path: &[usize]) -> Option<&'a mut Vec<Value>> {
    let Some((k, rest)) = path.split_first() else { return rows.as_array_mut() };
    let row = rows.as_array_mut()?.get_mut(*k)?.as_object_mut()?;
    level(row.entry("children").or_insert_with(|| Value::Array(vec![])), rest)
}

/// Moves a line by the keys: up and down among those beside it, right into the one before it, left out of what
/// it's in.
fn nudge(ui: &mut Ui, n: &Rc<Node>, at: &At, key: &str) {
    let tree = at.name(&n.key);
    let all = leaves(ui, n, at);
    let every_open = flag(ui, n, "open", at);
    let seen = in_sight(ui, &tree, &all, every_open);
    let Some(now) = stop(ui, &tree, &leaf_stops(&seen, &chosen(ui, n, at, true))) else { return };
    let l = seen[now].0;
    let over = every(&all).into_iter().find(|o| o.kids.iter().any(|k| k.key == l.key));
    let beside = over.map_or(all.as_slice(), |o| &o.kids);
    let place = beside.iter().position(|k| k.key == l.key).unwrap_or(0);
    let into = over.map(|o| o.key.as_str());
    match key {
        "alt+ArrowUp" if place > 0 => shift(ui, n, at, &l.key, into, place - 1),
        "alt+ArrowDown" => shift(ui, n, at, &l.key, into, place + 1),
        "alt+ArrowRight" if place > 0 => shift(ui, n, at, &l.key, Some(&beside[place - 1].key), usize::MAX),
        "alt+ArrowLeft" => {
            let Some(o) = over else { return };
            let above = every(&all).into_iter().find(|a| a.kids.iter().any(|k| k.key == o.key));
            let beside = above.map_or(all.as_slice(), |a| &a.kids);
            let place = beside.iter().position(|k| k.key == o.key).unwrap_or(0);
            shift(ui, n, at, &l.key, above.map(|a| a.key.as_str()), place + 1);
        }
        _ => {}
    }
}

/// What a tree is drawn with.
struct Grown {
    id: String,
    checks: bool,
    many: bool,
    sorts: bool,
    /// Every branch starts open.
    open: bool,
    off: bool,
    held: Vec<Value>,
    on: HashSet<String>,
    /// The line Tab stops at.
    stop: String,
    /// Some line opens: the rest keep room for its chevron.
    opens: bool,
}

impl Cx<'_> {
    // ---------------------------------------------------------------- a tree

    /// Lines in lines, opened and shut: one picked, or several, or a box each whose value is what's checked at the
    /// bottom. `+sortable` moves them, into one another too.
    pub fn tree(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let all = leaves(self.ui, n, &i.at);
        let (checks_, many, open) = (self.on(n, "checks", i), self.on(n, "multiple", i), self.on(n, "open", i));
        let held = chosen(self.ui, n, &i.at, checks_ || many);
        let stops = leaf_stops(&in_sight(self.ui, &id, &all, open), &held);
        let g = Grown {
            stop: stop(self.ui, &id, &stops).map(|k| stops[k].id.clone()).unwrap_or_default(),
            opens: all.iter().any(|l| l.branch),
            on: checks(&all, &held).into_iter().map(str::to_string).collect(),
            sorts: n.has("sortable"),
            off: self.off(n, i),
            checks: checks_,
            many,
            open,
            held,
            id,
        };
        let mut kids: Vec<View> = all.iter().map(|l| self.leaf(n, i, l, 0, &g)).collect();
        if kids.is_empty() {
            kids.push(self.none(n, &g.id, i));
        }
        let mut v = View::down(&g.id, 0., kids);
        v.said = Said { role: Some(Role::Tree), label: self.name(n, i), off: g.off, ..Said::default() };
        self.takes(n, i, &mut v, None, &g);
        if !g.off {
            v.on.letters = true;
            v.on.keys = names(&["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"]);
            if g.checks {
                v.on.keys.push(" ".into());
            }
            if g.sorts {
                v.on.keys.extend(names(&["alt+ArrowUp", "alt+ArrowDown", "alt+ArrowLeft", "alt+ArrowRight"]));
            }
            let (n, at, id) = (n.clone(), i.at.clone(), g.id.clone());
            let several = checks_ || many;
            self.hand(&g.id, move |ui, e| {
                let Event::Key { key } = e else { return };
                if key.starts_with("alt+") {
                    return nudge(ui, &n, &at, key);
                }
                let (all, held) = (leaves(ui, &n, &at), chosen(ui, &n, &at, several));
                if key == " " {
                    let seen = in_sight(ui, &id, &all, open);
                    if let Some(k) = stop(ui, &id, &leaf_stops(&seen, &held)) {
                        check_all(ui, &n, &at, &seen[k].0.key);
                    }
                    return;
                }
                walk(ui, &id, &all, open, &held, key);
            });
        }
        Some(self.headed(n, i, v))
    }

    /// Makes lines something others can be dropped among.
    fn takes(&mut self, n: &Rc<Node>, i: &In, v: &mut View, into: Option<&str>, g: &Grown) {
        if !g.sorts || g.off {
            return;
        }
        v.on.sort = Some(Sort { axis: Axis::Down, group: g.id.clone(), nest: true });
        let (n, at, into) = (n.clone(), i.at.clone(), into.map(str::to_string));
        self.hand(&v.id, move |ui, e| {
            match e {
                Event::Moved { item, index, .. } => shift(ui, &n, &at, item, into.as_deref(), *index),
                Event::Into { item, into, .. } => shift(ui, &n, &at, item, Some(into), usize::MAX),
                _ => {}
            }
        });
    }

    /// A line of a tree, and while it's open those in it.
    fn leaf(&mut self, n: &Rc<Node>, i: &In, l: &Leaf, deep: usize, g: &Grown) -> View {
        let (s, id) = (self.sizes(), &l.id);
        let open = is_open(self.ui, &g.id, l, g.open);
        let mut kids = vec![self.leaf_line(n, i, l, deep, open, g)];
        if open {
            let lines = l.kids.iter().map(|k| self.leaf(n, i, k, deep + 1, g)).collect();
            // Opened with nothing in it, it's still somewhere to drop one.
            let mut under = View::down(format!("{id}.in"), 0., lines).style(|st| st.min_h = Some(Len::Pt(if g.sorts { s.row } else { 0. })));
            self.takes(n, i, &mut under, Some(&l.key), g);
            kids.push(under);
        }
        let mut v = View::down(format!("{id}.all"), 0., kids);
        if g.sorts && !g.off {
            v.on.item = l.key.clone();
        }
        v
    }

    fn leaf_line(&mut self, n: &Rc<Node>, i: &In, l: &Leaf, deep: usize, open: bool, g: &Grown) -> View {
        let (s, look, id) = (self.sizes(), self.look(), l.id.clone());
        let off = g.off || l.off;
        let (on, some) = if g.checks { checked(l, &g.on.iter().map(String::as_str).collect()) } else { (among(&g.held, &l.value), false) };
        let inner = In { at: l.at.clone(), picked: on, held: true, off, ..i.framed() };
        let t = self.styled_line(l.node.as_ref(), &l.tone, &inner);
        let mut kids = vec![];
        if g.opens || deep > 0 {
            kids.push(self.list_opener(&id, l.branch.then_some(open)));
        }
        if g.checks {
            kids.push(self.ticked(&id, on, some, off));
        }
        if !l.icon.is_empty() {
            kids.push(self.glyph(format!("{id}.i"), &l.icon, Some(&look.ink2)));
        }
        kids.extend(self.named(&id, &l.label, &l.sub, &t));
        // What a row's element holds is at its line's end; a written one's are the lines in it.
        if let Some(k) = l.node.as_ref().filter(|_| n.bind.is_some()) {
            kids.extend(self.each(&k.kids, &inner.line()));
        }
        let wash = on && !g.checks;
        let mut v = View::across(&id, 6., kids).style(|st| {
            st.min_h = Some(Len::Pt(s.row));
            st.pad = [0., s.inset, 0., s.inset + deep as f32 * (s.glyph + 6.)];
            st.paint.bg = wash.then(|| look.hover.clone());
        });
        v.on.press = !off;
        v.on.focus = Some(if g.stop == id { Focus::Tab } else { Focus::Quiet });
        v.said = Said {
            role: Some(Role::TreeItem),
            open: l.branch.then_some(open),
            level: Some((deep + 1).min(255) as u8),
            picked: (!g.checks).then_some(on),
            checked: g.checks.then_some(on),
            value: if some { "Some".into() } else { String::new() },
            off,
            ..Said::default()
        };
        if let Some(k) = &l.node {
            self.finish(k, &inner, &t, &mut v);
        }
        if !off {
            self.leaf_hands(n, i, l, open, g);
        }
        v
    }

    fn leaf_hands(&mut self, n: &Rc<Node>, i: &In, l: &Leaf, open: bool, g: &Grown) {
        let id = l.id.clone();
        self.follows(&g.id, &id);
        if l.branch {
            let (tree, key) = (g.id.clone(), l.key.clone());
            self.on_press(&format!("{id}.opener"), move |ui| set_open(ui, &tree, &key, !open));
        }
        if g.checks {
            let (n, at, key) = (n.clone(), i.at.clone(), l.key.clone());
            self.hand(&format!("{id}.c"), move |ui, e| {
                if matches!(e, Event::Press { .. } | Event::Change { .. }) {
                    check_all(ui, &n, &at, &key);
                }
            });
        }
        let (n, at, tree, key, value) = (n.clone(), i.at.clone(), g.id.clone(), l.key.clone(), l.value.clone());
        let (branch, checks, many) = (l.branch, g.checks, g.many);
        let own = l.node.clone().filter(|k| does(self.ui, k, &l.at)).map(|k| (k, l.at.clone()));
        self.on_press(&id, move |ui| {
            if branch {
                set_open(ui, &tree, &key, !open);
            } else if checks && own.is_none() {
                check_all(ui, &n, &at, &key);
            }
            if many && !checks {
                let all = leaves(ui, &n, &at);
                let order: Vec<Value> = every(&all).into_iter().map(|l| l.value.clone()).collect();
                let next = turned(&chosen(ui, &n, &at, true), &order, &value);
                choose(ui, &n, &at, next);
            } else if !checks {
                pick(ui, &n, &at, &value);
            }
            if let Some((k, place)) = &own {
                own_first(ui, k, place, value.clone(), |_| {});
            }
        });
    }

    /// The chevron of a line that opens, or the room for one.
    fn list_opener(&self, id: &str, open: Option<bool>) -> View {
        let size = self.sizes().glyph;
        match open {
            Some(open) => {
                let mut v = self.glyph(format!("{id}.opener"), if open { "chevron" } else { "chevron-right" }, Some(&self.look.ink2));
                (v.on.press, v.on.quiet, v.on.focus) = (true, true, Some(Focus::Quiet));
                v
            }
            None => View::down(format!("{id}.opener"), 0., vec![]).style(|s| (s.w, s.keep) = (Some(Len::Pt(size)), true)),
        }
    }

    // ---------------------------------------------------------------- spans on one scale

    /// Spans of time as bars on one scale, each in what it's part of, how long it took at its line's end.
    pub fn waterfall(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let (s, id, off) = (self.sizes(), self.id(n, i), self.off(n, i));
        let all = nested(self.ui, n, &i.at);
        let spans: Vec<(f64, f64)> = every(&all).into_iter().map(|l| span(&l.row)).collect();
        let from = spans.iter().map(|s| s.0).reduce(f64::min).unwrap_or(0.);
        let to = spans.iter().map(|s| s.0 + s.1).reduce(f64::max).unwrap_or(0.);
        let scale = Scale { from, to, mark: self.num(n, "mark", i) };
        let held = chosen(self.ui, n, &i.at, false);
        let seen = in_sight(self.ui, &id, &all, true);
        let stops = leaf_stops(&seen, &held);
        let at = stop(self.ui, &id, &stops);
        let opens = seen.iter().any(|(l, _)| l.branch);
        let mut lines = vec![self.axis(n, i, &scale)];
        for (k, (l, deep)) in seen.iter().enumerate() {
            let line = l.id.clone();
            let mut v = self.span_line(n, i, l, (*deep, opens), &scale);
            v.on.focus = Some(if at == Some(k) { Focus::Tab } else { Focus::Quiet });
            v.on.press = !off;
            v.said.picked = Some(among(&held, &l.value));
            v.said.off = off;
            if v.said.picked == Some(true) {
                v.style.paint.bg = Some(self.look.hover.clone());
            }
            lines.push(v);
            if off {
                continue;
            }
            self.follows(&id, &line);
            let (kn, at, value) = (n.clone(), i.at.clone(), l.value.clone());
            self.on_press(&line, move |ui| pick(ui, &kn, &at, &value));
            if l.branch {
                let (tree, key, open) = (id.clone(), l.key.clone(), is_open(self.ui, &id, l, true));
                self.on_press(&format!("{line}.opener"), move |ui| set_open(ui, &tree, &key, !open));
            }
        }
        if seen.is_empty() {
            lines = vec![self.none(n, &id, i)];
        }
        self.ruled(&mut lines, Weight::Hair);
        let label = [self.said(n, "label", i), self.label(n, i), "Timing".into()].into_iter().find(|w| !w.is_empty()).unwrap_or_default();
        let mut v = View::down(&id, t.space("gap").unwrap_or(0.), lines).said(|s| (s.role, s.label, s.off) = (Some(Role::Tree), label, off));
        if !off {
            v.on.letters = true;
            v.on.keys = names(&["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"]);
            let (n, at) = (n.clone(), i.at.clone());
            self.hand(&id.clone(), move |ui, e| {
                if let Event::Key { key } = e {
                    walk(ui, &id, &nested(ui, &n, &at), true, &chosen(ui, &n, &at, false), key);
                }
            });
        }
        let v = self.told(n, i, v);
        Some(if s.inset > 0. { self.housed(i, v) } else { v })
    }

    /// The column of names, the bars' own, and the figures', on one line of a waterfall.
    fn columns(&self, id: &str, name: Vec<View>, track: View, figure: &str) -> View {
        let s = self.sizes();
        let name = View::across(format!("{id}.name"), 6., name).style(|s| (s.w, s.keep, s.clip) = (Some(Len::Of { of: 0.36 }), true, true));
        let mut took = self.words(format!("{id}.took"), figure, s.figure, Some(&self.look.ink2)).style(|s| (s.w, s.keep) = (Some(Len::Pt(56.)), true));
        if let Part::Text(t) = &mut took.part {
            (t.align, t.lines) = (TextAlign::End, 1);
        }
        View::across(id, 6., vec![name, track.style(|s| s.grow = 1.), took]).style(|st| {
            st.min_h = Some(Len::Pt(s.row));
            st.pad = [0., s.inset, 0., s.inset];
        })
    }

    /// The scale over the bars, a figure at each step.
    fn axis(&self, n: &Node, i: &In, scale: &Scale) -> View {
        let (s, l, id) = (self.sizes(), &self.look, format!("{}.axis", self.id(n, i)));
        let name = [self.said(n, "name", i), self.label(n, i), "Span".into()].into_iter().find(|w| !w.is_empty()).unwrap_or_default();
        // No more figures than there's room for, side by side.
        let room = f64::from(self.ui.env.width.unwrap_or(400.)) * 0.5 / 56.;
        let most = self.num(n, "ticks", i).unwrap_or(8.).min(room).max(1.);
        let ticks = scale.ticks(most as usize).into_iter().map(|at| {
            let mut v = self.words(format!("{id}.{at}"), self.took(at), s.figure, Some(&l.ink2));
            v.style.place = Some(Place { top: Some(Len::Pt(0.)), left: Some(Len::Of { of: scale.share(at) }), ..Place::default() });
            v
        });
        let track = View::down(format!("{id}.track"), 0., ticks.collect()).style(|st| st.h = Some(Len::Pt(s.figure.line)));
        let name = self.words(format!("{id}.t"), name, s.small, Some(&l.ink2));
        self.columns(&id, vec![name], track, "").said(|s| s.hidden = true)
    }

    fn took(&self, ms: f64) -> String {
        format!("{} ms", self.ui.store.shown(&num(ms), ""))
    }

    fn span_line(&self, n: &Node, i: &In, l: &Leaf, (deep, opens): (usize, bool), scale: &Scale) -> View {
        let (s, look, id, tree) = (self.sizes(), &self.look, l.id.clone(), self.id(n, i));
        let (start, long) = span(&l.row);
        let ink = Tone::of(&l.tone).map(|t| t.lamp(look)).or_else(|| look.series.first().cloned()).unwrap_or_else(|| look.ink.clone());
        let mut name = vec![];
        if deep > 0 {
            name.push(View::down(format!("{id}.deep"), 0., vec![]).style(|st| (st.w, st.keep) = (Some(Len::Pt(deep as f32 * 12. - 6.)), true)));
        }
        if opens {
            name.push(self.list_opener(&id, l.branch.then(|| is_open(self.ui, &tree, l, true))));
        }
        name.extend(self.named(&id, &l.label, "", &Tokens::default()));
        let before = View::down(format!("{id}.before"), 0., vec![]).style(|st| (st.w, st.keep) = (Some(Len::Of { of: scale.share(start) }), true));
        let bar = View::down(format!("{id}.bar"), 0., vec![]).style(|st| {
            (st.w, st.min_w, st.h) = (Some(Len::Of { of: scale.share(start + long) - scale.share(start) }), Some(Len::Pt(2.)), Some(Len::Pt(8.)));
            st.paint.bg = Some(ink);
        });
        let mut track = View::across(format!("{id}.track"), 0., vec![before, bar]).style(|st| st.h = Some(Len::Pt(s.row)));
        if let Some(mark) = scale.mark {
            track.kids.push(View::down(format!("{id}.mark"), 0., vec![]).style(|st| {
                st.w = Some(Len::Pt(1.));
                st.place = Some(Place { top: Some(Len::Pt(0.)), bottom: Some(Len::Pt(0.)), left: Some(Len::Of { of: scale.share(mark) }), ..Place::default() });
                st.paint.bg = Some(look.danger.clone());
            }));
        }
        let took = self.took(long.round());
        let open = l.branch.then(|| is_open(self.ui, &tree, l, true));
        let said = Said { role: Some(Role::TreeItem), label: l.label.clone(), value: format!("{took}, starts at {}", self.took(start.round())), open, level: Some((deep + 1).min(255) as u8), ..Said::default() };
        self.columns(&id, name, track, &took).said(|s| *s = said)
    }
}

/// When a span starts, and how long it takes, ms.
fn span(row: &Value) -> (f64, f64) {
    let of = |k: &str| row.get(k).and_then(number);
    let start = of("start").unwrap_or(0.);
    let end = of("end").or_else(|| of("duration").map(|d| start + d)).unwrap_or(start);
    (start, (end - start).max(0.))
}

/// Spans, each in the one its `parent` names, or that has it among its `children`.
fn nested(ui: &Ui, n: &Node, at: &At) -> Vec<Leaf> {
    let mut all = of_rows(ui, n, ui.store.offers(n, at), &[]);
    rekey(&mut all, &at.name(&n.key), &mut HashSet::new());
    let named: HashMap<String, usize> = all.iter().enumerate().rev().map(|(k, l)| (text(&l.value).into_owned(), k)).collect();
    let over: Vec<Option<usize>> = all.iter().enumerate().map(|(k, l)| named.get(&field(&l.row, "parent")).copied().filter(|o| *o != k)).collect();
    fn of(k: usize, all: &[Leaf], over: &[Option<usize>]) -> Leaf {
        let mut l = all[k].clone();
        l.kids.extend((0..all.len()).filter(|c| over[*c] == Some(k)).map(|c| of(c, all, over)));
        l.branch = !l.kids.is_empty();
        l
    }
    (0..all.len()).filter(|k| over[*k].is_none()).map(|k| of(k, &all, &over)).collect()
}

/// The time a waterfall's bars share.
struct Scale {
    from: f64,
    to: f64,
    /// A moment marked across them.
    mark: Option<f64>,
}

impl Scale {
    /// How far along it a moment is, 0 to 1.
    fn share(&self, at: f64) -> f32 {
        if self.to > self.from { ((at - self.from) / (self.to - self.from)).clamp(0., 1.) as f32 } else { 0. }
    }

    /// Round moments along it, at most so many, none at its very end.
    fn ticks(&self, most: usize) -> Vec<f64> {
        let long = self.to - self.from;
        if long <= 0. {
            return vec![self.from];
        }
        let rough = long / (most + 1) as f64;
        let ten = 10f64.powf(rough.log10().floor());
        let step = [1., 2., 5., 10.].into_iter().map(|f| f * ten).find(|s| *s >= rough).unwrap_or(ten * 10.);
        let first = (self.from / step).ceil();
        (0..most).map(|k| (first + k as f64) * step).take_while(|t| *t <= self.to - step + step * 1e-9).map(|t| (t * 1e6).round() / 1e6).collect()
    }
}

// ---------------------------------------------------------------- orders to follow

/// A step that can be gone to: its element and where that reads from, and its name.
type Reached = ((Rc<Node>, In), String);

/// Goes to a step, once what it does of its own is done.
fn step_to(ui: &mut Ui, n: &Rc<Node>, at: &At, ((step, i), name): &Reached) {
    let to = Value::String(name.clone());
    if !does(ui, step, &i.at) || among(&chosen(ui, n, at, false), &to) {
        return pick(ui, n, at, &to);
    }
    let (n, at, v) = (n.clone(), at.clone(), to.clone());
    own_first(ui, step, &i.at, to, move |ui| pick(ui, &n, &at, &v));
}

/// Something on a timeline.
struct Happened {
    id: String,
    /// What its action hears: its `value:`, else its title.
    value: Value,
    title: String,
    detail: String,
    time: String,
    /// `complete`, `current` or `upcoming`; empty when it says none.
    status: String,
    icon: String,
    tone: Option<Tone>,
    node: Option<Rc<Node>>,
    at: At,
}

/// How far along a step is.
#[derive(Clone, Copy, PartialEq)]
enum Step {
    Done,
    Now,
    Ahead,
}

/// The pages a pager shows, `None` where some are left out: the ends, and those round the one it's on.
fn pages(now: usize, count: usize, beside: usize) -> Vec<Option<usize>> {
    if count <= 2 * beside + 5 {
        return (1..=count).map(Some).collect();
    }
    let first = now.saturating_sub(beside).max(3).min(count - 2 - 2 * beside);
    let last = first + 2 * beside;
    let mut out = vec![Some(1), (first <= 3).then_some(2)];
    out.extend((first..=last).map(Some));
    out.extend([(last + 2 >= count).then_some(count - 1), Some(count)]);
    out
}

impl Cx<'_> {
    /// Pages by number, the one it's on held down; on a phone, which of how many.
    pub fn pagination(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let (s, id, off) = (self.sizes(), self.id(n, i), self.off(n, i));
        // `size:10` is read as a style.
        let size = self.num(n, "size", i).or_else(|| t.get("size").and_then(number)).filter(|s| *s > 0.).unwrap_or(10.);
        let count = match self.num(n, "total", i) {
            Some(total) => (total / size).ceil(),
            None => self.num(n, "pages", i).or(n.range.map(|r| r.1)).unwrap_or(1.),
        }
        .max(1.) as usize;
        let held = number(&self.first(n, i)).filter(|p| *p >= 1.);
        if let (None, Some(own)) = (held, &n.id) {
            self.out.seeds.push((own.clone(), num(1.)));
        }
        let now = (held.unwrap_or(1.).round() as usize).clamp(1, count);
        let mut kids = vec![self.page(n, i, "prev", ("chevron-left", "Previous page"), (now > 1).then(|| now - 1))];
        if self.phone() {
            kids.push(self.words(format!("{id}.at"), format!("{now} of {count}"), s.body, Some(&self.look.ink2)).style(|s| s.pad = [0., 4., 0., 4.]));
        } else {
            let beside = self.num(n, "siblings", i).unwrap_or(1.).clamp(0., 10.) as usize;
            let shown = pages(now, count, beside);
            for (k, p) in shown.iter().enumerate() {
                kids.push(match p {
                    Some(p) => {
                        let name = p.to_string();
                        let mut v = self.page(n, i, &name, ("", &name), Some(*p)).said(|s| (s.label, s.picked) = (format!("Page {p}"), Some(*p == now)));
                        if let Part::Key { latched, .. } = &mut v.part {
                            *latched = *p == now;
                        }
                        v
                    }
                    None => self.words(format!("{id}.gap{k}"), "…", s.body, Some(&self.look.ink3)).style(|s| s.pad = [0., 4., 0., 4.]).said(|s| s.hidden = true),
                });
            }
        }
        kids.push(self.page(n, i, "next", ("chevron-right", "Next page"), (now < count).then(|| now + 1)));
        let label = [self.said(n, "label", i), self.label(n, i), "Pages".into()].into_iter().find(|w| !w.is_empty()).unwrap_or_default();
        let v = View::across(&id, 2., kids).said(|s| (s.role, s.label, s.value, s.off) = (Some(Role::Group), label, format!("{now} of {count}"), off));
        let v = self.placed(i, v);
        Some(self.told(n, i, v))
    }

    /// A key to a page; off when there's none that way.
    fn page(&mut self, n: &Rc<Node>, i: &In, name: &str, (glyph, words): (&str, &str), to: Option<usize>) -> View {
        let id = format!("{}.{name}", self.id(n, i));
        let v = if glyph.is_empty() { self.key(&id, KeyLook::Flat, words, "") } else { self.only(&id, glyph, words) };
        let to = to.filter(|_| !self.off(n, i));
        if let Some(p) = to {
            let (n, at) = (n.clone(), i.at.clone());
            self.on_press(&id, move |ui| pick(ui, &n, &at, &num(p as f64)));
        }
        v.said(|s| s.off = to.is_none())
    }

    // ---------------------------------------------------------------- steps

    /// Steps on a line by number and name, the one it's at under them, and the keys to the next and back. On a phone
    /// the line is which step of how many. Those ahead are reached one at a time, unless it's `free`.
    pub fn stepper(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let (s, id) = (self.sizes(), self.id(n, i));
        let repeats = self.repeats(n, i).is_some();
        let steps = self.listed(n, i, |k| k.kind == "step" || k.text.is_some());
        if steps.is_empty() {
            return None;
        }
        let names: Vec<String> = steps.iter().map(|(k, i)| self.known(k, i, repeats)).collect();
        let held = text(&self.first(n, i)).into_owned();
        let found = names.iter().position(|v| *v == held);
        if let (None, Some(own)) = (found, &n.id) {
            self.out.seeds.push((own.clone(), Value::String(names[0].clone())));
        }
        let now = found.unwrap_or(0);
        let off: Vec<bool> = steps.iter().map(|(k, i)| self.off(k, i)).collect();
        let how: Vec<Step> = steps
            .iter()
            .enumerate()
            .map(|(k, (step, i))| match k {
                k if k == now => Step::Now,
                k if k < now || self.on(step, "completed", i) || self.on(step, "done", i) => Step::Done,
                _ => Step::Ahead,
            })
            .collect();
        let free = self.on(n, "free", i) || (n.prop("linear").is_some() && !self.on(n, "linear", i));
        let reach = |k: usize| !off[k] && (free || k <= now + 1 || (now + 1..k).all(|b| off[b] || how[b] == Step::Done));
        let down = self.on(n, "vertical", i);
        let (this, place) = &steps[now];
        let head = if self.phone() && !down {
            let sub = self.second(this, place);
            let mut words = vec![
                self.words(format!("{id}.count"), format!("Step {} of {}", now + 1, steps.len()), s.small, Some(&self.look.ink2)),
                self.words(format!("{id}.title"), self.worded(this, place), s.title, None).said(|s| s.role = Some(Role::Heading)),
            ];
            if !sub.is_empty() {
                words.push(self.words(format!("{id}.titled"), sub, s.small, Some(&self.look.ink2)));
            }
            View::down(format!("{id}.head"), 2., words).style(|st| st.pad = [8., s.inset, 8., s.inset])
        } else {
            let mut line = vec![];
            for (k, step) in steps.iter().enumerate() {
                line.push(self.step(n, i, step, (k, &names[k]), how[k], reach(k)));
                if !down && k + 1 < steps.len() {
                    line.push(View::new(format!("{id}.rule{k}"), Part::Rule { weight: Weight::Section, down: false }).style(|s| (s.grow, s.min_w) = (1., Some(Len::Pt(8.)))));
                }
            }
            let v = if down { View::down(format!("{id}.head"), 0., line) } else { View::across(format!("{id}.head"), 8., line) };
            v.style(|st| {
                st.min_h = Some(Len::Pt(if self.phone() { 44. } else { 36. }));
                st.pad = [0., s.inset, 0., s.inset];
            })
            .said(|s| s.role = Some(Role::List))
        };
        let mut kids = vec![head.edge(2, Weight::Hair)];
        kids.extend(self.node(this, &In { lay: Lay::Down, flush: i.alone(), set: false, ..place.clone() }));
        let to = |k: usize| (steps[k].clone(), names[k].clone());
        let back = (0..now).rev().find(|k| !off[*k]).map(to);
        let next = (now + 1..steps.len()).find(|k| !off[*k]).map(to);
        kids.push(self.steps_on(n, i, back, next, now + 1 == steps.len()));
        let label = [self.said(n, "label", i), self.label(n, i), "Steps".into()].into_iter().find(|w| !w.is_empty()).unwrap_or_default();
        let v = View::down(&id, 0., kids).said(|s| (s.role, s.label) = (Some(Role::Group), label));
        Some(self.told(n, i, v))
    }

    fn step(&mut self, n: &Rc<Node>, i: &In, one: &(Rc<Node>, In), (k, name): (usize, &str), how: Step, reach: bool) -> View {
        let (step, place) = one;
        let (s, l) = (self.sizes(), self.look());
        let id = format!("{}.step.{name}", self.id(n, i));
        let ink = if how == Step::Now { &l.ink } else { &l.ink2 };
        let glyph = if how == Step::Done { "check".into() } else { self.said(step, "icon", place) };
        let first = if glyph.is_empty() {
            self.words(format!("{id}.n"), (k + 1).to_string(), if how == Step::Now { s.body.weight(600) } else { s.body }, Some(ink)).style(|s| s.keep = true)
        } else {
            self.glyph(format!("{id}.i"), &glyph, Some(ink))
        };
        let mut words = vec![self.words(format!("{id}.t"), self.worded(step, place), if how == Step::Now { s.body.weight(600) } else { s.body }, Some(ink))];
        let sub = self.second(step, place);
        if !sub.is_empty() {
            words.push(self.words(format!("{id}.s"), sub, s.small, Some(&l.ink2)));
        }
        for v in &mut words {
            if let Part::Text(t) = &mut v.part {
                t.lines = 1;
            }
        }
        let mut v = View::across(&id, 6., vec![first, View::down(format!("{id}.w"), 0., words)]).style(|st| {
            st.min_h = Some(Len::Pt(s.row));
            st.pad = [2., 0., 2., 0.];
        });
        let on = reach && !self.off(n, i);
        v.said = Said {
            role: Some(Role::Button),
            label: format!("{} {}", k + 1, self.worded(step, place)),
            value: if how == Step::Done { "Complete".into() } else { String::new() },
            picked: Some(how == Step::Now),
            off: !on,
            ..Said::default()
        };
        if on {
            v.on.press = true;
            let (n, at, to) = (n.clone(), i.at.clone(), (one.clone(), name.to_string()));
            self.on_press(&id, move |ui| step_to(ui, &n, &at, &to));
        }
        v
    }

    /// Back and Next, and on the last step what finishes it all.
    fn steps_on(&mut self, n: &Rc<Node>, i: &In, back: Option<Reached>, next: Option<Reached>, last: bool) -> View {
        let (s, id, off) = (self.sizes(), self.id(n, i), self.off(n, i));
        let word = |cx: &Self, name: &str, or: &str| Some(cx.said(n, name, i)).filter(|w| !w.is_empty() && w != "true").unwrap_or_else(|| or.into());
        let finish = last && n.prop("finish").is_some();
        let mut keys = vec![(format!("{id}.back"), KeyLook::Key, word(self, "back", "Back"), back)];
        if !finish {
            keys.push((format!("{id}.next"), KeyLook::Go, word(self, "next", "Next"), next));
        }
        let mut kids = vec![];
        for (key, look, words, to) in keys {
            kids.push(self.key(&key, look, &words, "").said(|s| s.off = off || to.is_none()));
            if let (Some(to), false) = (to, off) {
                let (n, at) = (n.clone(), i.at.clone());
                self.on_press(&key, move |ui| step_to(ui, &n, &at, &to));
            }
        }
        if finish {
            let key = format!("{id}.finish");
            let mut v = self.key(&key, KeyLook::Go, &word(self, "finish", "Finish"), "").said(|s| s.off = off);
            if let Part::Key { busy, .. } = &mut v.part {
                *busy = self.ui.pending(&id);
            }
            kids.push(v);
            if !off {
                let (n, at) = (n.clone(), i.at.clone());
                self.on_press(&key, move |ui| ui.fire(&n, &at, Press { value: Value::String("finish".into()), ..Press::default() }));
            }
        }
        kids.insert(1, View::down(format!("{id}.room"), 0., vec![]).style(|s| s.grow = 1.));
        View::across(format!("{id}.keys"), s.gap, kids).style(|st| {
            let x = if i.alone() { s.inset } else { 0. };
            st.pad = [s.gap / 2., x, s.gap / 2., x];
        })
    }

    // ---------------------------------------------------------------- what happened

    /// What happened, and what will: a line each with its time, its mark on a line down them all, or along one.
    pub fn timeline(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let (s, id) = (self.sizes(), self.id(n, i));
        let across = self.on(n, "horizontal", i);
        let all = self.happened(n, i);
        let last = all.len().saturating_sub(1);
        let mut kids = vec![];
        for (k, h) in all.iter().enumerate() {
            kids.push(self.event_of(Some(n), i, h, k == last, across));
        }
        if kids.is_empty() {
            return Some(self.none(n, &id, i));
        }
        let count = kids.len() as f32;
        let mut v = if across { View::across(&id, 0., kids) } else { View::down(&id, 0., kids) };
        if across && let Part::Flow { align, .. } = &mut v.part {
            *align = Align::Stretch;
        }
        let label = [self.said(n, "label", i), self.label(n, i), "Timeline".into()].into_iter().find(|w| !w.is_empty()).unwrap_or_default();
        let x = if i.alone() { s.inset } else { 0. };
        let v = v.style(|st| st.pad = [s.gap / 2., x, s.gap / 2., x]).said(|s| (s.role, s.label) = (Some(Role::List), label));
        // Too many side by side for the room there is: they slide.
        Some(if across && self.ui.env.width.is_some_and(|w| w < count * SIDE) { self.scrolled(&format!("{id}.scroll"), v, Axis::Across, false) } else { v })
    }

    fn happened(&self, n: &Node, i: &In) -> Vec<Happened> {
        let own = |k: &Node| matches!(k.kind.as_str(), "event" | "item" | "step");
        let Some(rows) = self.repeats(n, i).filter(|_| !n.kids.iter().any(|k| own(k))) else {
            return self.listed(n, i, own).iter().map(|(k, i)| self.event_node(k, i)).collect();
        };
        let fmt = self.said(n, "fmt", i);
        rows.into_iter()
            .map(|it| {
                let row = self.ui.store.row(&it.at);
                let first = |keys: &[&str]| keys.iter().map(|k| field(row, k)).find(|w| !w.is_empty()).unwrap_or_default();
                let title = first(&["title", "label", "name"]);
                Happened {
                    id: it.at.name(&n.key),
                    value: Value::String(title.clone()),
                    title,
                    detail: first(&["detail", "description", "sub"]),
                    time: row.get("time").filter(|v| !blank(v)).map(|v| self.ui.store.shown(v, &fmt)).unwrap_or_default(),
                    status: first(&["status"]),
                    icon: first(&["icon"]),
                    tone: Tone::of(&first(&["tone"])),
                    node: None,
                    at: it.at,
                }
            })
            .collect()
    }

    fn event_node(&self, k: &Rc<Node>, i: &In) -> Happened {
        let said = self.said(k, "status", i);
        let title = self.worded(k, i);
        Happened {
            id: self.id(k, i),
            value: Some(self.prop(k, "value", i)).filter(|v| !v.is_null()).unwrap_or_else(|| Value::String(title.clone())),
            title,
            detail: self.second(k, i),
            time: Some(self.prop(k, "time", i)).filter(|v| !blank(v)).map(|v| self.ui.store.shown(&v, &self.said(k, "fmt", i))).unwrap_or_default(),
            status: if said.is_empty() { k.options.iter().find(|o| matches!(o.as_str(), "complete" | "current" | "upcoming")).cloned().unwrap_or_default() } else { said },
            icon: self.said(k, "icon", i),
            tone: self.tokens(k, i).tone(),
            node: Some(k.clone()),
            at: i.at.clone(),
        }
    }

    /// One on its own still reads: its name, its time, what's said of it.
    pub fn timeline_event(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let h = self.event_node(n, i);
        let v = self.event_of(None, i, &h, true, false);
        Some(self.inset(i, v, self.room(self.sizes().body.line)))
    }

    /// `list`: the timeline it's on, which finishes it and hears it pressed.
    fn event_of(&mut self, list: Option<&Rc<Node>>, i: &In, h: &Happened, last: bool, across: bool) -> View {
        let (s, id, i) = (self.sizes(), &h.id, &i.at(&h.at));
        let own = h.node.as_ref().is_some_and(|k| self.acts(k, i));
        let presses = !i.off && !i.held && (own || list.is_some_and(|n| !n.events.is_empty() && !self.off(n, i))) && !h.node.as_ref().is_some_and(|k| self.off(k, i));
        let words = self.event_words(i, h, presses, across);
        let mut marks = vec![self.event_mark(h)];
        if !last {
            marks.push(View::down(format!("{id}.l"), 0., vec![]).style(|st| {
                *(if across { &mut st.h } else { &mut st.w }) = Some(Len::Pt(1.));
                st.grow = 1.;
                st.paint.bg = Some(self.look.strong.clone());
            }));
        }
        let aligned = |mut v: View, to: Align| {
            if let Part::Flow { align, .. } = &mut v.part {
                *align = to;
            }
            v
        };
        let mut v = if across {
            let marks = View::across(format!("{id}.m"), 0., marks);
            View::down(id, 4., vec![marks, words.style(|st| st.pad = [0., 8., 0., 0.])]).style(|st| (st.grow, st.min_w) = (1., Some(Len::Pt(SIDE))))
        } else {
            let marks = aligned(View::down(format!("{id}.m"), 0., marks), Align::Center).style(|st| (st.w, st.keep) = (Some(Len::Pt(s.glyph)), true));
            let words = words.style(|st| (st.grow, st.pad) = (1., [0., 0., if last { 0. } else { s.gap }, 0.]));
            aligned(View::across(id, 8., vec![marks, words]), Align::Stretch)
        };
        let status = match h.status.as_str() {
            "complete" => "Complete",
            "current" => "Current",
            "upcoming" => "Upcoming",
            _ => "",
        };
        v.said = Said { role: Some(if presses { Role::Button } else { Role::ListItem }), value: status.into(), ..Said::default() };
        if let (Some(_), Some(k)) = (list, &h.node) {
            let t = self.tokens(k, i);
            self.finish(k, i, &t, &mut v);
        }
        if presses {
            v.on.press = true;
            let value = h.value.clone();
            let e = Entry { node: h.node.clone(), id: id.clone(), ..Entry::of("", &h.at, Choice::default()) };
            let whole = list.or(h.node.as_ref()).cloned();
            let alone = list.is_none();
            self.on_press(id, move |ui| match &whole {
                Some(n) if alone => press(ui, n, &e.at),
                Some(n) => run(ui, n, &e, value.clone(), value.clone()),
                None => {}
            });
        }
        v
    }

    /// Its name and its time, what's said of it, and what's in it.
    fn event_words(&mut self, i: &In, h: &Happened, presses: bool, across: bool) -> View {
        let (s, l, id) = (self.sizes(), self.look(), &h.id);
        let ink = if h.status == "upcoming" { &l.ink2 } else { &l.ink };
        let mut title = self.words(format!("{id}.t"), &h.title, if h.status == "current" { s.body.weight(600) } else { s.body }, Some(ink)).style(|s| s.grow = if across { 0. } else { 1. });
        let mut time = self.words(format!("{id}.time"), &h.time, s.figure, Some(&l.ink2)).style(|s| s.keep = true);
        if let Part::Text(t) = &mut time.part {
            t.lines = 1;
        }
        if let (Part::Text(t), true) = (&mut title.part, across) {
            t.lines = 1;
        }
        let mut words = vec![title];
        if !h.time.is_empty() {
            words.push(time);
        }
        if !across {
            let mut head = View::across(format!("{id}.head"), s.gap, words);
            if let Part::Flow { align, .. } = &mut head.part {
                *align = Align::Baseline;
            }
            words = vec![head];
        }
        if !h.detail.is_empty() {
            words.push(self.words(format!("{id}.d"), &h.detail, s.small, Some(&l.ink2)));
        }
        if let Some(k) = &h.node {
            words.extend(self.kids(k, &In { held: presses, lay: Lay::Down, flush: false, set: false, ..i.clone() }));
        }
        View::down(format!("{id}.w"), 1., words)
    }

    /// Its own glyph, a check once it's over, else a dot: full now, hollow while it's ahead.
    fn event_mark(&self, h: &Happened) -> View {
        let (s, l) = (self.sizes(), &self.look);
        let ink = h.tone.filter(|t| *t != Tone::Neutral).map_or_else(|| if h.status == "upcoming" { l.ink3.clone() } else { l.ink.clone() }, |t| t.lamp(l));
        let glyph = if h.icon.is_empty() && h.status == "complete" { "check" } else { &h.icon };
        let inside = if glyph.is_empty() {
            View::down(format!("{}.dot", h.id), 0., vec![]).style(|st| {
                (st.w, st.h, st.radius, st.keep) = (Some(Len::Pt(8.)), Some(Len::Pt(8.)), 4., true);
                if h.status == "upcoming" {
                    st.paint.lines = std::array::from_fn(|_| Some(Edge { weight: Weight::Strong, ink: Some(ink.clone()) }));
                } else {
                    st.paint.bg = Some(ink.clone());
                }
            })
        } else {
            self.glyph(format!("{}.i", h.id), glyph, Some(&ink))
        };
        let mut v = View::across(format!("{}.mark", h.id), 0., vec![inside]).style(|st| (st.w, st.h, st.keep) = (Some(Len::Pt(s.glyph)), Some(Len::Pt(s.body.line)), true)).said(|s| s.hidden = true);
        if let Part::Flow { justify, .. } = &mut v.part {
            *justify = Justify::Center;
        }
        v
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::env::{Env, Keys};
    use crate::made::{Made, each, find, says};

    fn words(v: &View) -> String {
        let mut out = vec![];
        each(v, &mut |v| out.push(says(v)));
        out.retain(|w| !w.is_empty());
        out.join(" ")
    }

    /// The names of the lines of a kind, in the order they're drawn.
    fn lines(m: &mut Made, role: Role) -> Vec<String> {
        let (v, mut out) = (m.view(), vec![]);
        each(&v, &mut |v| {
            if v.said.role == Some(role) {
                out.push(v.id.clone());
            }
        });
        out.iter().map(|id| words(&find(&v, &|v| v.id == *id).unwrap().clone())).collect()
    }

    /// What it called, and with which value.
    fn heard(m: &Made) -> Vec<(String, Value)> {
        m.asked.iter().filter_map(|e| match e { Effect::Act { action, value, .. } | Effect::Ask { action, value, .. } => Some((action.clone(), value.clone())), _ => None }).collect()
    }

    /// Answers all that's out, and what waited for it: an element makes one call at a time.
    fn answered(m: &mut Made) {
        let mut k = 0;
        while k < m.asked.len() {
            if let Effect::Act { call, .. } = &m.asked[k] {
                let more = m.ui.settled(&call.clone(), Ok(json!({})));
                m.asked.extend(more);
            }
            k += 1;
        }
    }

    fn focused(asked: &[Effect]) -> Option<&str> {
        asked.iter().rev().find_map(|e| match e { Effect::Focus { view } => Some(view.as_str()), _ => None })
    }

    /// The line that's lit, by its wash.
    fn lit_one(m: &mut Made) -> String {
        let wash = m.ui.env.look.hover.clone();
        find(&m.view(), &|v| v.style.paint.bg.as_ref() == Some(&wash)).map(words).unwrap_or_default()
    }

    fn moved(m: &mut Made, list: &str, item: &str, index: usize) -> Vec<Effect> {
        m.send(list, Event::Moved { item: item.into(), from: list.into(), index })
    }

    fn field_of(v: &View) -> &Field {
        let Part::Field(f) = &v.part else { panic!("{} is no field: {:?}", v.id, v.part) };
        f
    }

    // ------------------------------------------------------------ lists in place

    #[test]
    fn a_list_is_one_stop_its_arrows_pick() {
        let mut m = Made::of("listbox #size \"Size\" small | medium | large =medium !pick\n");
        let v = m.view();
        let mut tabs = vec![];
        each(&v, &mut |v| {
            if v.on.focus == Some(Focus::Tab) {
                tabs.push(words(v));
            }
        });
        assert_eq!(tabs, ["medium"], "Tab stops at the one that's picked, and nowhere else");
        let asked = m.key("n1", "ArrowDown");
        assert_eq!(focused(&asked), Some("n1.o.large"));
        assert_eq!((m.get("size"), lit_one(&mut m)), (json!("large"), "large".into()));
        answered(&mut m);
        m.key("n1", "ArrowDown");
        assert_eq!(m.get("size"), json!("small"), "round the end");
        answered(&mut m);
        m.key("n1", "End");
        m.press("n1.o.large");
        assert_eq!(heard(&m), [("pick".into(), json!("large")), ("pick".into(), json!("small")), ("pick".into(), json!("large"))], "the one that's picked is no news");
    }

    #[test]
    fn letters_go_to_a_name() {
        let mut m = Made::of("listbox #f Pear | Plum | Pomelo | \"Élan\"\n");
        m.key("n1", "p");
        assert_eq!(m.get("f"), json!("Plum"), "on from the first, where it was");
        m.key("n1", "o");
        assert_eq!(m.get("f"), json!("Pomelo"));
        m.wait(600.);
        m.key("n1", "e");
        assert_eq!(m.get("f"), json!("Élan"));
        m.wait(600.);
        m.key("n1", "p");
        m.key("n1", "p");
        assert_eq!(m.get("f"), json!("Plum"), "the same letter again goes on");
    }

    #[test]
    fn several_are_picked_with_boxes() {
        let mut m = Made::of("listbox #s \"Sizes\" =\"c\" multiple !pick\n  item \"A\" value:a\n  item \"B\" value:b disabled\n  item \"C\" value:c\n");
        let boxed = |m: &mut Made, id: &str| m.at(id).said.checked;
        assert_eq!((boxed(&mut m, "n2"), boxed(&mut m, "n4")), (Some(false), Some(true)));
        m.press("n2");
        assert_eq!(m.get("s"), json!(["a", "c"]), "in the list's order, not the order they were pressed in");
        m.change("n4.c", json!(false));
        m.press("n3");
        assert_eq!(m.get("s"), json!(["a"]), "one that's off isn't picked");
        m.key("n1", "ArrowDown");
        assert_eq!(m.get("s"), json!(["a"]), "arrows only go through them");
        m.key("n1", "mod+a");
        assert_eq!(m.get("s"), json!(["a", "c"]));
        m.key("n1", "mod+a");
        assert_eq!(m.get("s"), json!([]));
    }

    #[test]
    fn a_list_has_groups_and_says_when_its_empty_or_off() {
        let mut m = Made::with("listbox #p @people\n", json!({ "people": [{ "name": "Ada", "group": "Here" }, { "name": "Bob", "group": "Away" }, { "name": "Cy", "group": "Here", "detail": "Upstairs" }] }));
        assert_eq!(m.words(), "Here\nAda\nCy\nUpstairs\nAway\nBob");
        let mut m = Made::with("listbox #p @people\n", json!({ "people": [] }));
        assert_eq!(m.words(), "Nothing");
        let mut m = Made::of("listbox #p a | b disabled !pick\n");
        m.press("n1.o.a");
        m.key("n1", "ArrowDown");
        assert!(m.at("n1").said.off && m.at("n1.o.a").said.off && heard(&m).is_empty() && m.get("p") != json!("a"));
    }

    #[test]
    fn a_list_across_goes_by_the_side_arrows() {
        let mut m = Made::of("listbox #p a | b horizontal =a\n");
        assert!(matches!(m.at("n1").part, Part::Flow { dir: Dir::Across, wrap: true, .. }));
        m.key("n1", "ArrowRight");
        assert_eq!(m.get("p"), json!("b"));
    }

    // ------------------------------------------------------------ fields with a list

    #[test]
    fn an_empty_field_says_what_its_for() {
        let asks = |source: &str| match Made::of(source).at("n1").part {
            Part::Field(f) => f.placeholder,
            Part::Select { placeholder, .. } => placeholder,
            p => panic!("{p:?}"),
        };
        assert_eq!(asks("combobox #a x | y\n"), "Search…");
        assert_eq!(asks("combobox #a x | y creatable\n"), "Search…");
        assert_eq!(asks("combobox #a x | y creatable multiple\n"), "Add…");
        assert_eq!(asks("combobox #a x | y creatable placeholder:\"A tag\"\n"), "A tag");
        assert_eq!(asks("mention #a \"Say\"\n  item \"Ada\"\n"), "Type @ to mention someone…");
        assert_eq!(asks("mention #a \"Say\" trigger:\"#\"\n  item \"Ada\"\n"), "Type # to mention someone…");
    }

    #[test]
    fn a_combobox_is_the_kits_own_with_a_search() {
        let mut m = Made::with("combobox #who \"Who\" @people multiple !pick\n", json!({ "people": [{ "name": "Ada", "id": 1 }, { "name": "Bob", "id": 2 }] }));
        let Part::Select { options, find, many, .. } = m.at("n1").part else { panic!("it's no select") };
        assert_eq!((options.len(), find, many), (2, true, true));
        let values: Vec<String> = options.iter().map(|o| o.value.clone()).collect();
        m.change("n1", json!([values[1].clone()]));
        assert_eq!(heard(&m).last().unwrap().1, m.get("who"));
        let Part::Select { value, .. } = m.at("n1").part else { panic!("it's no select") };
        assert_eq!(value, [values[1].clone()]);
    }

    #[test]
    fn what_isnt_there_can_be_made() {
        let mut m = Made::of("combobox #fruit \"Fruit\" apple | banana creatable !pick\n");
        m.send("n1", Event::Focus { on: true });
        assert_eq!(lines(&mut m, Role::Option), ["apple", "banana"]);
        m.change("n1", json!("an"));
        assert_eq!(lines(&mut m, Role::Option), ["banana", "Create “an”"]);
        assert_eq!(lit_one(&mut m), "banana");
        m.key("n1", "ArrowDown");
        assert_eq!(lit_one(&mut m), "Create “an”");
        m.commit("n1", json!("an"));
        assert_eq!((m.get("fruit"), field_of(&m.at("n1")).value.clone()), (json!("an"), "an".into()));
        assert!(!m.there("n1.list"), "picking one shuts it");
        m.send("n1", Event::Focus { on: true });
        assert_eq!(lines(&mut m, Role::Option), ["apple", "banana", "an"], "what was made is one of them from then on");
        assert_eq!(heard(&m), [("pick".into(), json!("an"))]);
        m.change("n1", json!(""));
        assert_eq!(m.get("fruit"), json!(""), "emptied, it's let go of");
    }

    #[test]
    fn several_are_made_and_taken_out() {
        let mut m = Made::of("combobox #t \"Tags\" red | blue creatable multiple =red\n");
        assert_eq!(words(&m.at("n1.chosen")), "red");
        m.change("n1", json!("green"));
        m.commit("n1", json!("green"));
        assert_eq!(m.get("t"), json!(["red", "green"]));
        assert_eq!(field_of(&m.at("n1")).value, "", "the field is ready for the next");
        m.press("n1.o.blue");
        assert_eq!(m.get("t"), json!(["red", "blue", "green"]));
        assert_eq!(m.at("n1.chosen.red").said.label, "Remove red");
        m.press("n1.chosen.red");
        m.key("n1", "Backspace");
        assert_eq!(m.get("t"), json!(["blue"]), "Backspace in an empty field takes the last");
    }

    #[test]
    fn making_one_asks_first_when_its_to() {
        let mut m = Made::of("combobox #t red creatable ?make\n");
        m.change("n1", json!("green"));
        m.commit("n1", json!("green"));
        assert_ne!(m.get("t"), json!("green"), "not before the agent said so");
        let call = m.asked.iter().find_map(|e| match e { Effect::Ask { call, .. } => Some(call.clone()), _ => None }).expect("it asked");
        m.ui.answered(&call, true, "");
        assert_eq!(m.get("t"), json!("green"));
    }

    #[test]
    fn a_fields_list_shuts() {
        let mut m = Made::of("combobox #t red | blue creatable\n");
        for shut in [Event::Dismiss, Event::Focus { on: false }] {
            m.send("n1", Event::Focus { on: true });
            assert!(m.there("n1.list"));
            m.send(if shut == Event::Dismiss { "n1.pop" } else { "n1" }, shut);
            m.wait(100.);
            assert!(!m.there("n1.list"));
        }
        // A line that was pressed takes the keyboard first: the list waits for the press.
        m.send("n1", Event::Focus { on: true });
        m.send("n1", Event::Focus { on: false });
        m.send("n1.o.blue", Event::Focus { on: true });
        m.wait(100.);
        assert!(m.there("n1.list"));
        m.press("n1.o.blue");
        m.send("n1", Event::Focus { on: true });
        assert!(m.get("t") == json!("blue") && !m.there("n1.list"), "the keyboard coming back isn't someone opening it");
    }

    #[test]
    fn an_autocomplete_holds_what_was_typed() {
        let mut m = Made::of("autocomplete #city \"City\" Lisbon | Porto | Faro !go\n");
        assert!(!m.there("n1.list"));
        m.change("n1", json!("o"));
        assert_eq!((m.get("city"), lines(&mut m, Role::Option), lit_one(&mut m)), (json!("o"), vec!["Lisbon".into(), "Porto".into(), "Faro".into()], String::new()));
        m.commit("n1", json!("o"));
        assert_eq!(heard(&m), [("go".into(), json!("o"))], "Enter sends the words, none of the lines being lit");
        answered(&mut m);
        m.change("n1", json!("po"));
        m.key("n1", "ArrowDown");
        m.commit("n1", json!("po"));
        assert_eq!((m.get("city"), heard(&m).last().unwrap().1.clone()), (json!("Porto"), json!("Porto")));
        answered(&mut m);
        m.change("n1", json!("fa"));
        m.press("n1.o.Faro");
        assert!(m.get("city") == json!("Faro") && !m.there("n1.list"));
        assert_eq!(heard(&m).len(), 3);
    }

    // ------------------------------------------------------------ a palette

    const PALETTE: &str = "command \"Search commands…\" #q !run\n  section \"Go\"\n    item \"Home\" icon:home shortcut:\"mod+k\" !home\n    item \"Mail\" \"New ones first\" value:mail\n  section \"Edit\"\n    item \"Rename the home page\"\n    item \"Wipe\" disabled !wipe\n";

    #[test]
    fn a_palette_finds_the_nearest_first() {
        let mut m = Made::of(PALETTE);
        assert_eq!(field_of(&m.at("n1")).placeholder, "Search commands…");
        assert_eq!(lit_one(&mut m), if m.ui.env.keys == Keys::Mac { "Home ⌘K" } else { "Home Ctrl+K" });
        m.change("n1", json!("hom"));
        let found = lines(&mut m, Role::Option);
        assert!(found[0].starts_with("Home") && found[1] == "Rename the home page" && found.len() == 2, "{found:?}");
        assert_eq!(lines(&mut m, Role::Heading), ["Go", "Edit"]);
        m.change("n1", json!("rnm"));
        assert_eq!(lines(&mut m, Role::Option), ["Rename the home page"], "letters in order, when nothing's nearer");
        m.change("n1", json!("zzz"));
        assert_eq!((lines(&mut m, Role::Option).len(), lines(&mut m, Role::Status)), (0, vec!["Nothing".to_string()]));
        m.key("n1", "Escape");
        assert_eq!((m.get("q"), lines(&mut m, Role::Option).len()), (json!(""), 4));
    }

    #[test]
    fn a_command_runs_its_own_action_and_the_palettes() {
        let mut m = Made::of(PALETTE);
        m.commit("n1", json!(""));
        assert_eq!(heard(&m), [("home".into(), json!("Home")), ("run".into(), json!("Home"))]);
        answered(&mut m);
        m.key("n1", "ArrowDown");
        m.commit("n1", json!(""));
        assert_eq!(heard(&m).last().unwrap(), &("run".to_string(), json!("mail")));
        assert_eq!(heard(&m).len(), 3);
        answered(&mut m);
        m.key("n1", "ArrowUp");
        m.key("n1", "ArrowUp");
        assert_eq!(lit_one(&mut m), "Rename the home page", "round the end, past the one that's off");
        let v = m.view();
        let off = find(&v, &|v| v.said.role == Some(Role::Option) && words(v) == "Wipe").unwrap().clone();
        m.press(&off.id);
        assert!(off.said.off && heard(&m).len() == 3);
        let home = find(&v, &|v| v.said.role == Some(Role::Option) && words(v).starts_with("Home")).unwrap().clone();
        assert_eq!(home.on.shortcut, "mod+k");
        m.press(&home.id);
        assert_eq!(heard(&m).len(), 5, "a press does what Enter does");
    }

    #[test]
    fn a_command_asked_about_waits_for_its_yes() {
        let mut m = Made::of("command !run\n  item \"Wipe\" ?wipe\n");
        m.press("n2");
        assert_eq!(heard(&m).len(), 1);
        let call = m.asked.iter().find_map(|e| match e { Effect::Ask { call, .. } => Some(call.clone()), _ => None }).unwrap();
        let more = m.ui.answered(&call, true, "");
        assert!(more.iter().any(|e| matches!(e, Effect::Act { action, .. } if action == "run")));
    }

    #[test]
    fn a_long_palette_scrolls() {
        let rows: Vec<Value> = (0..40).map(|k| json!({ "label": format!("Row {k}") })).collect();
        let mut m = Made::with("command @cmds\n", json!({ "cmds": rows }));
        assert!(m.there("n1.scroll"));
        assert!(m.key("n1", "ArrowDown").iter().any(|e| matches!(e, Effect::Reveal { .. })), "the lit one comes into sight");
    }

    // ------------------------------------------------------------ a message

    const MESSAGE: &str = "mention #msg \"Message\" !mention\n  item \"Ada\" value:u1\n  item \"Bob\"\n  section \"/\"\n    item \"help\"\n";

    #[test]
    fn a_name_is_finished_from_its_trigger() {
        let mut m = Made::of(MESSAGE);
        m.change("n1", json!("hi "));
        assert!(!m.there("n1.list") && m.at("n1").on.keys.is_empty(), "Enter is the field's own until there's someone to pick");
        m.change("n1", json!("hi @"));
        assert_eq!(lines(&mut m, Role::Option), ["Ada", "Bob"]);
        m.change("n1", json!("hi @b"));
        assert_eq!(lines(&mut m, Role::Option), ["Bob"]);
        m.key("n1", "Enter");
        assert_eq!((m.get("msg"), m.there("n1.list")), (json!("hi @Bob "), false));
        answered(&mut m);
        m.change("n1", json!("hi @Bob (@a"));
        m.press("n2");
        assert_eq!(m.get("msg"), json!("hi @Bob (@Ada "));
        assert_eq!(heard(&m).last().unwrap(), &("mention".to_string(), json!({ "value": "u1", "label": "Ada", "trigger": "@" })));
        m.change("n1", json!("mail me a@b"));
        assert!(!m.there("n1.list"), "an address is no name");
    }

    /// As a phone tells it: names from data beside a section, its caret before a change, after it, or late.
    #[test]
    fn a_name_is_found_wherever_the_caret_is_told() {
        let people = json!({ "people": [{ "id": "ines", "name": "Inès Moreau" }, { "id": "kofi", "name": "Kofi Mensah" }] });
        let source = "mention #msg \"Reply\" trigger:@ @people !mention\n  section \"/\"\n    item \"remind\"\n";
        let caret = |at| Event::Caret { at };
        let mut m = Made::phone(source, people.clone());
        m.change("n1", json!("Hi @ko"));
        assert_eq!(lines(&mut m, Role::Option), ["Kofi Mensah"], "never told");
        let mut m = Made::phone(source, people.clone());
        m.send("n1", caret(1));
        m.change("n1", json!("H"));
        m.send("n1", caret(6));
        m.change("n1", json!("Hi @ko"));
        assert_eq!(lines(&mut m, Role::Option), ["Kofi Mensah"], "told before");
        let mut m = Made::phone(source, people);
        m.send("n1", caret(0));
        m.change("n1", json!("H"));
        m.send("n1", caret(1));
        m.change("n1", json!("Hi @ko"));
        m.send("n1", caret(6));
        assert_eq!(lines(&mut m, Role::Option), ["Kofi Mensah"], "told late");
        m.key("n1", "Enter");
        assert_eq!(m.get("msg"), json!("Hi @Kofi Mensah "));
        m.send("n1", caret(1));
        m.change("n1", json!("/"));
        assert_eq!(lines(&mut m, Role::Option), ["remind"], "the section's own, beside the names");
        m.change("n1", json!("@"));
        assert_eq!(lines(&mut m, Role::Option), ["Inès Moreau", "Kofi Mensah"]);
    }

    #[test]
    fn a_slash_only_starts_a_message() {
        let mut m = Made::of(MESSAGE);
        m.change("n1", json!("/h"));
        assert_eq!(lines(&mut m, Role::Option), ["help"]);
        m.change("n1", json!("and /h"));
        assert!(!m.there("n1.list"));
        m.change("n1", json!("@"));
        m.key("n1", "ArrowDown");
        m.key("n1", "Tab");
        assert_eq!(m.get("msg"), json!("@Bob "));
    }

    // ------------------------------------------------------------ trees

    const FILES: &str = "  item \"src\" open\n    item \"a.rs\"\n    item \"b.rs\"\n  item \"docs\"\n    item \"c.md\"\n  item \"readme\"\n";

    fn tree(line: &str) -> Made {
        Made::of(&format!("{line}\n{FILES}"))
    }

    #[test]
    fn a_trees_arrows_open_and_shut_it() {
        let mut m = tree("tree #f !open");
        assert_eq!(lines(&mut m, Role::TreeItem), ["src", "a.rs", "b.rs", "docs", "readme"]);
        assert_eq!((m.at("n2").said.open, m.at("n2").said.level, m.at("n3").said.level, m.at("n3").said.open), (Some(true), Some(1), Some(2), None));
        assert_eq!(focused(&m.key("n1", "ArrowRight")), Some("n3"), "open already: into it");
        assert_eq!(focused(&m.key("n1", "ArrowLeft")), Some("n2"), "out to what it's in");
        m.key("n1", "ArrowLeft");
        assert_eq!(lines(&mut m, Role::TreeItem), ["src", "docs", "readme"]);
        assert_eq!(focused(&m.key("n1", "ArrowDown")), Some("n5"));
        m.key("n1", "ArrowRight");
        assert!(m.there("n6"));
        assert_eq!(focused(&m.key("n1", "End")), Some("n7"));
        assert_eq!(focused(&m.key("n1", "ArrowDown")), None, "a tree has ends");
        assert_eq!(focused(&m.key("n1", "d")), Some("n5"));
        assert!(heard(&m).is_empty(), "going through it picks nothing");
    }

    #[test]
    fn a_line_of_a_tree_is_picked() {
        let mut m = tree("tree #f !open");
        m.press("n3");
        m.press("n3");
        assert_eq!((m.get("f"), lit_one(&mut m), heard(&m)), (json!("a.rs"), "a.rs".into(), vec![("open".into(), json!("a.rs"))]));
        m.press("n5");
        assert!(m.there("n6") && m.get("f") == json!("docs"), "one that holds others opens too");
        m.press("n5.opener");
        assert!(!m.there("n6") && m.get("f") == json!("docs"));
        let mut m = tree("tree #f multiple");
        m.press("n7");
        m.press("n3");
        assert_eq!(m.get("f"), json!(["a.rs", "readme"]));
    }

    #[test]
    fn a_trees_boxes_hold_what_is_at_the_bottom() {
        let mut m = tree("tree #f checks !open");
        let mixed = |m: &mut Made, id: &str| match m.at(&format!("{id}.c")).part { Part::Check { value, mixed, .. } => (value, mixed), p => panic!("no box: {p:?}") };
        m.press("n3");
        assert_eq!((m.get("f"), mixed(&mut m, "n2"), mixed(&mut m, "n3")), (json!(["a.rs"]), (false, true), (true, false)));
        assert_eq!(m.at("n2").said.value, "Some");
        m.change("n2.c", json!(true));
        assert_eq!((m.get("f"), mixed(&mut m, "n2")), (json!(["a.rs", "b.rs"]), (true, false)), "all that's in it, and not itself");
        m.change("n5.c", json!(true));
        assert_eq!(m.get("f"), json!(["a.rs", "b.rs", "c.md"]), "shut or not");
        m.send("n2", Event::Focus { on: true });
        answered(&mut m);
        m.key("n1", " ");
        assert_eq!((m.get("f"), mixed(&mut m, "n2")), (json!(["c.md"]), (false, false)));
        assert_eq!(heard(&m).last().unwrap().1, json!(["c.md"]));
        m.press("n2");
        assert!(!m.there("n3") && m.get("f") == json!(["c.md"]), "a press on one that holds others opens it, its box checks it");
    }

    #[test]
    fn a_tree_of_rows_nests_by_their_children() {
        let mut m = Made::with("tree #f @files open !open\n", json!({ "files": [
            { "name": "src", "children": [{ "name": "index", "detail": "1 KB" }, { "name": "old", "disabled": true }] },
            { "name": "lib", "children": [{ "name": "index" }] },
        ] }));
        assert_eq!(lines(&mut m, Role::TreeItem), ["src", "index 1 KB", "old", "lib", "index"]);
        m.press("n1/lib/index");
        assert_eq!(m.get("f"), json!("lib/index"), "a name said twice is told apart by what it's in");
        m.press("n1/old");
        assert!(m.at("n1/old").said.off && m.get("f") == json!("lib/index"));
        assert_eq!(Made::with("tree @files\n", json!({ "files": [] })).words(), "Nothing");
    }

    #[test]
    fn a_line_with_an_action_does_it() {
        let mut m = Made::of("tree #f checks !changed\n  item \"a\" !show\n  item \"b\"\n");
        m.press("n2");
        assert_eq!((heard(&m), m.get("f") == json!(["a"])), (vec![("show".into(), json!("a"))], false), "its press is its own: the box checks it");
        m.change("n2.c", json!(true));
        assert_eq!(m.get("f"), json!(["a"]));
    }

    #[test]
    fn a_trees_rows_are_dropped_into_one_another() {
        let files = json!([{ "name": "src", "children": [{ "name": "a" }, { "name": "b" }] }, { "name": "docs", "children": [] }, { "name": "c" }]);
        let mut m = Made::with("tree @files open +sortable !sorted\n", json!({ "files": files }));
        let names = |m: &Made| {
            fn of(v: &Value) -> String {
                v.as_array().unwrap().iter().map(|r| if r["children"].is_array() { format!("{}({})", r["name"].as_str().unwrap(), of(&r["children"])) } else { r["name"].as_str().unwrap().into() }).collect::<Vec<_>>().join(" ")
            }
            of(&m.ui.store.read("files"))
        };
        assert_eq!(m.at("n1/a.all").on.item, "a");
        moved(&mut m, "n1/docs.in", "c", 0);
        assert_eq!(names(&m), "src(a b) docs(c)", "into one that's empty");
        assert_eq!(heard(&m), [("sorted".into(), json!({ "moved": "c", "parent": "docs", "index": 0 }))]);
        moved(&mut m, "n1", "a", 1);
        assert_eq!(names(&m), "src(b) a docs(c)", "out to the top");
        moved(&mut m, "n1/docs.in", "src", 1);
        assert_eq!(names(&m), "a docs(c src(b))", "with all that's in it, from before where it goes");
        let before = heard(&m).len();
        moved(&mut m, "n1/src.in", "docs", 0);
        moved(&mut m, "n1", "a", 0);
        assert_eq!((names(&m), heard(&m).len()), ("a docs(c src(b))".into(), before), "not into itself, and nowhere is no news");
    }

    #[test]
    fn a_trees_items_are_moved_by_the_keys() {
        let mut m = tree("tree #f +sortable !sorted");
        m.send("n7", Event::Focus { on: true });
        m.key("n1", "alt+ArrowUp");
        assert_eq!(lines(&mut m, Role::TreeItem), ["src", "a.rs", "b.rs", "readme", "docs"]);
        answered(&mut m);
        m.key("n1", "alt+ArrowRight");
        assert_eq!((m.at("n7").said.level, lines(&mut m, Role::TreeItem)), (Some(2), vec!["src".into(), "a.rs".into(), "b.rs".into(), "readme".into(), "docs".into()]));
        assert_eq!(heard(&m).last().unwrap().1, json!({ "moved": "readme", "parent": "src", "index": 2 }));
        assert_eq!(m.at("n7").on.focus, Some(Focus::Tab), "the keyboard goes with it");
        m.key("n1", "alt+ArrowUp");
        m.key("n1", "alt+ArrowLeft");
        m.key("n1", "alt+ArrowDown");
        assert_eq!(lines(&mut m, Role::TreeItem), ["src", "a.rs", "b.rs", "docs", "readme"], "and back out after what it was in");
    }

    #[test]
    fn a_tree_asks_before_it_moves() {
        let mut m = tree("tree #f +sortable ?sorted");
        moved(&mut m, "n1", "n7", 0);
        assert_eq!(lines(&mut m, Role::TreeItem)[0], "src");
        let call = m.asked.iter().find_map(|e| match e { Effect::Ask { call, .. } => Some(call.clone()), _ => None }).unwrap();
        m.ui.answered(&call, true, "");
        assert_eq!(lines(&mut m, Role::TreeItem)[0], "readme");
        let mut m = tree("tree #f +sortable disabled !sorted");
        moved(&mut m, "n1", "n7", 0);
        m.press("n3");
        assert!(m.at("n1").on.sort.is_none() && heard(&m).is_empty() && lines(&mut m, Role::TreeItem)[0] == "src");
    }

    // ------------------------------------------------------------ spans

    fn spans() -> Value {
        json!({ "spans": [
            { "label": "Request", "start": 100, "end": 1100 },
            { "label": "Query", "start": 200, "duration": 250.4, "parent": "Request", "tone": "danger" },
            { "label": "Parse", "start": 200, "end": 210, "parent": "Query" },
            { "label": "Render", "start": 600, "end": 1100, "parent": "Request" },
        ] })
    }

    fn share(v: Option<Len>) -> f32 {
        let Some(Len::Of { of }) = v else { panic!("no share: {v:?}") };
        (of * 100.).round() / 100.
    }

    #[test]
    fn spans_are_bars_on_one_scale() {
        let mut m = Made::with("waterfall #span @spans \"Trace\" name:Step mark:600 !inspect\n", spans());
        assert_eq!(lines(&mut m, Role::TreeItem), ["Request 1,000 ms", "Query 250 ms", "Parse 10 ms", "Render 500 ms"]);
        assert_eq!((share(m.at("n1/Render.before").style.w), share(m.at("n1/Render.bar").style.w)), (0.5, 0.5));
        assert_eq!((share(m.at("n1/Query.before").style.w), share(m.at("n1/Query.bar").style.w)), (0.1, 0.25));
        assert_eq!(share(m.at("n1/Query.mark").style.place.unwrap().left), 0.5);
        assert_ne!(m.at("n1/Query.bar").style.paint.bg, m.at("n1/Render.bar").style.paint.bg, "its tone is its color");
        assert_eq!(m.at("n1/Parse").said.level, Some(3));
        assert_eq!(m.at("n1/Query").said.value, "250 ms, starts at 200 ms");
        assert_eq!((m.at("n1").said.label.as_str(), words(&m.at("n1.axis.name")).as_str()), ("Trace", "Step"));
        assert_eq!(Made::with("waterfall @spans\n", json!({ "spans": [] })).words(), "Nothing");
    }

    #[test]
    fn a_scale_is_marked_at_round_moments() {
        let mut m = Made::on(Env { width: Some(1000.), ..Env::default() }, "waterfall @spans\n", spans());
        assert_eq!(words(&m.at("n1.axis.track")), "200 ms 400 ms 600 ms 800 ms");
        let mut m = Made::on(Env { width: Some(1000.), ..Env::default() }, "waterfall @spans ticks:2\n", spans());
        assert_eq!(words(&m.at("n1.axis.track")), "500 ms");
        let mut m = Made::on(Env { width: Some(240.), ..Env::default() }, "waterfall @spans\n", spans());
        assert_eq!(words(&m.at("n1.axis.track")), "500 ms", "no more than there's room for");
    }

    #[test]
    fn a_span_is_looked_at() {
        let mut m = Made::with("waterfall #span @spans !inspect\n", spans());
        m.press("n1/Query");
        m.press("n1/Query");
        assert_eq!((m.get("span"), heard(&m)), (json!("Query"), vec![("inspect".into(), json!("Query"))]));
        m.key("n1", "ArrowLeft");
        assert_eq!(lines(&mut m, Role::TreeItem), ["Request 1,000 ms", "Query 250 ms", "Render 500 ms"]);
        assert_eq!(focused(&m.key("n1", "ArrowDown")), Some("n1/Render"));
        assert_eq!(focused(&m.key("n1", "ArrowLeft")), Some("n1/Request"));
        assert_eq!(heard(&m).len(), 1, "arrows only look");
        m.press("n1/Query.opener");
        assert!(m.there("n1/Parse"));
    }

    // ------------------------------------------------------------ pages

    #[test]
    fn pages_leave_out_those_far_from_here() {
        let shown = |now, count| pages(now, count, 1).iter().map(|p| p.map_or("…".into(), |p| p.to_string())).collect::<Vec<_>>().join(" ");
        assert_eq!(shown(1, 7), "1 2 3 4 5 6 7");
        assert_eq!(shown(1, 12), "1 2 3 4 5 … 12");
        assert_eq!(shown(6, 12), "1 … 5 6 7 … 12");
        assert_eq!(shown(12, 12), "1 … 8 9 10 11 12");
        for count in 8..40 {
            for now in 1..=count {
                let all = pages(now, count, 1);
                let some: Vec<usize> = all.iter().flatten().copied().collect();
                assert!(all.len() == 7 && some.contains(&now) && some.windows(2).all(|w| w[0] < w[1]), "{now} of {count}: {all:?}");
                for (k, _) in all.iter().enumerate().filter(|(_, p)| p.is_none()) {
                    assert!(all[k + 1].unwrap() - all[k - 1].unwrap() > 2, "{now} of {count} leaves out one that would fit");
                }
            }
        }
    }

    #[test]
    fn a_page_is_turned() {
        let mut m = Made::of("pagination #page total:95 size:10 !page\n");
        assert_eq!((m.get("page"), words(&m.at("n1"))), (json!(1), "1 2 3 4 5 … 10".into()));
        assert!(m.at("n1.prev").said.off && matches!(m.at("n1.1").part, Part::Key { latched: true, .. }));
        m.press("n1.prev");
        m.press("n1.1");
        assert!(heard(&m).is_empty());
        m.press("n1.next");
        answered(&mut m);
        m.press("n1.10");
        assert_eq!(heard(&m), [("page".into(), json!(2)), ("page".into(), json!(10))]);
        assert!(m.at("n1.next").said.off && m.at("n1").said.value == "10 of 10");
        let mut m = Made::of("pagination #page pages:3 disabled !page\n");
        m.press("n1.2");
        assert!(m.at("n1.2").said.off && heard(&m).is_empty());
    }

    #[test]
    fn a_phone_says_which_page_of_how_many() {
        let mut m = Made::phone("pagination #page pages:12\n", json!({}));
        m.press("n1.next");
        assert_eq!((words(&m.at("n1")), m.get("page"), m.there("n1.3")), ("2 of 12".into(), json!(2), false));
    }

    // ------------------------------------------------------------ steps

    const ORDER: &str = "  step \"Ship\" \"Where to\"\n    text \"one\"\n  step \"Gift\" disabled\n    text \"two\"\n  step \"Pay\" value:pay\n    text \"three\"\n  step \"Check\"\n    text \"four\"\n";

    #[test]
    fn steps_go_on_and_back() {
        let mut m = Made::of(&format!("stepper #at finish:\"Place order\" !go\n{ORDER}"));
        assert_eq!(m.get("at"), json!("Ship"));
        assert!(m.words().contains("one") && !m.words().contains("two") && m.at("n1.back").said.off);
        m.press("n1.step.Check");
        assert_eq!(m.get("at"), json!("Ship"), "not past one that isn't done");
        m.press("n1.next");
        assert_eq!(m.get("at"), json!("pay"), "past the one that's off");
        assert!(m.words().contains("three") && !m.words().contains("one"));
        assert_eq!((m.at("n1.step.Ship").said.value.as_str(), m.at("n1.step.pay").said.picked), ("Complete", Some(true)));
        assert!(m.there("n1.step.Ship.i"), "one that's over has a check for its number");
        answered(&mut m);
        m.press("n1.step.Check");
        assert!(!m.there("n1.next") && words(&m.at("n1.finish")) == "Place order");
        answered(&mut m);
        m.press("n1.finish");
        assert_eq!(heard(&m), [("go".into(), json!("pay")), ("go".into(), json!("Check")), ("go".into(), json!("finish"))]);
        assert_eq!(m.get("at"), json!("Check"));
        m.press("n1.back");
        assert_eq!(m.get("at"), json!("pay"));
    }

    #[test]
    fn free_steps_are_any() {
        for how in ["free", "linear:false"] {
            let mut m = Made::of(&format!("stepper #at {how}\n{ORDER}"));
            m.press("n1.step.Check");
            assert_eq!(m.get("at"), json!("Check"));
            assert!(m.at("n1.next").said.off, "nothing to finish with: Next has nowhere to go");
            m.press("n1.step.Gift");
            assert_eq!(m.get("at"), json!("Check"));
        }
    }

    #[test]
    fn a_phone_says_which_step_of_how_many() {
        let mut m = Made::phone(&format!("stepper #at back:Prev next:On\n{ORDER}"), json!({}));
        assert_eq!(m.words(), "Step 1 of 4\nShip\nWhere to\none\nPrev\nOn");
        m.press("n1.next");
        assert_eq!(m.words(), "Step 3 of 4\nPay\nthree\nPrev\nOn");
    }

    #[test]
    fn steps_down_a_side() {
        let mut m = Made::phone(&format!("stepper #at vertical\n{ORDER}"), json!({}));
        assert!(matches!(m.at("n1.head").part, Part::Flow { dir: Dir::Down, .. }) && m.there("n1.step.pay"));
    }

    // ------------------------------------------------------------ what happened

    const DAY: &str = "  event \"Built\" \"In 40 s\" time:\"2:30 PM\" status:complete\n  event \"Deploying\" current\n    text \"half way\"\n  event \"Checked\" upcoming !check\n";

    #[test]
    fn a_timeline_marks_how_far_it_is() {
        let mut m = Made::of(&format!("timeline \"Activity\"\n{DAY}"));
        assert_eq!(m.words(), "Built\n2:30 PM\nIn 40 s\nDeploying\nhalf way\nChecked");
        let said: Vec<String> = ["n2", "n3", "n5"].iter().map(|id| m.at(id).said.value).collect();
        assert_eq!(said, ["Complete", "Current", "Upcoming"]);
        assert!(m.there("n2.i") && m.at("n3.dot").style.paint.bg.is_some() && m.at("n5.dot").style.paint.bg.is_none(), "a check, a full dot, a hollow one");
        assert!(m.there("n3.l") && !m.there("n5.l"), "the line stops at the last");
        assert_eq!(m.at("n1").said.label, "Activity");
        m.press("n2");
        m.press("n5");
        assert_eq!(m.calls().iter().map(|c| c.0.as_str()).collect::<Vec<_>>(), ["check"]);
    }

    #[test]
    fn a_timeline_of_rows_is_pressed_by_its_own_action() {
        let data = json!({ "ev": [{ "title": "Built", "detail": "In 40 s", "time": "9:41", "status": "complete", "id": 7 }, { "label": "Sent", "time": null }] });
        let mut m = Made::with("timeline @ev args:id !show\n", data);
        assert_eq!(m.words(), "Built\n9:41\nIn 40 s\nSent");
        let v = m.view();
        let first = find(&v, &|v| v.said.role == Some(Role::Button)).unwrap().id.clone();
        m.press(&first);
        assert_eq!((m.calls(), heard(&m)), (vec![("show".into(), json!({ "id": 7 }))], vec![("show".into(), json!("Built"))]));
        assert_eq!(Made::with("timeline @ev\n", json!({ "ev": [] })).words(), "Nothing");
    }

    #[test]
    fn a_timeline_across_slides_when_its_too_long() {
        let made = |width| Made::on(Env { width: Some(width), ..Env::default() }, &format!("timeline horizontal\n{DAY}"), json!({}));
        assert!(matches!(made(600.).at("n1").part, Part::Flow { dir: Dir::Across, .. }) && !made(600.).there("n1.scroll"));
        assert!(matches!(made(200.).at("n1.scroll").part, Part::Scroll { axis: Axis::Across, .. }));
    }

    #[test]
    fn an_event_on_its_own_reads() {
        let mut m = Made::of("event \"Deployed\" \"v2\" time:\"2:32 PM\" status:complete !show\n");
        assert_eq!(m.words(), "Deployed\n2:32 PM\nv2");
        m.press("n1");
        assert_eq!(m.calls().len(), 1);
    }
}
