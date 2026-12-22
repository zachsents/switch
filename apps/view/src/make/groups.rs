//! A container's items as one group: gone through by keys, picked, found by typing, moved by hand, renamed,
//! swiped aside, and drawn only where they're in sight.

mod done;

use std::collections::BTreeSet;

use jot_runtime::value::same;

use super::controls::typed;
use super::traits::told;
use super::*;
use crate::event::Effect;
use done::{board_of, go, left, noted, penned, rename, renames, used};

/// The behaviors that make a container's kids the items of a group.
const GROUPS: [&str; 16] =
    ["roving", "typeahead", "sortable", "select", "multiselect", "grid", "spatial", "transfer", "lasso", "virtual", "stick", "wheel", "swipe", "editable", "recover", "autoscroll"];
/// Rows drawn beyond what's in sight, at either end, and as many before it's known what is.
const SPARE: usize = 6;
const FIRST: usize = 24;
/// How long after a letter the next still belongs to the same word, ms.
const WORD: f64 = 500.;
/// How many of its neighbors an item remembers, for where the keyboard goes once it's gone.
const NEAR: usize = 32;

/// How a group's items are laid, which is how its arrows go.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Way {
    Down,
    Across,
    /// In this many columns.
    Cells(usize),
    /// Anywhere: an arrow goes to the nearest that way.
    Free,
}

/// One of a group's items: a row of its collection, or a child as it's written.
#[derive(Clone)]
struct One {
    key: String,
    at: At,
    /// What's drawn for it: the child itself, or its container's kids.
    kids: Vec<Rc<Node>>,
    /// What choosing it writes.
    value: Value,
    /// The view the keyboard goes to, and whether that's a control of the item's own.
    view: String,
    solo: bool,
    off: bool,
}

/// What a container's behaviors make of its items, as things are now.
struct Group {
    n: Rc<Node>,
    at: At,
    id: String,
    items: Vec<One>,
    /// Its order without what's being carried through it.
    order: Vec<String>,
    way: Way,
    /// Whether its items are picked, and any number of them.
    many: Option<bool>,
    /// The lists it trades rows with.
    board: Option<String>,
    phone: bool,
    /// A row's height before one is measured.
    tall: f32,
}

/// An item picked up by keys: the list it's from, the one it's over, and its place there.
#[derive(Clone, Debug, PartialEq)]
struct Carry {
    key: String,
    from: String,
    to: String,
    index: usize,
}

#[derive(Clone, Copy, PartialEq)]
enum How {
    Only,
    Flip,
    Extend,
}

/// Whether a node's kids are a group's items: not those of a list that goes through its own.
fn grouped(n: &Node) -> bool {
    !matches!(n.kind.as_str(), "tree" | "table" | "listbox" | "combobox" | "command" | "waterfall") && n.traits.iter().any(|t| GROUPS.contains(&t.as_str()))
}

/// A row's name in its list.
fn key_of(row: &Value, i: usize) -> String {
    row.get("id").filter(|v| !v.is_null()).map_or_else(|| i.to_string(), |v| text(v).into_owned())
}

/// The rows a list repeats over, all of them.
fn rows(ui: &Ui, n: &Node, at: &At) -> Vec<Value> {
    let all = match &n.bind {
        Some(bind) => ui.store.read(bind).into_owned(),
        None => ui.store.held(n, at).into_owned(),
    };
    if let Value::Array(a) = all { a } else { vec![] }
}

fn put_rows(ui: &mut Ui, n: &Node, at: &At, all: Vec<Value>) {
    match &n.bind {
        Some(bind) => ui.set(bind, Value::Array(all)),
        None => ui.put(n, at, Value::Array(all)),
    }
}

/// Where a group's choice is kept: its `#id`, else one named after its collection, else only here.
fn kept(n: &Node) -> Option<String> {
    n.id.clone().or_else(|| n.bind.as_ref().map(|b| format!("{b}_selected")))
}

fn held(ui: &Ui, n: &Node, id: &str) -> Value {
    kept(n).map_or_else(|| ui.held(id).value.clone(), |to| ui.store.read(&to).into_owned())
}

fn keep(ui: &mut Ui, n: &Node, id: &str, value: Value) {
    match kept(n) {
        Some(to) => ui.set(&to, value),
        None => ui.hold(id).value = value,
    }
}

/// What an item reads as: the words it's made of, but its keys'.
fn reads(ui: &Ui, kids: &[Rc<Node>], at: &At) -> String {
    fn go(ui: &Ui, n: &Node, at: &At, out: &mut Vec<String>) {
        if matches!(n.kind.as_str(), "button" | "icon" | "avatar" | "image" | "kbd") {
            return;
        }
        let own = ui.store.label(n, at);
        let value = n.value.as_ref().filter(|_| own.is_empty() && matches!(n.kind.as_str(), "text" | "title" | "heading" | "caption" | "badge" | "item" | "link" | "stat"));
        out.push(value.map_or(own, |e| ui.store.shown(&ui.store.eval(e, at), &ui.store.said(n, "fmt", at))));
        n.kids.iter().for_each(|k| go(ui, k, at, out));
    }
    let mut out = vec![];
    match kids {
        // A key that's an item by itself is known by its own words.
        [one] if one.kind == "button" => out.push(Some(ui.store.label(one, at)).filter(|l| !l.is_empty()).unwrap_or_else(|| ui.store.said(one, "label", at))),
        _ => kids.iter().for_each(|k| go(ui, k, at, &mut out)),
    }
    out.retain(|w| !w.trim().is_empty());
    out.join(" ")
}

/// Letters as they're compared: small, without their accents.
fn plain(s: &str) -> String {
    s.to_lowercase()
        .chars()
        .map(|c| match c {
            'à'..='å' | 'ā' | 'ă' | 'ą' => 'a',
            'ç' | 'ć' | 'č' => 'c',
            'ď' | 'đ' => 'd',
            'è'..='ë' | 'ē' | 'ę' | 'ě' => 'e',
            'ğ' => 'g',
            'ì'..='ï' | 'ī' | 'ı' => 'i',
            'ł' => 'l',
            'ñ' | 'ń' | 'ň' => 'n',
            'ò'..='ö' | 'ø' | 'ō' | 'ő' => 'o',
            'ř' => 'r',
            'ś' | 'ş' | 'š' | 'ș' => 's',
            'ť' | 'ț' => 't',
            'ù'..='ü' | 'ū' | 'ů' | 'ű' => 'u',
            'ý' | 'ÿ' => 'y',
            'ź' | 'ż' | 'ž' => 'z',
            c => c,
        })
        .collect()
}

/// The actions a row slides aside to, and the side each is on: `button … swipe`, or the keys of a part
/// marked `> actions`.
fn swiped(kids: &[Rc<Node>]) -> Vec<(Rc<Node>, bool)> {
    let mut out = vec![];
    for k in kids {
        if let Some(p) = k.part("actions") {
            let start = p.place == Some(jot_runtime::tree::Place::Left);
            let keys: Vec<_> = k.kids.iter().filter(|b| b.kind == "button").map(|b| (b.clone(), start)).collect();
            out.extend(if keys.is_empty() { vec![(k.clone(), start)] } else { keys });
        } else if slides(k) {
            let start = k.options.iter().any(|o| o == "start") || k.prop("swipe").and_then(Expr::word) == Some("start");
            out.push((k.clone(), start));
        } else {
            out.extend(swiped(&k.kids));
        }
    }
    out
}

/// Whether it's what a row slides aside to, not drawn in it.
pub(super) fn slides(k: &Node) -> bool {
    k.part("actions").is_some() || k.prop("swipe").is_some() || k.options.iter().any(|o| o == "swipe")
}

/// How many columns `cols:` asks for: a count, or each of them written.
fn columns(s: &str) -> usize {
    let s = s.trim().trim_matches(['[', ']']);
    let count = s.strip_prefix("repeat(").map_or(s, |r| r.split(',').next().unwrap_or(r));
    count.trim().parse().unwrap_or_else(|_| s.split(['_', ' ']).filter(|w| !w.is_empty()).count()).clamp(1, 24)
}

impl Carry {
    fn read(v: &Value) -> Option<Carry> {
        let s = |k: &str| v[k].as_str().map(str::to_string);
        Some(Carry { key: s("key")?, from: s("from")?, to: s("to")?, index: v["index"].as_u64()? as usize })
    }

    fn value(&self) -> Value {
        serde_json::json!({ "key": self.key, "from": self.from, "to": self.to, "index": self.index })
    }
}

// ---------------------------------------------------------------- what a group knows

impl Group {
    /// A name for something it keeps beside the tree.
    fn sub(&self, what: &str) -> String {
        format!("{}.{what}", self.id)
    }

    fn has(&self, behavior: &str) -> bool {
        self.n.has(behavior)
    }

    fn place(&self, key: &str) -> Option<usize> {
        self.items.iter().position(|o| o.key == key)
    }

    /// The places of what's picked, in the order it was.
    fn picked(&self, ui: &Ui) -> Vec<usize> {
        if self.many.is_none() {
            return vec![];
        }
        let held = match held(ui, &self.n, &self.id) {
            Value::Array(a) => a,
            v if blank(&v) => vec![],
            v => vec![v],
        };
        if held.len() > 8 {
            let at: HashMap<String, usize> = self.items.iter().enumerate().map(|(k, o)| (text(&o.value).into_owned(), k)).collect();
            return held.iter().filter_map(|v| at.get(text(v).as_ref()).copied()).collect();
        }
        held.iter().filter_map(|v| self.items.iter().position(|o| same(&o.value, v) || o.key == text(v))).collect()
    }

    /// What's being carried through it: its own, or a row on its board.
    fn carried(&self) -> String {
        self.board.as_ref().map_or_else(|| self.sub("carry"), |b| format!("{b}.board"))
    }

    fn carry(&self, ui: &Ui) -> Option<Carry> {
        Carry::read(&ui.held(&self.carried()).value)
    }

    fn label(&self, ui: &Ui) -> String {
        named(ui, &self.n, &self.at)
    }

    /// The rows to draw now: all of them, or those in sight and a few round them.
    fn window(&self, ui: &Ui) -> (usize, usize) {
        let count = self.items.len();
        if !self.has("virtual") {
            return (0, count);
        }
        let Some([_, y, _, h]) = ui.held(&self.sub("sight")).size else { return (0, FIRST.min(count)) };
        let tall = self.tall(ui);
        let first = ((y / tall).floor().max(0.) as usize).min(count.saturating_sub(1)).saturating_sub(SPARE);
        (first, (((y + h) / tall).ceil().max(0.) as usize + SPARE).min(count))
    }

    /// A row's height: as one was measured, else as it's told or a line's.
    fn tall(&self, ui: &Ui) -> f32 {
        let told = ui.held(&self.sub("sight")).n as f32;
        if told > 0. { told } else { self.tall }
    }

    /// The item a key goes to from another; none, it stays where it is.
    fn next(&self, ui: &Ui, from: usize, key: &str) -> Option<usize> {
        let last = self.items.len().checked_sub(1)?;
        let step = |by: isize| {
            let ends = ui.store.prop(&self.n, "loop", &self.at).as_ref() == &Value::Bool(false);
            let mut k = from as isize;
            for _ in 0..=last {
                k += by;
                if k < 0 || k > last as isize {
                    if ends {
                        return None;
                    }
                    k = k.rem_euclid(last as isize + 1);
                }
                if !self.items[k as usize].off {
                    return Some(k as usize);
                }
            }
            None
        };
        let page = match ui.held(&self.sub("sight")).size {
            Some([.., h]) if self.has("virtual") => ((h / self.tall(ui)) as usize).max(1),
            _ => 10,
        };
        let to = match (self.way, key) {
            (_, "mod+Home") => 0,
            (_, "mod+End") => last,
            (Way::Cells(c), "Home") => from - from % c,
            (Way::Cells(c), "End") => (from - from % c + c - 1).min(last),
            (_, "Home") => 0,
            (_, "End") => last,
            (Way::Down, "ArrowDown") | (Way::Across, "ArrowRight") => step(1)?,
            (Way::Down, "ArrowUp") | (Way::Across, "ArrowLeft") => step(-1)?,
            (Way::Cells(c), "ArrowLeft") if !from.is_multiple_of(c) => from - 1,
            (Way::Cells(c), "ArrowRight") if from % c + 1 < c && from < last => from + 1,
            (Way::Cells(c), "ArrowUp") => from.checked_sub(c)?,
            (Way::Cells(c), "ArrowDown") => Some(from + c).filter(|k| *k <= last)?,
            (Way::Cells(c), "PageUp") => from % c + (from / c).saturating_sub(page) * c,
            (Way::Cells(c), "PageDown") => {
                let row = (from / c + page).min(last / c);
                Some(row * c + from % c).filter(|k| *k <= last).unwrap_or(last)
            }
            (Way::Down, "PageUp") => from.saturating_sub(page),
            (Way::Down, "PageDown") => (from + page).min(last),
            (Way::Free, arrow) => self.toward(ui, from, arrow)?,
            _ => return None,
        };
        (to != from).then_some(to)
    }

    /// The nearest item an arrow points at: one more ahead than aside before any other.
    fn toward(&self, ui: &Ui, from: usize, arrow: &str) -> Option<usize> {
        let center = |k: usize| ui.held(&self.items[k].view).size.map(|[x, y, w, h]| (x + w / 2., y + h / 2.));
        let (x, y) = center(from)?;
        (0..self.items.len())
            .filter(|k| *k != from && !self.items[*k].off)
            .filter_map(|k| {
                let (dx, dy) = center(k).map(|(a, b)| (a - x, b - y))?;
                let (ahead, aside) = match arrow {
                    "ArrowLeft" => (-dx, dy.abs()),
                    "ArrowRight" => (dx, dy.abs()),
                    "ArrowUp" => (-dy, dx.abs()),
                    _ => (dy, dx.abs()),
                };
                (ahead > 0.5).then_some((aside > ahead, ahead + aside * 2., k))
            })
            .min_by(|a, b| a.0.cmp(&b.0).then(a.1.total_cmp(&b.1)))
            .map(|(.., k)| k)
    }

    /// The keys an item hears on a desk, as things are.
    fn keys(&self, one: &One, carried: bool, typing: bool, picked: bool, swiped: Option<bool>) -> Vec<String> {
        let mut out: Vec<&str> = match self.way {
            Way::Down => vec!["ArrowUp", "ArrowDown"],
            Way::Across => vec!["ArrowLeft", "ArrowRight"],
            Way::Cells(_) | Way::Free => vec!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"],
        };
        let sorts = self.has("sortable") || self.board.is_some();
        if carried {
            out = vec!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", " ", "Enter", "Escape"];
        } else if typing {
            // What's typed in is the field's: only what never means anything there is taken from it.
            out.retain(|k| matches!(*k, "ArrowUp" | "ArrowDown"));
        } else {
            out.extend(["Home", "End"]);
            if self.has("virtual") || matches!(self.way, Way::Cells(_)) {
                out.extend(["PageUp", "PageDown"]);
            }
            if matches!(self.way, Way::Cells(_)) {
                out.extend(["mod+Home", "mod+End"]);
            }
            let edits = self.has("editable");
            if !one.solo && (self.many.is_some() || sorts) {
                out.extend([" ", "Enter"]);
            }
            if edits {
                out.extend(["Enter", "F2"]);
            }
            if self.many == Some(true) {
                out.extend(picked.then_some("Escape"));
                out.extend(["mod+a", "shift+ ", "shift+Enter", "shift+Home", "shift+End"]);
                out.extend(match self.way {
                    Way::Down => &["shift+ArrowUp", "shift+ArrowDown"][..],
                    Way::Across => &["shift+ArrowLeft", "shift+ArrowRight"],
                    _ => &["shift+ArrowUp", "shift+ArrowDown", "shift+ArrowLeft", "shift+ArrowRight"],
                });
            }
            if let Some(open) = swiped {
                out.extend(["ArrowLeft", "ArrowRight"]);
                out.extend(open.then_some("Escape"));
            }
        }
        if sorts && !carried {
            out.extend(["alt+ArrowUp", "alt+ArrowDown"]);
            if self.board.is_some() || self.way != Way::Down {
                out.extend(["alt+ArrowLeft", "alt+ArrowRight"]);
            }
        }
        let mut seen = BTreeSet::new();
        out.into_iter().filter(|k| seen.insert(*k)).map(str::to_string).collect()
    }
}

/// What a screen reader calls a group: `label:`, its words, else what it lists.
fn named(ui: &Ui, n: &Node, at: &At) -> String {
    [ui.store.said(n, "label", at), ui.store.label(n, at), n.bind.clone().unwrap_or_default()].into_iter().find(|s| !s.trim().is_empty()).unwrap_or_else(|| "items".into())
}

// ---------------------------------------------------------------- how it's drawn

impl Cx<'_> {
    /// A container's kids as the items of a group; none when none of its behaviors is a group's.
    pub fn items_of(&mut self, n: &Rc<Node>, i: &In) -> Option<Vec<View>> {
        if !grouped(n) {
            return None;
        }
        let id = self.id(n, i);
        // What stands in for its items, so there's something to draw: a wheel, or a list to drop in.
        let none = View::down(format!("{id}.none"), 0., vec![]).style(|s| s.min_h = Some(Len::Pt(self.sizes().row)));
        if n.has("wheel") {
            return Some(vec![none]);
        }
        let g = Rc::new(self.gather(n, i));
        self.recover(&g);
        let (from, to) = g.window(self.ui);
        let picked: BTreeSet<usize> = g.picked(self.ui).into_iter().collect();
        let mut kids: Vec<View> = (from..to).filter_map(|k| self.one(&g, k, picked.contains(&k), i)).collect();
        if g.has("virtual") {
            // The first that's drawn says how tall a row is.
            if let Some(first) = kids.first_mut() {
                first.on.size = true;
            }
            let tall = g.tall(self.ui);
            let room = |what: &str, rows: usize| View::down(g.sub(what), 0., vec![]).style(|s| (s.h, s.keep) = (Some(Len::Pt(rows as f32 * tall)), true));
            kids.insert(0, room("above", from));
            kids.push(room("below", g.items.len() - to));
        }
        if kids.is_empty() && g.board.is_some() {
            kids.push(none);
        }
        if !self.off(n, i) {
            // Its own name isn't drawn yet: `herd` gives these to the view its items end up in.
            self.hand(&format!("{id}.pen"), move |ui, e| penned(ui, &g, from, e));
        }
        Some(kids)
    }

    /// What a container's behaviors ask for, before its items are looked up.
    fn herder(&self, n: &Rc<Node>, i: &In) -> Group {
        let id = self.id(n, i);
        let t = self.tokens(n, i);
        let cols = Some(t.said("cols")).filter(|c| !c.is_empty()).unwrap_or_else(|| self.said(n, "cols", i));
        let cols = if cols.is_empty() && n.kind == "grid" { "2".into() } else { cols };
        let orient = self.said(n, "orient", i);
        let way = if n.has("spatial") {
            Way::Free
        } else if n.has("grid") || n.kind == "grid" || orient == "grid" {
            if cols.is_empty() { Way::Free } else { Way::Cells(columns(&cols)) }
        } else if orient == "horizontal" || (orient.is_empty() && matches!(n.kind.as_str(), "row" | "wrap")) {
            Way::Across
        } else {
            Way::Down
        };
        let many = (n.has("multiselect") || n.has("lasso") && !n.has("select")).then_some(true).or(n.has("select").then_some(false));
        let board = (n.has("transfer") && n.bind.is_some()).then(|| board_of(self.ui, n));
        let tall = self.num(n, "row", i).filter(|r| *r > 0.).map_or(self.sizes().row, |r| r as f32);
        Group { n: n.clone(), at: i.at.clone(), id, items: vec![], order: vec![], way, many, board, phone: self.phone(), tall }
    }

    fn gather(&self, n: &Rc<Node>, i: &In) -> Group {
        let mut g = self.herder(n, i);
        g.items = self.group_items(n, i, g.many.is_none());
        g.order = g.items.iter().map(|o| o.key.clone()).collect();
        if let Some(c) = g.carry(self.ui) {
            self.carry_through(&mut g, &c);
        }
        g
    }

    /// Its items in their order: rows, or its children as they were last put.
    fn group_items(&self, n: &Rc<Node>, i: &In, alone: bool) -> Vec<One> {
        let kids: Vec<Rc<Node>> = n.kids.iter().filter(|k| self.drawn(k) && !(n.has("swipe") && slides(k))).cloned().collect();
        // A key that's the whole item takes the keyboard itself.
        let solo = |k: &Rc<Node>, i: &In| alone && (matches!(k.kind.as_str(), "button" | "toggle" | "switch" | "checkbox" | "link" | "input") || self.acts(k, i));
        if let Some(rows) = self.repeats(n, i) {
            return rows
                .into_iter()
                .map(|it| {
                    let row = self.ui.store.row(&it.at);
                    let value = row.get("id").filter(|v| v.is_number()).cloned().unwrap_or_else(|| Value::String(it.key.clone()));
                    let own = match kids.as_slice() {
                        [k] if solo(k, &i.at(&it.at)) => Some(it.at.name(&k.key)),
                        _ => None,
                    };
                    One { key: it.key, kids: kids.clone(), value, solo: own.is_some(), view: own.unwrap_or_else(|| it.at.prefix().into()), off: false, at: it.at }
                })
                .collect();
        }
        let mut out: Vec<One> = kids
            .into_iter()
            .filter(|k| self.there(k, i))
            .map(|k| {
                let said = [self.prop(&k, "value", i), Value::String(self.label(&k, i)), Value::String(k.key.clone())].into_iter().find(|v| !blank(v)).unwrap_or_default();
                let (name, own) = (self.id(&k, i), solo(&k, i));
                One { key: k.key.clone(), at: i.at.clone(), value: Value::String(text(&said).into_owned()), solo: own, view: if own { name } else { format!("{name}.item") }, off: self.off(&k, i), kids: vec![k] }
            })
            .collect();
        let order = &self.ui.held(&format!("{}.order", self.id(n, i))).value;
        if let Some(order) = order.as_array() {
            out.sort_by_key(|o| order.iter().position(|k| k.as_str() == Some(&o.key)).unwrap_or(usize::MAX));
        }
        out
    }

    /// Its items with the one that's carried where it's held now.
    fn carry_through(&self, g: &mut Group, c: &Carry) {
        let mut held = (c.from == g.n.key).then(|| g.place(&c.key)).flatten().map(|k| g.items.remove(k));
        if c.to != g.n.key {
            return;
        }
        if held.is_none() && let Some(from) = self.ui.tree.root.as_ref().and_then(|r| find_node(r, &c.from)) {
            held = self.group_items(&from, &In::default(), g.many.is_none()).into_iter().find(|o| o.key == c.key);
        }
        if let Some(one) = held {
            g.items.insert(c.index.min(g.items.len()), one);
        }
    }

    /// Where the keyboard goes when the item it was on is gone: the one after it, else the one before, else
    /// the first.
    fn recover(&mut self, g: &Group) {
        let now = self.ui.held(&g.sub("now"));
        if !now.open || g.carry(self.ui).is_some() || now.at.as_ref().is_none_or(|at| g.place(at).is_some()) || self.ui.store.prop(&g.n, "recover", &g.at).as_ref() == &Value::Bool(false) {
            return;
        }
        let near = now.value.as_array().into_iter().flatten().filter_map(Value::as_str).find_map(|k| g.place(k));
        if let Some(one) = g.items.get(near.unwrap_or(0)) {
            self.out.keen.insert(one.view.clone());
        }
    }

    /// An item: what it's made of, with what the group adds to it.
    fn one(&mut self, g: &Rc<Group>, k: usize, picked: bool, i: &In) -> Option<View> {
        let one = &g.items[k];
        let now = self.ui.held(&g.sub("now"));
        let lit = !g.phone && now.open && now.n == 0. && now.at.as_deref() == Some(&one.key);
        let stop = now.at.as_deref().and_then(|at| g.place(at)).or_else(|| g.picked(self.ui).first().copied()).unwrap_or(0) == k;
        let inner = In { picked, lit, slides: g.has("swipe"), ..i.at(&one.at) };
        let mut kids = self.each(&one.kids, &if one.kids.len() > 1 && i.lay == Lay::Line { inner.boxed() } else { inner.clone() });
        if kids.is_empty() {
            return None;
        }
        let editing = g.has("editable") && self.ui.held(&g.sub("edit")).at.as_deref() == Some(&one.key);
        if editing {
            self.renamed(g, k, &mut kids);
        }
        let mut v = if one.solo {
            kids.remove(0)
        } else {
            let mut v = View::down(&one.view, 0., kids);
            if g.has("swipe") {
                v = self.slid(g, k, v, &inner);
            }
            self.housed_item(g, one, i, v)
        };
        let carried = g.carry(self.ui).is_some_and(|c| c.key == one.key);
        if picked || lit || carried {
            // Its own look for it wins.
            if !one.kids.iter().any(|k| k.style.states.iter().any(|(s, _)| matches!(s.as_str(), "selected" | "checked" | "highlighted"))) {
                v.style.paint.bg = Some(self.look.hover.clone());
            }
        }
        v.on.item = one.key.clone();
        if !self.off(&g.n, i) && !one.off {
            self.group_hand(g, k, stop, editing, carried, &mut v);
        }
        Some(v)
    }

    /// Its box: as tall as a line down a list, with a little room round it as a tile.
    fn housed_item(&self, g: &Group, one: &One, i: &In, mut v: View) -> View {
        let s = self.sizes();
        let tile = i.lay == Lay::Line || matches!(g.way, Way::Cells(_) | Way::Free);
        v.style.min_h = Some(Len::Pt(s.row));
        if let Part::Flow { justify, .. } = &mut v.part {
            *justify = Justify::Center;
        }
        if tile {
            v.style.pad = [4., s.inset, 4., s.inset];
        } else if !i.alone() && g.many.is_some() {
            v.style.pad = [0., s.inset, 0., s.inset];
        }
        if let [kid] = v.kids.as_slice() {
            v.style.grow = kid.style.grow;
        }
        let picks = g.many.is_some() && !one.kids.iter().any(holds_control);
        v.said(|said| {
            said.role = Some(if picks { Role::Option } else { Role::ListItem });
            said.off = one.off;
        })
    }

    /// What an item answers to: a press, its keys, letters, a double click to rename it.
    fn group_hand(&mut self, g: &Rc<Group>, k: usize, stop: bool, editing: bool, carried: bool, v: &mut View) {
        let one = &g.items[k];
        let typing = any(v, &|v| matches!(v.part, Part::Field(_) | Part::Entry { .. }));
        let open = g.has("swipe").then(|| self.ui.held(&g.sub("acts")).at.as_deref() == Some(&one.key));
        let keys = if editing || g.phone { vec![] } else { g.keys(one, carried, typing, !g.picked(self.ui).is_empty(), open) };
        if !one.solo {
            for kid in &mut v.kids {
                self.within(g, k, keys.iter().any(|k| k == " "), kid);
            }
            v.on.press = g.many.is_some() && !editing;
            v.on.double = g.has("editable") && !editing;
            if g.many.is_some() {
                v.said.picked = Some(g.picked(self.ui).contains(&k));
            }
        }
        if (g.has("sortable") || g.board.is_some()) && !g.phone {
            v.said.hint = if keys.iter().any(|k| k == " ") && g.many.is_none() { "Space picks it up, arrows move it, Space drops it".into() } else { "Alt and an arrow moves it".into() };
        }
        let own = own(v, &one.view);
        own.on.size = g.way == Way::Free;
        own.on.focus = Some(if stop { Focus::Tab } else { Focus::Quiet });
        own.on.letters = g.has("typeahead") && !typing && !g.phone && !carried;
        own.on.keys.extend(keys);
        let g = g.clone();
        self.hand(&one.view, move |ui, e| used(ui, &g, k, e));
    }

    /// The keys inside an item keep their own Space and Enter, and say when the keyboard is on them, so it's
    /// known where it was once the item is gone. Its words don't start a selection: a press on them is its.
    fn within(&mut self, g: &Rc<Group>, k: usize, taken: bool, v: &mut View) {
        if let Part::Text(t) = &mut v.part {
            t.select = false;
        }
        if !g.phone && (matches!(v.part, Part::Key { .. }) || v.on.press) {
            v.on.focus.get_or_insert(Focus::Tab);
            if taken {
                v.on.keys.extend([" ".to_string(), "Enter".to_string()]);
            }
            let does = self.out.hands.get(&v.id).cloned().unwrap_or_default();
            let g = g.clone();
            self.hand(&v.id, move |ui, e| match e {
                Event::Focus { on: true } => noted(ui, &g, k, 1.),
                Event::Focus { on: false } => left(ui, &g, k),
                Event::Key { key } if key == " " || key == "Enter" => does.iter().for_each(|h| h(ui, &Event::Press { mods: vec![] })),
                _ => {}
            });
        }
        v.kids.iter_mut().for_each(|kid| self.within(g, k, taken, kid));
    }

    /// The field an item is renamed in, in place of the words it had.
    fn renamed(&mut self, g: &Rc<Group>, k: usize, kids: &mut [View]) {
        let one = &g.items[k];
        let Some((field, node)) = renames(self.ui, g) else { return };
        let words = text(&self.ui.store.row(&one.at)[field.as_str()]).into_owned();
        let id = format!("{}.edit", one.view);
        let mut v = View::new(&id, Part::Field(Field { value: words, lines: (1, 1), bare: true, first: true, ..Field::default() })).said(|s| s.label = format!("Edit {field}"));
        v.style.grow = 1.;
        v.on.keys = vec!["Escape".into()];
        let was = node.and_then(|n| kids.iter_mut().find_map(|kid| within_mut(kid, &one.at.name(&n))));
        match was {
            Some(at) => {
                v.style.pad = at.style.pad;
                *at = v;
            }
            None => kids[0] = v,
        }
        let g = g.clone();
        self.hand(&id, move |ui, e| match e {
            Event::Change { value } => ui.typed(&g.sub("edit"), &text(value)),
            Event::Commit { value } => {
                rename(ui, &g, k, &text(value));
                go(ui, &g, k);
            }
            Event::Key { key } if key == "Escape" => {
                ui.hold(&g.sub("edit")).at = None;
                go(ui, &g, k);
            }
            Event::Focus { on: false } => {
                let words = ui.held(&g.sub("edit")).words.clone();
                rename(ui, &g, k, &words);
            }
            _ => {}
        });
    }

    /// A row with its actions beside it: slid out from under it by hand, or drawn at its end once a key
    /// asked for them.
    fn slid(&mut self, g: &Rc<Group>, k: usize, v: View, i: &In) -> View {
        let one = &g.items[k];
        let acts: Vec<(Rc<Node>, bool)> = swiped(&g.n.kids).into_iter().filter(|(b, _)| self.there(b, i)).collect();
        if acts.is_empty() {
            return v;
        }
        if self.ui.held(&g.sub("acts")).at.as_deref() == Some(&one.key) {
            let line = In { slides: false, ..i.line() };
            let mut kids = vec![View::down(format!("{}.body", v.id), 0., v.kids).style(|s| s.grow = 1.)];
            kids.extend(acts.iter().filter_map(|(b, _)| self.node(b, &line)));
            let x = self.sizes().inset;
            return View::across(v.id, self.sizes().gap, kids).style(|s| s.pad = [0., x, 0., 0.]);
        }
        let item = |b: &Rc<Node>| {
            let label = Some(self.label(b, i)).filter(|l| !l.is_empty()).unwrap_or_else(|| self.said(b, "label", i));
            let glyph = self.said(b, "icon", i);
            MenuItem { id: b.key.clone(), label, icon: (!glyph.is_empty()).then(|| icon(&glyph)), danger: self.tokens(b, i).tone() == Some(Tone::Danger), off: self.off(b, i), ..MenuItem::default() }
        };
        let side = |start: bool| acts.iter().filter(|(_, s)| *s == start).map(|(b, _)| item(b)).collect::<Vec<_>>();
        let id = format!("{}.swipe", v.id);
        let swipe = View::new(&id, Part::Swipe { end: side(false), start: side(true) });
        let at = one.at.clone();
        self.hand(&id, move |ui, e| {
            if let Event::Choose { id } = e
                && let Some((b, _)) = acts.iter().find(|(b, _)| b.key == *id)
            {
                press(ui, b, &at);
            }
        });
        View::down(v.id.clone(), 0., vec![View { kids: vec![View::down(format!("{}.body", v.id), 0., v.kids)], ..swipe }])
    }

    /// The container itself, once its items are in it: what it's called, what's dropped in it, what scrolls it.
    pub fn herd(&mut self, n: &Rc<Node>, i: &In, v: &mut View) {
        if !grouped(n) {
            return;
        }
        let id = self.id(n, i);
        // What it calls is its items' to call: the whole is no key.
        let quiet = |cx: &mut Self, v: &mut View| {
            cx.out.hands.remove(&id);
            v.on.press = false;
            v.said.role = v.said.role.filter(|r| *r != Role::Button);
        };
        if n.has("wheel") {
            quiet(self, v);
            return self.wheel(n, i, v);
        }
        let hands = self.out.hands.remove(&format!("{id}.pen"));
        let none = format!("{id}.none");
        if !any(v, &|v| v.id == none || !v.on.item.is_empty()) {
            return;
        }
        quiet(self, v);
        let g = self.herder(n, i);
        let sorts = n.has("sortable") || g.board.is_some();
        if n.kind == "grid" && (sorts || n.has("lasso")) || matches!(g.way, Way::Cells(_)) && n.kind != "grid" {
            self.celled(&g, v, n.kind == "grid");
        }
        let (whole, base) = (v.id.clone(), v.style.clone());
        let pen = holding(v, &none);
        pen.said.role = Some(if g.many.is_some() && !n.kids.iter().any(holds_control) { Role::ListBox } else { Role::List });
        pen.said.label = g.label(self.ui);
        if let Some(hands) = hands {
            pen.on.sort = sorts.then(|| Sort { axis: match g.way { Way::Down => Axis::Down, Way::Across if n.kind != "wrap" => Axis::Across, _ => Axis::Both }, group: g.board.clone().unwrap_or_default(), nest: false });
            pen.on.lasso = n.has("lasso");
            for id in [format!("{}.in", pen.id), pen.id.clone()] {
                self.out.hands.entry(id).or_default().extend(hands.clone());
            }
        }
        if let Part::Scroll { stick, .. } = &mut v.part {
            // It scrolls already.
            *stick |= n.has("stick");
            v.on.scroll = true;
            let hands = self.out.hands.get(&format!("{id}.in")).cloned().unwrap_or_default();
            self.out.hands.entry(id).or_default().extend(hands);
            if n.has("stick") {
                self.latest(n, i, v);
            }
            return;
        }
        let pen = holding(v, &none);
        let most = if n.has("virtual") { Some(400.) } else { n.has("stick").then_some(360.) };
        if most.is_some() || n.has("autoscroll") || pen.id == whole && (base.h.is_some() || base.max_h.is_some()) {
            self.scrolls(&g, pen, most);
        }
        if n.has("stick") {
            self.latest(n, i, v);
        }
    }

    /// Its items in columns of one width, flat in the view that sorts them or draws a rectangle over them.
    fn celled(&self, g: &Group, v: &mut View, grid: bool) {
        let Way::Cells(cols) = g.way else { return };
        let mut kids = vec![];
        fn flat(v: View, out: &mut Vec<View>) {
            if v.on.item.is_empty() && !v.kids.is_empty() { v.kids.into_iter().for_each(|k| flat(k, out)) } else { out.push(v) }
        }
        for k in std::mem::take(&mut v.kids) {
            if grid { flat(k, &mut kids) } else { kids.push(k) }
        }
        kids.retain(|k| !k.on.item.is_empty() || k.id == g.sub("none"));
        for k in &mut kids {
            for side in [1, 2] {
                k.style.paint.lines[side].take_if(|e| e.ink.is_none());
            }
        }
        // A last row that isn't full keeps its columns.
        let short = (cols - kids.len() % cols) % cols;
        kids.extend((0..short).map(|k| View::down(g.sub(&format!("pad.{k}")), 0., vec![])));
        let gap = match &v.part {
            Part::Flow { gap, .. } | Part::Grid { gap, .. } => *gap,
            _ => 0.,
        };
        (v.part, v.kids) = (Part::Grid { most: cols as u32, least: 1., gap, ruled: false }, kids);
    }

    /// Its items scroll in a box of their own height.
    fn scrolls(&self, g: &Group, pen: &mut View, most: Option<f32>) {
        let id = pen.id.clone();
        let mut inner = std::mem::replace(pen, View::new(&id, Part::Scroll { axis: Axis::Down, stick: g.has("stick") }));
        pen.style = std::mem::take(&mut inner.style);
        inner.style.pad = std::mem::take(&mut pen.style.pad);
        inner.id = format!("{id}.in");
        if pen.style.h.is_none() && pen.style.max_h.is_none() {
            pen.style.max_h = most.map(Len::Pt);
        }
        pen.on.scroll = most.is_some();
        pen.kids = vec![inner];
    }

    /// A log's way back to its newest line, once it's scrolled away from it; that line is said as it comes.
    fn latest(&mut self, n: &Rc<Node>, i: &In, v: &mut View) {
        let id = v.id.clone();
        let g = self.gather(n, i);
        let sight = self.ui.held(&g.sub("sight"));
        let last = g.items.last();
        let news = last.is_some_and(|o| !sight.words.is_empty() && sight.words != o.key);
        let away = sight.open;
        let scroll = std::mem::replace(v, View::new(format!("{id}.all"), Part::Over));
        v.style = Style { w: scroll.style.w, grow: scroll.style.grow, keep: scroll.style.keep, align: scroll.style.align, margin: scroll.style.margin, ..Style::default() };
        let of = find_view(&scroll, &|v| matches!(v.part, Part::Scroll { .. })).map(|v| v.id.clone()).unwrap_or(id);
        v.kids = vec![scroll];
        v.kids[0].style.margin = [0.; 4];
        let words = last.map(|o| reads(self.ui, &o.kids, &o.at)).unwrap_or_default();
        let said = self.words(g.sub("news"), words, self.sizes().small, None).said(|s| s.live = Some(false)).style(|s| {
            s.place = Some(Place { bottom: Some(Len::Pt(0.)), left: Some(Len::Pt(0.)), ..Place::default() });
            (s.w, s.h, s.clip) = (Some(Len::Pt(1.)), Some(Len::Pt(1.)), true);
            s.paint.opacity = Some(0.);
        });
        v.kids.push(said);
        if away {
            let key = self.key(&g.sub("latest"), KeyLook::Key, if news { "New messages" } else { "Jump to latest" }, "arrow-down").style(|s| {
                s.place = Some(Place { bottom: Some(Len::Pt(8.)), right: Some(Len::Pt(8.)), ..Place::default() });
            });
            self.on_press(&key.id, move |ui| ui.effect(Effect::End { view: of.clone() }));
            v.kids.push(key);
        }
    }

    /// Its rows on a wheel, the one in the middle its value.
    fn wheel(&mut self, n: &Rc<Node>, i: &In, v: &mut View) {
        let choices = self.ui.store.options(n, &i.at);
        if choices.is_empty() {
            return;
        }
        let id = self.id(n, i);
        let now = held(self.ui, n, &id);
        let value = choices.iter().find(|c| same(&c.value, &now) || c.name() == text(&now)).unwrap_or(&choices[0]).name();
        let named = [self.said(n, "label", i), self.label(n, i)].into_iter().find(|l| !l.is_empty()).unwrap_or_else(|| "Choose one".into());
        v.part = Part::Wheel { options: choices.iter().map(|c| self.choice(c)).collect(), value };
        v.kids.clear();
        v.said.label = named;
        if self.off(n, i) {
            return;
        }
        let (n, at) = (n.clone(), i.at.clone());
        self.hand(&id.clone(), move |ui, e| {
            if let Event::Change { value } = e {
                let value = typed(&choices, &text(value));
                if held(ui, &n, &id) != value {
                    let (own, name, to) = (n.clone(), id.clone(), value.clone());
                    told(ui, &n, &at, value, move |ui| keep(ui, &own, &name, to.clone()));
                }
            }
        });
    }
}

/// Whether there's a control in it, so it's a row with things to do rather than one choice.
fn holds_control(n: &Rc<Node>) -> bool {
    let mut any = false;
    n.each(&mut |k| any |= matches!(k.kind.as_str(), "button" | "toggle" | "switch" | "checkbox" | "slider" | "input" | "select" | "link" | "menu" | "popover") && !slides(k));
    any
}

fn any(v: &View, is: &impl Fn(&View) -> bool) -> bool {
    find_view(v, is).is_some()
}

fn find_view<'v>(v: &'v View, is: &impl Fn(&View) -> bool) -> Option<&'v View> {
    if is(v) { Some(v) } else { v.kids.iter().find_map(|k| find_view(k, is)) }
}

pub(super) fn within_mut<'v>(v: &'v mut View, id: &str) -> Option<&'v mut View> {
    if v.id == id { Some(v) } else { v.kids.iter_mut().find_map(|k| within_mut(k, id)) }
}

/// The view a group's items are the kids of: its own, or the body of a card.
fn holding<'v>(v: &'v mut View, none: &str) -> &'v mut View {
    let of = |v: &View| v.kids.iter().any(|k| !k.on.item.is_empty() || k.id == none);
    if of(v) {
        return v;
    }
    match v.kids.iter().position(|k| any(k, &of)) {
        Some(k) => holding(&mut v.kids[k], none),
        None => v,
    }
}

fn find_node(n: &Rc<Node>, key: &str) -> Option<Rc<Node>> {
    if n.key == key { Some(n.clone()) } else { n.kids.iter().find_map(|k| find_node(k, key)) }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::made::{Made, each as every};

    fn people() -> Value {
        json!({ "people": [{ "id": "ada", "name": "Ada Lovelace" }, { "id": "bea", "name": "Beatrice Shilling" }, { "id": "ben", "name": "Bén Nevis" }, { "id": "cec", "name": "Cecilia Payne" }] })
    }

    fn many(count: usize) -> Value {
        json!({ "rows": (0..count).map(|k| json!({ "id": format!("e{k}"), "name": format!("Row {k}") })).collect::<Vec<_>>() })
    }

    fn focus(m: &mut Made, id: &str) {
        m.send(id, Event::Focus { on: true });
    }

    /// Where the keyboard was last sent.
    fn sent(m: &Made) -> String {
        m.asked.iter().rev().find_map(|e| match e { Effect::Focus { view } => Some(view.clone()), _ => None }).unwrap_or_default()
    }

    fn told_last(m: &Made) -> Value {
        m.asked.iter().rev().find_map(|e| match e { Effect::Act { value, .. } | Effect::Ask { value, .. } => Some(value.clone()), _ => None }).unwrap_or_default()
    }

    fn say(m: &Made) -> String {
        m.asked.iter().rev().find_map(|e| match e { Effect::Say { text, .. } => Some(text.clone()), _ => None }).unwrap_or_default()
    }

    /// The items drawn in a view, in order.
    fn items(m: &mut Made, id: &str) -> Vec<String> {
        m.at(id).kids.iter().filter(|k| !k.on.item.is_empty()).map(|k| k.on.item.clone()).collect()
    }

    fn click(m: &mut Made, id: &str, with: &str) {
        m.send(id, Event::Press { mods: with.split('+').filter(|w| !w.is_empty()).map(str::to_string).collect() });
    }

    #[test]
    fn arrows_go_through_a_list_with_one_stop() {
        let mut m = Made::of("list +roving label:Settings\n  item \"General\" icon:settings\n  item \"Privacy\" icon:eye\n  item \"Network\" icon:wifi\n");
        let stops = |m: &mut Made| m.at("n1").kids.iter().map(|k| k.on.focus == Some(Focus::Tab)).collect::<Vec<_>>();
        assert_eq!(stops(&mut m), [true, false, false]);
        focus(&mut m, "n2.item");
        assert_eq!(m.at("n2.item").style.paint.bg.as_deref(), Some(crate::env::Look::default().hover.as_str()), "the one it's on is lit");
        m.key("n2.item", "ArrowDown");
        assert_eq!(sent(&m), "n3.item");
        focus(&mut m, "n3.item");
        assert_eq!(stops(&mut m), [false, true, false]);
        m.key("n3.item", "End");
        assert_eq!(sent(&m), "n4.item");
        m.key("n4.item", "ArrowDown");
        assert_eq!(sent(&m), "n2.item", "past the end is the start");
        let list = m.at("n1");
        assert_eq!((list.said.role, list.said.label.as_str()), (Some(Role::List), "Settings"));
        assert!(!m.at("n2.item").on.keys.contains(&"ArrowLeft".into()), "sideways is someone else's");
        let mut m = Made::of("row +roving loop:false\n  button \"Bold\" !bold\n  button \"Italic\" !italic\n");
        focus(&mut m, "n3");
        m.key("n3", "ArrowRight");
        assert_eq!(sent(&m), "", "it stops at its end");
        m.key("n3", "ArrowLeft");
        assert_eq!(sent(&m), "n2", "a key is its own item");
        m.press("n2");
        assert_eq!(m.calls().len(), 1);
    }

    #[test]
    fn letters_find_a_name() {
        let mut m = Made::with("list @people +typeahead\n  row\n    avatar ^name\n    text ^name grow\n", people());
        assert!(m.at("n1/ada/").on.letters);
        m.key("n1/ada/", "b");
        assert_eq!(sent(&m), "n1/bea/");
        m.key("n1/bea/", "b");
        assert_eq!(sent(&m), "n1/ben/", "the same letter goes on to the next");
        m.wait(600.);
        m.key("n1/ada/", "b");
        m.key("n1/bea/", "e");
        m.key("n1/bea/", "n");
        assert_eq!(sent(&m), "n1/ben/", "an accent is no matter");
        m.wait(600.);
        m.key("n1/ada/", "z");
        assert_eq!(sent(&m), "n1/ben/", "nothing starts with it");
        assert!(!Made::phone("list @people +typeahead\n  text ^name\n", people()).at("n1/ada/").on.letters);
    }

    #[test]
    fn one_is_chosen() {
        let jot = "col\n  list #plan @plans +select !pick =pro label:Plan\n    row\n      text ^name grow\n      text ^price :selected weight:bold\n";
        let data = json!({ "plans": [{ "id": "free", "name": "Hobby", "price": "$0" }, { "id": "pro", "name": "Pro", "price": "$20" }, { "id": 3, "name": "Team", "price": "$40" }] });
        let mut m = Made::with(jot, data.clone());
        let hover = Some(crate::env::Look::default().hover);
        assert_eq!((m.at("n2").said.role, m.at("n2/pro/").said.role), (Some(Role::ListBox), Some(Role::Option)));
        assert_eq!((m.at("n2/pro/").said.picked, m.at("n2/free/").said.picked), (Some(true), Some(false)));
        assert_eq!((m.at("n2/pro/").style.paint.bg, m.at("n2/free/").style.paint.bg), (hover, None));
        assert!(!m.at("n2").on.press, "the whole list is no key");
        m.press("n2/3/");
        assert_eq!((m.get("plan"), told_last(&m)), (json!(3), json!(3)), "as its row has it");
        m.answer(Ok(json!({})));
        m.press("n2/3/");
        assert_eq!(m.calls().len(), 1, "chosen again, it's no news");
        m.key("n2/free/", " ");
        assert_eq!((m.get("plan"), told_last(&m)), (json!("free"), json!("free")));

        let mut m = Made::with(&jot.replace("!pick", "?pick"), data);
        m.press("n2/free/");
        assert_eq!(m.get("plan"), json!("pro"), "it waits for the word");
        let Some(Effect::Ask { call, .. }) = m.asked.last().cloned() else { panic!("{:?}", m.asked) };
        m.ui.answered(&call, true, "");
        assert_eq!(m.get("plan"), json!("free"));

        let mut m = Made::with("list @people +select\n  text ^name\n", people());
        m.press("n1/bea/");
        assert_eq!(m.get("people_selected"), json!("bea"), "without a name of its own it's its collection's");
        let mut m = Made::of("list #side +select\n  item \"Left\"\n  item \"Right\" value:r\n");
        m.press("n2.item");
        assert_eq!(m.get("side"), json!("Left"));
        m.press("n3.item");
        assert_eq!(m.get("side"), json!("r"));
    }

    #[test]
    fn many_are_chosen() {
        let jot = "list #who @people +multiselect !select\n  text ^name\n";
        let mut m = Made::with(jot, people());
        click(&mut m, "n1/bea/", "");
        assert_eq!((m.get("who"), told_last(&m)), (json!(["bea"]), json!(["bea"])));
        click(&mut m, "n1/cec/", "shift");
        assert_eq!(m.get("who"), json!(["bea", "ben", "cec"]));
        click(&mut m, "n1/ada/", "shift");
        assert_eq!(m.get("who"), json!(["ada", "bea"]), "from the same one, the other way");
        click(&mut m, "n1/cec/", "mod");
        assert_eq!(m.get("who"), json!(["ada", "bea", "cec"]));
        click(&mut m, "n1/ada/", "mod");
        assert_eq!(m.get("who"), json!(["bea", "cec"]));
        m.key("n1/ada/", "mod+a");
        assert_eq!(m.get("who").as_array().map(Vec::len), Some(4));
        assert!(m.at("n1/ada/").on.keys.contains(&"Escape".into()));
        m.key("n1/ada/", "Escape");
        assert_eq!(m.get("who"), json!([]));
        assert!(!m.at("n1/ada/").on.keys.contains(&"Escape".into()), "with none picked it's for what's round it");
        focus(&mut m, "n1/ada/");
        m.key("n1/ada/", " ");
        m.key("n1/ada/", "shift+ArrowDown");
        assert_eq!((m.get("who"), sent(&m)), (json!(["ada", "bea"]), "n1/bea/".into()));
        let mut m = Made::phone(jot, people());
        m.press("n1/bea/");
        m.press("n1/ada/");
        assert_eq!(m.get("who"), json!(["bea", "ada"]), "each tap is one more");
        m.press("n1/bea/");
        assert_eq!(m.get("who"), json!(["ada"]));
        assert_eq!(m.at("n1/ada/").style.min_h, Some(Len::Pt(44.)));
    }

    #[test]
    fn rows_are_put_in_order() {
        let jot = "list @people +sortable !reorder\n  text ^name\n";
        let mut m = Made::with(jot, people());
        assert_eq!(m.at("n1").on.sort, Some(Sort { axis: Axis::Down, group: String::new(), nest: false }));
        m.send("n1", Event::Moved { item: "ada".into(), from: "n1".into(), index: 2 });
        assert_eq!(items(&mut m, "n1"), ["bea", "ben", "ada", "cec"]);
        assert_eq!(told_last(&m), json!(["bea", "ben", "ada", "cec"]));
        assert_eq!(m.get("people")[2]["name"], json!("Ada Lovelace"));
        m.answer(Ok(json!({})));
        m.key("n1/ada/", " ");
        assert_eq!(say(&m), "Picked up Ada Lovelace, position 3 of 4.");
        m.key("n1/ada/", "ArrowUp");
        assert_eq!((items(&mut m, "n1"), say(&m)), (vec!["bea".into(), "ada".into(), "ben".into(), "cec".into()], "Ada Lovelace, position 2 of 4.".into()));
        assert_eq!(m.calls().len(), 1, "it's only held there");
        m.key("n1/ada/", "Escape");
        assert_eq!((items(&mut m, "n1"), say(&m)), (vec!["bea".into(), "ben".into(), "ada".into(), "cec".into()], "Moved Ada Lovelace back to position 3 of 4.".into()));
        m.key("n1/ada/", "Enter");
        m.key("n1/ada/", "Home");
        m.key("n1/ada/", " ");
        assert_eq!((told_last(&m), sent(&m)), (json!(["ada", "bea", "ben", "cec"]), "n1/ada/".into()));
        m.answer(Ok(json!({})));
        m.key("n1/ada/", "alt+ArrowDown");
        assert_eq!(told_last(&m), json!(["bea", "ada", "ben", "cec"]));

        let mut m = Made::with(&jot.replace("+sortable", "+sortable filter:\"Be\""), people());
        m.send("n1", Event::Moved { item: "ben".into(), from: "n1".into(), index: 0 });
        assert_eq!(m.get("people").as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap()).collect::<Vec<_>>().last(), Some(&"cec"), "what isn't shown stays after");
        let mut m = Made::of("list +sortable !reorder\n  text \"One\"\n  text \"Two\"\n");
        m.key("n2.item", "alt+ArrowDown");
        assert_eq!((m.words(), told_last(&m)), ("Two\nOne".into(), json!(["n3", "n2"])));
    }

    #[test]
    fn tiles_go_both_ways() {
        let mut m = Made::with("list @rows +grid +multiselect cols:4 orient:grid\n  col\n    text ^name\n", many(10));
        let v = m.at("n1");
        assert!(matches!(v.part, Part::Grid { most: 4, .. }));
        assert_eq!(v.kids.len(), 12, "the last row keeps its columns");
        for (from, key, to) in [("e1", "ArrowDown", "e5"), ("e5", "ArrowLeft", "e4"), ("e5", "End", "e7"), ("e5", "mod+End", "e9"), ("e9", "ArrowUp", "e5")] {
            m.key(&format!("n1/{from}/"), key);
            assert_eq!(sent(&m), format!("n1/{to}/"), "{key} from {from}");
        }
        let before = m.asked.len();
        m.key("n1/e4/", "ArrowLeft");
        m.key("n1/e8/", "ArrowDown");
        assert_eq!(m.asked.len(), before, "an edge is an edge");
        m.key("n1/e4/", " ");
        assert_eq!(m.get("rows_selected"), json!(["e4"]));
        let mut m = Made::with("grid @rows +sortable cols:3\n  text ^name\n", many(5));
        assert_eq!(items(&mut m, "n1").len(), 5, "flat, so each can go anywhere");
    }

    #[test]
    fn an_arrow_goes_to_the_nearest() {
        let mut m = Made::with("wrap @rows +spatial +select\n  text ^name\n", many(4));
        // Two wide ones over two narrow.
        for (id, x, y, w) in [("e0", 0., 0., 100.), ("e1", 110., 0., 100.), ("e2", 0., 40., 40.), ("e3", 50., 40., 40.)] {
            assert!(m.at(&format!("n1/{id}/")).on.size);
            m.send(&format!("n1/{id}/"), Event::Size { x, y, w, h: 30. });
        }
        for (from, key, to) in [("e0", "ArrowRight", "e1"), ("e1", "ArrowDown", "e3"), ("e2", "ArrowRight", "e3"), ("e2", "ArrowUp", "e0")] {
            m.key(&format!("n1/{from}/"), key);
            assert_eq!(sent(&m), format!("n1/{to}/"), "{key} from {from}");
        }
    }

    #[test]
    fn a_card_goes_to_another_list() {
        let jot = "row\n  list @todo +transfer group:work label:\"To do\" !move\n    text ^t\n  list @doing +transfer group:work label:Doing !move\n    text ^t\n  list @done +transfer group:work label:Done\n    text ^t\n";
        let data = json!({ "todo": [{ "id": "k1", "t": "Domain" }, { "id": "k2", "t": "Readme" }], "doing": [{ "id": "k4", "t": "Gallery" }], "done": [] });
        let mut m = Made::with(jot, data.clone());
        assert_eq!(m.at("n4").on.sort.unwrap().group, "work");
        assert!(m.at("n6").on.sort.is_some(), "an empty one can be dropped in");
        m.send("n4", Event::Moved { item: "k1".into(), from: "n2".into(), index: 1 });
        assert_eq!((items(&mut m, "n2"), items(&mut m, "n4")), (vec!["k2".to_string()], vec!["k4".into(), "k1".into()]));
        assert_eq!(told_last(&m), json!({ "item": { "id": "k1", "t": "Domain" }, "from": "todo", "to": "doing", "index": 1 }));
        assert_eq!(m.calls().len(), 2, "both lists say so");

        let mut m = Made::with(jot, data.clone());
        focus(&mut m, "n2/k2/");
        m.key("n2/k2/", " ");
        m.key("n2/k2/", "ArrowRight");
        assert_eq!((items(&mut m, "n2"), items(&mut m, "n4")), (vec!["k1".to_string()], vec!["k4".into(), "k2".into()]));
        assert_eq!(say(&m), "Readme, Doing, position 2 of 2.");
        m.key("n2/k2/", "Escape");
        assert_eq!((items(&mut m, "n2").len(), m.calls().len()), (2, 0));
        m.key("n2/k2/", " ");
        m.key("n2/k2/", "ArrowRight");
        m.key("n2/k2/", "ArrowUp");
        m.key("n2/k2/", "Enter");
        assert_eq!((items(&mut m, "n4"), sent(&m)), (vec!["k2".to_string(), "k4".into()], "n4/k2/".into()));
        m.key("n4/k4/", "alt+ArrowRight");
        assert_eq!((m.get("done"), sent(&m)), (json!([{ "id": "k4", "t": "Gallery" }]), "n6/k4/".into()));

        let mut m = Made::with(&jot.replacen("!move", "?move", 1), data);
        m.send("n4", Event::Moved { item: "k1".into(), from: "n2".into(), index: 0 });
        assert_eq!(items(&mut m, "n2").len(), 2, "it waits for the word");
        let call = m.asked.iter().find_map(|e| match e { Effect::Ask { call, .. } => Some(call.clone()), _ => None }).unwrap();
        m.ui.answered(&call, true, "");
        assert_eq!(items(&mut m, "n4"), ["k1", "k4"]);
    }

    #[test]
    fn a_rectangle_picks_what_it_touches() {
        let mut m = Made::with("wrap #hit @rows +multiselect +lasso !pick\n  text ^name\n", many(5));
        assert!(m.at("n1").on.lasso);
        let draw = |m: &mut Made, items: &[&str], add: bool| m.send("n1", Event::Lasso { items: items.iter().map(|s| s.to_string()).collect(), add });
        draw(&mut m, &[], false);
        draw(&mut m, &["e1"], false);
        draw(&mut m, &["e1", "e2"], false);
        assert_eq!((m.get("hit"), m.calls().len()), (json!(["e1", "e2"]), 0), "drawn as it goes, told once it rests");
        m.wait(400.);
        assert_eq!((told_last(&m), m.calls().len()), (json!(["e1", "e2"]), 1));
        draw(&mut m, &[], true);
        draw(&mut m, &["e4", "e3"], true);
        draw(&mut m, &["e4"], true);
        assert_eq!(m.get("hit"), json!(["e1", "e2", "e4"]));
        draw(&mut m, &[], false);
        assert_eq!(m.get("hit"), json!([]), "a press on empty room lets go");
    }

    #[test]
    fn a_long_list_draws_what_is_in_sight() {
        let mut m = Made::with("list @rows +virtual +multiselect h:[320px]\n  text ^name\n", many(10_000));
        assert!(matches!(m.at("n1").part, Part::Scroll { .. }) && m.at("n1").style.h == Some(Len::Pt(320.)));
        assert_eq!(items(&mut m, "n1.in").len(), 24);
        m.send("n1/e0/", Event::Size { x: 0., y: 0., w: 300., h: 32. });
        m.send("n1", Event::Scroll { x: 0., y: 3200., w: 300., h: 320., inner_w: 300., inner_h: 320_000. });
        let drawn = items(&mut m, "n1.in");
        assert_eq!((drawn.first().unwrap().as_str(), drawn.len()), ("e94", 22));
        assert_eq!(m.at("n1.above").style.h, Some(Len::Pt(94. * 32.)));
        assert_eq!(m.at("n1.below").style.h, Some(Len::Pt((10_000. - 116.) * 32.)));
        let rev = m.ui.rev();
        m.send("n1", Event::Scroll { x: 0., y: 3201., w: 300., h: 319., inner_w: 300., inner_h: 320_000. });
        assert_eq!(m.ui.rev(), rev, "nothing's drawn again for less than a row");
        m.key("n1/e100/", "End");
        assert_eq!(sent(&m), "n1/e9999/");
        assert!(m.there("n1/e9999/"), "drawn before the keyboard goes there");
        m.key("n1/e9999/", "mod+a");
        assert_eq!(m.get("rows_selected").as_array().unwrap().len(), 10_000);
        let mut m = Made::with("list @rows +virtual\n  text ^name\n", many(100));
        assert_eq!(m.at("n1").style.max_h, Some(Len::Pt(400.)));
    }

    #[test]
    fn a_log_follows_its_end() {
        let mut m = Made::with("list @rows +stick h:[260px]\n  text ^name\n", many(8));
        assert!(matches!(m.at("n1").part, Part::Scroll { stick: true, .. }));
        let scroll = |m: &mut Made, y: f32| m.send("n1", Event::Scroll { x: 0., y, w: 300., h: 260., inner_w: 300., inner_h: 800. });
        scroll(&mut m, 540.);
        assert!(!m.there("n1.latest"));
        scroll(&mut m, 100.);
        assert_eq!(crate::made::says(&m.at("n1.latest.t")), "Jump to latest");
        m.ui.data("/rows", many(9)["rows"].clone());
        assert_eq!(crate::made::says(&m.at("n1.latest.t")), "New messages");
        let news = m.at("n1.news");
        assert_eq!((crate::made::says(&news), news.said.live), ("Row 8".into(), Some(false)));
        let asked = m.press("n1.latest");
        assert_eq!(asked, [Effect::End { view: "n1".into() }]);
        let mut m = Made::with("scroll +stick h:[200px]\n  text \"One\"\n", json!({}));
        assert!(matches!(m.at("n1").part, Part::Scroll { stick: true, .. }), "one that scrolls already isn't in another");
        assert!(!matches!(m.at("n1.in").part, Part::Scroll { .. }));
    }

    #[test]
    fn a_wheel_holds_the_one_in_the_middle() {
        let data = json!({ "hours": [{ "id": "6", "label": "06" }, { "id": "7", "label": "07" }, { "id": 8, "label": "08" }] });
        let mut m = Made::with("col\n  list #hour @hours +wheel =7 !set\n    text ^label\n", data);
        let Part::Wheel { options, value } = m.at("n2").part else { panic!("{}", m.outline()) };
        assert_eq!((value.as_str(), options[0].label.as_str()), ("7", "06"));
        m.change("n2", json!("8"));
        assert_eq!((m.get("hour"), told_last(&m)), (json!(8), json!(8)));
    }

    #[test]
    fn a_row_slides_to_its_actions() {
        let jot = "list @people +swipe +recover\n  col\n    text ^name\n  button \"Archive\" icon:check swipe !archive\n  button \"Remove\" swipe:start tone:danger !remove\n";
        for mut m in [Made::with(jot, people()), Made::phone(jot, people())] {
            let Part::Swipe { end, start } = m.at("n1/ada/.swipe").part else { panic!("{}", m.outline()) };
            assert_eq!((end[0].label.as_str(), start[0].label.as_str(), start[0].danger), ("Archive", "Remove", true));
            assert!(!m.there("n1/ada/n4"), "they're under it, not in it");
            m.choose("n1/bea/.swipe", "n4");
            let Some(Effect::Act { action, item, .. }) = m.asked.last() else { panic!() };
            assert_eq!((action.as_str(), &item["id"]), ("archive", &json!("bea")));
        }
        let mut m = Made::with(jot, people());
        m.key("n1/ada/", "ArrowLeft");
        assert_eq!(sent(&m), "n1/ada/n4", "by keys, they're at its end");
        m.press("n1/ada/n4");
        assert_eq!(m.calls()[0].0, "archive");
        m.key("n1/ada/", "Escape");
        assert!(!m.there("n1/ada/n4") && sent(&m) == "n1/ada/");
    }

    #[test]
    fn a_rows_own_line_leaves_its_swipe_keys_out() {
        let mut m = Made::with("list @people +swipe\n  row\n    text ^name grow\n    button \"Remove\" swipe tone:danger !remove\n", people());
        assert!(matches!(m.at("n1/ada/.swipe").part, Part::Swipe { .. }));
        assert!(!m.there("n1/ada/n4"), "{}", m.outline());
        m.key("n1/ada/", "ArrowLeft");
        assert!(m.there("n1/ada/n4"), "asked for by a key, they're at its end");
    }

    #[test]
    fn an_item_is_renamed_in_place() {
        let jot = "list @people +editable field:name !rename\n  row\n    text ^name grow\n";
        let mut m = Made::with(jot, people());
        m.key("n1/ada/", "F2");
        let id = "n1/ada/.edit";
        assert!(matches!(m.at(id).part, Part::Field(Field { value, first: true, .. }) if value == "Ada Lovelace"));
        assert!(m.at("n1/ada/").on.keys.is_empty(), "its keys are the field's now");
        m.change(id, json!("Ada L"));
        m.key(id, "Escape");
        assert_eq!((m.get("people")[0]["name"].clone(), sent(&m)), (json!("Ada Lovelace"), "n1/ada/".into()));
        m.send("n1/ada/", Event::Double);
        m.commit(id, json!(" Ada King "));
        assert_eq!(m.get("people")[0]["name"], json!("Ada King"));
        assert_eq!(told_last(&m), json!({ "id": "ada", "field": "name", "value": "Ada King", "item": { "id": "ada", "name": "Ada King" } }));
        m.answer(Ok(json!({})));
        m.key("n1/bea/", "Enter");
        m.change("n1/bea/.edit", json!("Bea"));
        m.send("n1/bea/.edit", Event::Focus { on: false });
        assert_eq!(m.get("people")[1]["name"], json!("Bea"), "left, it's kept");
        m.key("n1/bea/", "Enter");
        m.commit("n1/bea/.edit", json!(" "));
        assert_eq!((m.get("people")[1]["name"].clone(), m.calls().len()), (json!("Bea"), 2), "no name is no change");
        assert!(Made::phone(jot, people()).at("n1/ada/").on.double, "two taps on a phone");
    }

    #[test]
    fn the_keyboard_stays_when_its_row_goes() {
        let jot = "list @people +roving\n  row\n    text ^name grow\n    button icon:trash label:Delete !remove\n";
        let without = |gone: &[&str]| Value::Array(people()["people"].as_array().unwrap().iter().filter(|r| !gone.contains(&r["id"].as_str().unwrap())).cloned().collect());
        let mut m = Made::with(jot, people());
        focus(&mut m, "n1/bea/");
        focus(&mut m, "n1/bea/n4");
        m.key("n1/bea/n4", "Enter");
        assert_eq!(m.calls().len(), 1, "a key in a row keeps its own Enter");
        let mut asked = m.ui.data("/people", without(&["bea"]));
        assert_eq!(asked.pop(), Some(Effect::Focus { view: "n1/ben/".into() }), "the one after it");
        focus(&mut m, "n1/cec/");
        let mut asked = m.ui.data("/people", without(&["bea", "cec"]));
        assert_eq!(asked.pop(), Some(Effect::Focus { view: "n1/ben/".into() }), "the last one's is before it");
        let mut m = Made::with(&jot.replace("+roving", "+roving recover:false"), people());
        focus(&mut m, "n1/bea/");
        m.key("n1/bea/", "Home");
        assert!(!m.ui.data("/people", without(&["bea"])).iter().any(|e| matches!(e, Effect::Focus { .. })));
    }

    #[test]
    fn a_short_list_scrolls_as_a_row_is_dragged() {
        let mut m = Made::with("list @rows +sortable +autoscroll h:[200px] !reorder\n  text ^name\n", many(24));
        assert!(matches!(m.at("n1").part, Part::Scroll { .. }) && m.at("n1.in").on.sort.is_some());
        m.send("n1.in", Event::Moved { item: "e0".into(), from: "n1.in".into(), index: 1 });
        assert_eq!(items(&mut m, "n1.in")[..2], ["e1", "e0"]);
    }

    #[test]
    fn all_of_them_at_once() {
        let jot = "list #picked @people +roving +typeahead +sortable +multiselect +swipe +editable +recover +autoscroll +lasso +virtual +stick +transfer group:solo field:name h:[260px] !change\n  row\n    text ^name grow\n    button \"Remove\" swipe tone:danger !remove\n";
        let mut m = Made::with(jot, people());
        m.press("n1/bea/");
        m.key("n1/bea/", "alt+ArrowUp");
        assert_eq!((m.get("picked"), items(&mut m, "n1.in")[0].clone()), (json!(["bea"]), "bea".into()));
        let mut ids = BTreeSet::new();
        every(&m.view(), &mut |v| assert!(ids.insert(v.id.clone()), "two are #{}", v.id));
    }

    #[test]
    fn off_it_answers_to_nothing() {
        let mut m = Made::with("list #who @people +select +sortable disabled\n  text ^name\n", people());
        let one = m.at("n1/ada/");
        assert!(!one.on.press && one.on.keys.is_empty() && m.at("n1").on.sort.is_none());
        m.press("n1/ada/");
        assert_eq!(m.get("who"), Value::Null);
    }
}
