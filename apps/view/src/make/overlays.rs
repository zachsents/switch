//! What opens over the rest, or in place: popovers, menus, dialogs, toasts, accordions, carousels.

use jot_runtime::value::num;

use super::controls::{flip, key_look, key_size};
use super::layout::boxed;
use super::traits::spelled;
use super::*;
use crate::event::Effect;

/// How long what opened under a pointer stays open whatever's pressed, ms: the press that follows it there is
/// not to shut it.
const JUST: f64 = 500.;

/// The `#id` a key opens and shuts.
fn opens(n: &Node) -> Option<&str> {
    n.prop("toggles").or(n.prop("opens")).and_then(Expr::data)
}

/// Opens or shuts it, its actions told (asked first, when they ask).
fn turn(ui: &mut Ui, n: &Rc<Node>, at: &At, on: bool) {
    if truthy(&ui.value(n, at)) != on {
        choose(ui, n, at, Value::Bool(on));
    }
}

/// A key flipped a `#id`: a dialog it opens or shuts tells its own actions, as when it's done by hand.
pub(super) fn turned(ui: &mut Ui, id: &str, v: Value) {
    let mut own = None;
    if let Some(root) = &ui.tree.root {
        root.each(&mut |n| {
            if n.id.as_deref() == Some(id) && matches!(n.kind.as_str(), "dialog" | "drawer") && !n.events.is_empty() {
                own = Some(n.clone());
            }
        });
    }
    match own {
        Some(n) => choose(ui, &n, &At::default(), v),
        None => ui.set(id, v),
    }
}

/// Goes where a link goes, and does what else it does.
fn follow(ui: &mut Ui, n: &Rc<Node>, at: &At) {
    if n.prop("href").is_none() {
        let url = ui.store.said(n, "url", at);
        if !url.is_empty() {
            ui.open(&url);
        }
    }
    press(ui, n, at);
}

/// What its last call said went wrong is no longer news.
fn forget(ui: &mut Ui, name: &str) {
    if !ui.pending(name) {
        ui.busy.remove(name);
    }
}

/// Which side it opens on: `> popup :above`.
fn side(n: &Node, or: Side) -> Side {
    match n.part("popup").and_then(|p| p.place) {
        Some(jot_runtime::Place::Top) => Side::Top,
        Some(jot_runtime::Place::Bottom) => Side::Bottom,
        Some(jot_runtime::Place::Left) => Side::Left,
        Some(jot_runtime::Place::Right) => Side::Right,
        None => or,
    }
}

/// Every item of a menu, and of the menus in it.
fn each_item<'m>(items: &'m [MenuItem], f: &mut impl FnMut(&'m MenuItem)) {
    for m in items {
        f(m);
        each_item(&m.items, f);
    }
}

/// What an item of a menu does: its element, or the menu's own for a row no element says, where that reads from, and
/// what the menu's actions hear.
struct Act {
    node: Rc<Node>,
    at: At,
    value: Value,
}

/// What the item with an id says.
fn item_said(items: &[MenuItem], id: &str) -> Option<String> {
    let mut said = None;
    each_item(items, &mut |m| {
        if m.id == id {
            said = Some(m.label.clone());
        }
    });
    said
}

/// The views in it that take a press, in order; what isn't out (a popup, a menu) isn't counted.
fn pressed<'v>(v: &'v mut View, out: &mut Vec<&'v mut View>) {
    let key = matches!(v.part, Part::Key { .. } | Part::Switch { .. } | Part::Check { .. }) || v.on.press;
    if key {
        if !v.said.off {
            out.push(v);
        }
        return;
    }
    let most = match v.part {
        Part::Popup { .. } | Part::Menu { .. } => 1,
        Part::Modal { .. } | Part::Toast { .. } => 0,
        _ => v.kids.len(),
    };
    v.kids.iter_mut().take(most).for_each(|k| pressed(k, out));
}

/// A drawer's rests, `snap:[0.4,0.9]`: shares of the screen, or points.
fn snaps(said: &str) -> Vec<f32> {
    said.trim_matches(['[', ']'])
        .split([',', '|', ' '])
        .filter_map(|w| {
            let w = w.trim();
            match (w.strip_suffix('%'), w.strip_suffix("rem")) {
                (Some(p), _) => p.parse::<f32>().ok().map(|p| p / 100.),
                (_, Some(r)) => r.parse::<f32>().ok().map(|r| r * 16.),
                _ => w.trim_end_matches("px").parse().ok(),
            }
        })
        .filter(|s| *s > 0.)
        .collect()
}

impl Cx<'_> {
    // ---------------------------------------------------------------- pieces

    /// The key that opens something: its `trigger:`, else its own words, with its glyph; with neither, `more`.
    fn trigger(&mut self, n: &Rc<Node>, i: &In, t: &Tokens, none: &str) -> View {
        let id = self.id(n, i);
        let words = if n.prop("trigger").is_some() { self.said(n, "trigger", i) } else { self.label(n, i) };
        let glyph = self.said(n, "icon", i);
        let mut v = if words.is_empty() {
            let name = Some(self.said(n, "label", i)).filter(|l| !l.is_empty()).unwrap_or_else(|| none.into());
            self.only(&id, if glyph.is_empty() { "more" } else { &glyph }, &name)
        } else {
            self.key(&id, key_look(t, false), &words, &glyph)
        };
        if let Part::Key { size, busy, .. } = &mut v.part {
            (*size, *busy) = (key_size(t), self.ui.pending(&id));
        }
        self.out.shows = true;
        v
    }

    /// Draws what opens whether it's open or not (it's still in sight as it goes); shut, nothing in it takes the
    /// keyboard, keeps time or is built.
    fn hushed<T>(&mut self, open: bool, make: impl FnOnce(&mut Self) -> T) -> T {
        let (due, shows, keen, builds, soon) = (self.out.due, self.out.shows, self.out.keen.clone(), self.out.builds.len(), self.out.soon.len());
        let made = make(self);
        if !open {
            self.out.builds.truncate(builds);
            self.out.soon.truncate(soon);
            (self.out.due, self.out.shows, self.out.keen) = (due, shows, keen);
        }
        made
    }

    /// The rows it draws its kids for. A `^field` that's its words or whether it's open (`item ^question`) is no
    /// list of them.
    fn rows(&self, n: &Node, i: &In) -> Option<Vec<Item>> {
        let list = n.bind.is_some() || n.value.as_ref().is_some_and(|e| self.ui.store.eval(e, &i.at).is_array());
        self.repeats(n, i).filter(|_| list)
    }

    fn held_kids(&mut self, n: &Rc<Node>, i: &In) -> Vec<View> {
        if self.rows(n, i).is_none() && self.repeats(n, i).is_some() { self.each(&n.kids, i) } else { self.kids(n, i) }
    }

    /// What it holds, down the frame it opens in, dressed as its `part` asks.
    fn inside(&mut self, n: &Rc<Node>, i: &In, part: &str, open: bool) -> Option<View> {
        let t = self.part(n, part, i, if open { &["open"] } else { &[] });
        let inner = In { flush: !boxed(&t), ..i.framed() };
        let mut kids = self.hushed(open, |cx| cx.held_kids(n, &inner));
        self.regions(&mut kids, false);
        if kids.is_empty() {
            return None;
        }
        let gap = self.apart(&mut kids, t.space("gap").unwrap_or(0.), inner.flush);
        let mut v = View::down(format!("{}.in", self.id(n, i)), gap, kids);
        t.frame(&mut v.style, &self.look);
        Some(v)
    }

    /// A key and what floats by it.
    fn popup(&self, id: &str, (by, align): (Side, Align), open: bool, hover: bool, key: View, inside: Option<View>) -> View {
        let mut v = View::new(format!("{id}.popup"), Part::Popup { open: open && inside.is_some(), side: by, align, hover, match_width: false, delay: 0 });
        // Where it sits on its line is the whole's.
        v.style.align = key.style.align;
        v.style.margin = key.style.margin;
        v.kids = vec![key.style(|s| (s.align, s.margin) = (None, [0.; 4]))];
        v.kids.extend(inside);
        v
    }

    /// The buttons in what opens that shut it once what they do is done: those that say `close`, and in a dialog
    /// those with an action.
    fn shutting(&mut self, n: &Rc<Node>, i: &In, inside: &View, acting: bool) {
        fn buttons<'n>(n: &'n Node, out: &mut HashMap<&'n str, &'n Node>) {
            for k in n.kids.iter().filter(|k| !matches!(k.kind.as_str(), "dialog" | "alert" | "drawer")) {
                if k.kind == "button" {
                    out.insert(&k.key, k);
                }
                buttons(k, out);
            }
        }
        let mut all = HashMap::new();
        buttons(n, &mut all);
        let shuts = |b: &Node| self.on(b, "close", i) || (acting && (!b.events.is_empty() || b.prop("action").is_some()));
        all.retain(|_, b| shuts(b));
        if all.is_empty() {
            return;
        }
        let (n, at) = (n.clone(), i.at.clone());
        let then = when_done(move |ui, _| turn(ui, &n, &at, false));
        let mut views = vec![inside];
        while let Some(v) = views.pop() {
            if v.id.rsplit('/').next().is_some_and(|key| all.contains_key(key)) {
                self.out.shuts.insert(v.id.clone(), then.clone());
            }
            views.extend(&v.kids);
        }
    }

    /// The arrows, Home and End go from one of these keys to the next. As `one` Tab stop, the keyboard comes back to
    /// the key it left.
    fn roving(&mut self, id: &str, keys: Vec<&mut View>, down: bool, one: bool) {
        let names: Rc<Vec<String>> = Rc::new(keys.iter().map(|k| k.id.clone()).collect());
        let last = self.ui.held(id).at.as_ref().and_then(|at| names.iter().position(|n| n == at)).unwrap_or(0);
        for (k, key) in keys.into_iter().enumerate() {
            if one {
                key.on.focus = Some(if k == last { Focus::Tab } else { Focus::Quiet });
            }
            key.on.keys.extend([if down { "ArrowUp" } else { "ArrowLeft" }, if down { "ArrowDown" } else { "ArrowRight" }, "Home", "End"].map(str::to_string));
            let (id, names, name) = (id.to_string(), names.clone(), key.id.clone());
            self.hand(&key.id, move |ui, e| match e {
                Event::Focus { on: true } if one && ui.held(&id).at.as_ref() != Some(&name) => ui.hold(&id).at = Some(name.clone()),
                Event::Key { key } => {
                    let to = match key.as_str() {
                        "ArrowUp" | "ArrowLeft" => (k + names.len() - 1) % names.len(),
                        "ArrowDown" | "ArrowRight" => (k + 1) % names.len(),
                        "Home" => 0,
                        "End" => names.len() - 1,
                        _ => return,
                    };
                    ui.hold(&id).at = Some(names[to].clone());
                    ui.effect(Effect::Focus { view: names[to].clone() });
                }
                _ => {}
            });
        }
    }

    // ---------------------------------------------------------------- by a key

    /// A key, and anything at all floating by it.
    pub fn popover(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let open = truthy(&self.value(n, i));
        let key = self.trigger(n, i, t, "More").said(|s| s.open = Some(open));
        let inside = self.inside(n, i, "popup", open).map(|v| v.said(|s| (s.role, s.label) = (Some(Role::Dialog), self.name(n, i))));
        if let Some(v) = &inside {
            self.shutting(n, i, v, false);
        }
        if !self.off(n, i) {
            let (k, at) = (n.clone(), i.at.clone());
            self.on_press(&id, move |ui| {
                let now = truthy(&ui.value(&k, &at));
                turn(ui, &k, &at, !now);
            });
        }
        let v = self.popup(&id, (side(n, Side::Bottom), Align::Start), open, false, key, inside);
        self.put_away(&v.id, n, i);
        Some(self.placed(i, v))
    }

    /// A press away, or Escape, shuts it.
    fn put_away(&mut self, view: &str, n: &Rc<Node>, i: &In) {
        let (n, at) = (n.clone(), i.at.clone());
        self.hand(view, move |ui, e| {
            if matches!(e, Event::Dismiss) {
                turn(ui, &n, &at, false);
            }
        });
    }

    /// A link, and what it's to by it while the pointer rests there. Where there's no pointer, a press shows it, and
    /// the way on is in it.
    pub fn hovercard(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let href = ["href", "url"].iter().map(|k| self.said(n, k, i)).find(|s| !s.is_empty()).unwrap_or_default();
        let words = Some(self.label(n, i)).filter(|l| !l.is_empty()).unwrap_or_else(|| href.clone());
        if words.is_empty() {
            return None;
        }
        let open = truthy(&self.value(n, i));
        let shows = self.phone() || href.is_empty();
        // What only goes to a page is the client's to open.
        let page = (!shows && n.events.is_empty()).then(|| jot_runtime::inline::safe(&href)).flatten();
        let s = self.sizes();
        // A phone's flat key is underlined, as a link is.
        let mut link = if self.phone() { self.key(&id, KeyLook::Flat, &words, "") } else { self.lettered(id.clone(), vec![Run { t: words.clone(), href: page.clone(), ..Run::default() }], t, s.body, None) };
        let mut inside = self.inside(n, i, "popup", open);
        if self.phone() && !href.is_empty() && let Some(v) = &mut inside {
            let go = self.key(&format!("{id}.go"), KeyLook::Flat, "Open", "external").said(|s| s.role = Some(Role::Link));
            v.kids.push(self.placed(&i.framed(), go));
            let (n, at) = (n.clone(), i.at.clone());
            self.on_press(&format!("{id}.go"), move |ui| {
                ui.put(&n, &at, Value::Bool(false));
                follow(ui, &n, &at);
            });
        }
        if page.is_none() && !self.off(n, i) {
            link.on.press = !self.phone();
            link.said.role = Some(Role::Link);
            let (n, at, pop) = (n.clone(), i.at.clone(), format!("{id}.popup"));
            self.on_press(&id, move |ui| {
                if shows && ui.now - ui.held(&pop).n > JUST {
                    let now = truthy(&ui.value(&n, &at));
                    ui.put(&n, &at, Value::Bool(!now));
                }
                if !shows || n.prop("href").or(n.prop("url")).is_none() {
                    follow(ui, &n, &at);
                }
            });
        }
        let mut v = self.popup(&id, (side(n, Side::Bottom), Align::Start), open, true, link, inside);
        if let (Part::Popup { delay, .. }, Some(ms)) = (&mut v.part, self.num(n, "delay", i)) {
            *delay = ms.clamp(0., 10_000.) as u32;
        }
        let (n, at, pop) = (n.clone(), i.at.clone(), v.id.clone());
        self.hand(&v.id, move |ui, e| match e {
            Event::Open => {
                ui.hold(&pop).n = ui.now;
                ui.put(&n, &at, Value::Bool(true));
            }
            Event::Dismiss => ui.put(&n, &at, Value::Bool(false)),
            _ => {}
        });
        let y = self.room(if self.phone() { s.key } else { s.body.line });
        Some(self.placed(i, v).style(|st| if i.alone() { (st.margin[0], st.margin[2]) = (y, y) }))
    }

    /// One child with words that show while the pointer rests on it; alone, a key that says them.
    pub fn tooltip(&mut self, n: &Rc<Node>, i: &In) -> Option<View> {
        let id = self.id(n, i);
        let words = self.label(n, i);
        if let Some(kid) = n.kids.iter().find(|k| self.drawn(k)) {
            let mut v = self.node(kid, i)?;
            let name = self.id(kid, i);
            let own = own(&mut v, &name);
            if matches!(own.part, Part::Key { .. }) && self.label(kid, i).is_empty() {
                own.said.label = words.clone();
            }
            // What went wrong with it matters more.
            if self.ui.error(&name).is_empty() && !words.is_empty() {
                own.tip = Some(words);
            }
            return Some(v);
        }
        if words.is_empty() {
            return None;
        }
        let open = truthy(&self.value(n, i));
        let mut key = self.only(&id, "info", "More info").said(|s| s.hint = words.clone());
        key.tip = Some(words.clone());
        let framed = i.framed();
        let s = self.sizes();
        let inside = self.inset(&framed, self.words(format!("{id}.t"), words, s.body, None), self.room(s.body.line));
        let (k, at) = (n.clone(), i.at.clone());
        self.on_press(&id, move |ui| {
            let now = truthy(&ui.value(&k, &at));
            turn(ui, &k, &at, !now);
        });
        let v = self.popup(&id, (side(n, Side::Top), Align::Center), open, false, key, Some(inside));
        self.put_away(&v.id, n, i);
        Some(self.placed(i, v))
    }

    // ---------------------------------------------------------------- menus

    /// A key and its menu. What's chosen does its own, then the menu's actions hear which it was.
    pub fn menu(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let key = self.trigger(n, i, t, "Menu");
        let v = self.menued(n, i, key);
        Some(self.placed(i, v))
    }

    fn menued(&mut self, n: &Rc<Node>, i: &In, mut key: View) -> View {
        let view = format!("{}.menu", key.id);
        let mut acts = vec![];
        let items = self.items(n, i, &mut acts);
        // It's shut by the time a call of its is out: its key says how that goes.
        each_item(&items, &mut |m| {
            if let Part::Key { busy, .. } = &mut key.part {
                *busy |= self.ui.pending(&m.id);
            }
            let wrong = self.ui.error(&m.id);
            if !wrong.is_empty() {
                key.tip = Some(wrong.into());
            }
        });
        let menu = n.clone();
        self.hand(&view, move |ui, e| {
            let Event::Choose { id } = e else { return };
            let Some(a) = acts.iter().find(|a| a.at.name(&a.node.key) == *id) else { return };
            // One that asks to be chosen again has done nothing yet.
            let asks = a.node.prop("confirm").is_some() && !ui.held(id).open;
            if !Rc::ptr_eq(&a.node, &menu) {
                if ticks(&a.node) { flip(ui, &a.node, &a.at) } else { follow(ui, &a.node, &a.at) }
            }
            if !asks {
                ui.fire(&menu, &a.at, Press { value: a.value.clone(), ..Press::default() });
            }
        });
        let off = self.off(n, i) || items.is_empty();
        key.said.off |= off;
        let mut v = View::new(view, Part::Menu { items, context: false }).said(|s| s.off = off);
        v.kids = vec![key];
        v
    }

    /// The items of a menu, from what a node holds: `item`s (one with items of its own opens them), `checkbox`es, a
    /// `section`'s after its name, a line for a `divider`. Rows no element says are as their own fields have it.
    fn items(&self, n: &Rc<Node>, i: &In, acts: &mut Vec<Act>) -> Vec<MenuItem> {
        if n.bind.is_some() && !n.kids.iter().any(|c| self.drawn(c)) {
            let all = self.ui.store.offers(n, &i.at).into_iter().filter(|o| !o.opt.label.trim().is_empty());
            return all
                .map(|o| {
                    let id = o.at.name(&n.key);
                    let off = i.off || o.opt.off || self.ui.pending(&id);
                    if !off {
                        acts.push(Act { node: n.clone(), at: o.at, value: o.opt.value });
                    }
                    MenuItem { id, label: o.opt.label, icon: (!o.opt.icon.is_empty()).then(|| icon(&o.opt.icon)), off, ..MenuItem::default() }
                })
                .collect();
        }
        let places: Vec<In> = match self.rows(n, i) {
            Some(rows) => rows.iter().map(|it| i.at(&it.at)).collect(),
            None => vec![i.clone()],
        };
        let mut out: Vec<MenuItem> = vec![];
        for i in &places {
            for c in n.kids.iter().filter(|c| self.drawn(c) && self.there(c, i)) {
                match c.kind.as_str() {
                    "divider" => out.push(MenuItem::default()),
                    "section" | "list" | "col" => {
                        out.push(MenuItem::default());
                        let label = self.label(c, i);
                        if !label.is_empty() {
                            out.push(MenuItem { id: format!("{}.label", self.id(c, i)), label, heading: true, ..MenuItem::default() });
                        }
                        out.extend(self.items(c, i, acts));
                        out.push(MenuItem::default());
                    }
                    _ => out.extend(self.menu_item(c, i, acts)),
                }
            }
        }
        // A line only between two of them.
        let line = |m: &MenuItem| m.id.is_empty();
        out.dedup_by(|a, b| line(a) && line(b));
        if out.first().is_some_and(line) {
            out.remove(0);
        }
        if out.last().is_some_and(line) {
            out.pop();
        }
        out
    }

    fn menu_item(&self, c: &Rc<Node>, i: &In, acts: &mut Vec<Act>) -> Option<MenuItem> {
        let id = self.id(c, i);
        let label = Some(self.label(c, i)).filter(|l| !l.is_empty()).unwrap_or_else(|| if ticks(c) { self.name(c, i) } else { self.plain(c, i) });
        // One with no name is nothing to choose.
        if label.trim().is_empty() {
            return None;
        }
        let glyph = self.said(c, "icon", i);
        let off = self.off(c, i) || self.ui.pending(&id) || stuck(self.ui, c, &i.at);
        let items = if c.kids.is_empty() { vec![] } else { self.items(c, i, acts) };
        if items.is_empty() && !off {
            let value = Some(self.prop(c, "value", i)).filter(|v| !v.is_null()).unwrap_or_else(|| Value::String(label.clone()));
            acts.push(Act { node: c.clone(), at: i.at.clone(), value });
        }
        // Chosen once already, it asks to be again.
        let armed = c.prop("confirm").is_some() && self.ui.held(&id).open;
        Some(MenuItem {
            icon: (!glyph.is_empty()).then(|| icon(&glyph)),
            keys: spelled(&self.said(c, "shortcut", i), self.ui.env.keys),
            on: ticks(c).then(|| truthy(&self.value(c, i))),
            danger: armed || self.tokens(c, i).tone() == Some(Tone::Danger),
            label: if armed { Some(self.said(c, "confirm", i)).filter(|w| !w.is_empty() && w != "true").unwrap_or_else(|| format!("Confirm: {label}")) } else { label },
            id,
            off,
            items,
            heading: false,
        })
    }

    /// Keys side by side as one Tab stop: a toolbar's own, or a menu each.
    pub fn toolbar(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let down = self.on(n, "vertical", i);
        let inner = if down { i.boxed() } else { i.line() };
        let mut kids = if n.kind == "menubar" { self.bar(n, &inner) } else { self.spread(n, &inner) };
        // A line among them is as far from a key that's seen to its edges as from the glyph or words of one that isn't.
        for k in 1..kids.len().saturating_sub(1) {
            if matches!(kids[k].part, Part::Rule { .. }) {
                let [before, after] = [k - 1, k + 1].map(|k| if edges(&kids[k]) { 4. } else { 0. });
                let margin = &mut kids[k].style.margin;
                if down { (margin[0], margin[2]) = (before, after) } else { (margin[3], margin[1]) = (before, after) }
            }
        }
        let none = if n.kind == "menubar" { "Menu bar" } else { "Toolbar" };
        self.keyed(n, i, t, kids, (down, Role::Toolbar, none))
    }

    /// Keys along a line (or down one), gone through with the arrows.
    fn keyed(&mut self, n: &Rc<Node>, i: &In, t: &Tokens, kids: Vec<View>, (down, role, none): (bool, Role, &str)) -> Option<View> {
        if kids.is_empty() {
            return None;
        }
        let id = self.id(n, i);
        let gap = t.space("gap").unwrap_or(4.);
        let mut v = if down { View::down(id.clone(), gap, kids) } else { View::across(id.clone(), gap, kids) };
        if let Part::Flow { line_gap, wrap, .. } = &mut v.part {
            (*line_gap, *wrap) = (gap, !down);
        }
        let name = Some(self.said(n, "label", i)).filter(|l| !l.is_empty()).unwrap_or_else(|| self.label(n, i));
        (v.said.role, v.said.label) = (Some(role), if name.is_empty() { none.into() } else { name });
        let mut keys = vec![];
        v.kids.iter_mut().for_each(|k| pressed(k, &mut keys));
        self.roving(&id, keys, down, true);
        let s = self.sizes();
        Some(if i.alone() { v.style(|st| st.margin = [s.gap / 2., s.inset, s.gap / 2., s.inset]) } else { v })
    }

    /// A menubar's menus: the bar hears which one it was and what in it ("File › New").
    fn bar(&mut self, n: &Rc<Node>, i: &In) -> Vec<View> {
        let mut out = vec![];
        for (m, i) in &self.listed(n, i, |m| matches!(m.kind.as_str(), "menu" | "item")) {
            let t = self.tokens(m, i);
            let mut key = self.trigger(m, i, &t, "Menu");
            if let Part::Key { look, .. } = &mut key.part {
                *look = KeyLook::Flat;
            }
            let mut v = self.menued(m, i, self.barred(key));
            if !n.events.is_empty() && let Part::Menu { items, .. } = &v.part {
                let (n, at, items, name) = (n.clone(), i.at.clone(), items.clone(), self.worded(m, i));
                self.hand(&v.id, move |ui, e| {
                    if let Event::Choose { id } = e && let Some(label) = item_said(&items, id) {
                        ui.fire(&n, &at, Press { value: Value::String(format!("{name} › {label}")), ..Press::default() });
                    }
                });
            }
            self.finish(m, i, &t, &mut v);
            out.push(v);
        }
        out
    }

    /// Links along a line, those under a name in what opens by it.
    pub fn nav(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let down = self.on(n, "vertical", i);
        let inner = if down { i.boxed() } else { i.line() };
        let bar = format!("{}.out", self.id(n, i));
        let mut kids = vec![];
        for (c, i) in &self.listed(n, &inner, |_| true) {
            let under = c.kids.iter().any(|k| self.drawn(k));
            match c.kind.as_str() {
                "item" if under => kids.push(self.flyout(n, &bar, (c, i), down)),
                "link" | "item" => kids.extend(self.way(c, i)),
                _ => kids.extend(self.node(c, i)),
            }
        }
        self.keyed(n, i, t, kids, (down, Role::Navigation, "Main"))
    }

    /// Where a link goes, as a key: held down when it's here.
    fn way(&mut self, c: &Rc<Node>, i: &In) -> Option<View> {
        let id = self.id(c, i);
        let words = Some(self.worded(c, i)).filter(|l| !l.is_empty()).unwrap_or_else(|| self.said(c, "href", i));
        if words.is_empty() {
            return None;
        }
        let t = self.tokens(c, i);
        let mut v = self.barred(self.key(&id, KeyLook::Flat, &words, &self.said(c, "icon", i)));
        self.link_said(c, i, &mut v);
        if let Part::Key { latched, .. } = &mut v.part {
            *latched = self.on(c, "current", i);
        }
        if !self.off(c, i) {
            let (n, at) = (c.clone(), i.at.clone());
            self.on_press(&id, move |ui| follow(ui, &n, &at));
        }
        self.finish(c, i, &t, &mut v);
        Some(v)
    }

    fn link_said(&self, c: &Node, i: &In, v: &mut View) {
        v.said.role = Some(Role::Link);
        v.said.picked = self.on(c, "current", i).then_some(true);
    }

    /// A name in a nav, and the links under it: one is open at a time, under a pointer or pressed.
    fn flyout(&mut self, nav: &Rc<Node>, bar: &str, (c, i): (&Rc<Node>, &In), down: bool) -> View {
        let (id, bar) = (self.id(c, i), bar.to_string());
        let open = self.ui.held(&bar).at.as_ref() == Some(&id);
        let t = self.tokens(c, i);
        let mut key = self.key(&id, KeyLook::Flat, &self.worded(c, i), &self.said(c, "icon", i)).said(|s| s.open = Some(open));
        key.kids.push(self.glyph(format!("{id}.e"), if down { "chevron-right" } else { "chevron" }, Some(&self.look.ink3)));
        let framed = i.framed();
        let mut lines = self.hushed(open, |cx| c.kids.iter().filter_map(|k| if matches!(k.kind.as_str(), "link" | "item") { cx.way_line(&bar, k, &framed) } else { cx.node(k, &framed) }).collect::<Vec<_>>());
        if lines.is_empty() {
            key.said.off = true;
        } else {
            self.ruled(&mut lines, Weight::Hair);
        }
        let part = self.part(nav, "popup", i, &[]);
        let mut inside = View::down(format!("{id}.in"), 0., lines);
        part.frame(&mut inside.style, &self.look);
        if !self.off(c, i) {
            let (id, bar) = (id.clone(), bar.clone());
            let (k, at) = (c.clone(), i.at.clone());
            self.on_press(&id.clone(), move |ui| {
                ui.fire(&k, &at, Press::default());
                let shut = ui.held(&bar).at.as_ref() == Some(&id);
                if !shut {
                    ui.hold(&bar).at = Some(id.clone());
                } else if ui.now - ui.held(&bar).n > JUST {
                    ui.hold(&bar).at = None;
                }
            });
        }
        let hover = nav.prop("hover").is_none() || self.on(nav, "hover", i);
        let key = self.barred(key);
        let mut v = self.popup(&id, (side(nav, if down { Side::Right } else { Side::Bottom }), Align::Start), open, hover, key, Some(inside));
        self.hand(&v.id, move |ui, e| match e {
            Event::Open => {
                let now = ui.now;
                let h = ui.hold(&bar);
                (h.at, h.n) = (Some(id.clone()), now);
            }
            Event::Dismiss if ui.held(&bar).at.as_ref() == Some(&id) => ui.hold(&bar).at = None,
            _ => {}
        });
        self.finish(c, i, &t, &mut v);
        v
    }

    /// A link under a name: its glyph, its title, and what's there under it.
    fn way_line(&mut self, bar: &str, c: &Rc<Node>, i: &In) -> Option<View> {
        if !self.there(c, i) {
            return None;
        }
        let (s, l) = (self.sizes(), self.look());
        let id = self.id(c, i);
        let label = Some(self.worded(c, i)).filter(|l| !l.is_empty()).unwrap_or_else(|| self.said(c, "href", i));
        let (glyph, sub, t) = (self.said(c, "icon", i), self.second(c, i), self.tokens(c, i));
        let mut words = vec![self.lettered(format!("{id}.t"), vec![Run { t: label, ..Run::default() }], &t, s.body, None)];
        if !sub.is_empty() {
            words.push(self.words(format!("{id}.s"), sub, s.small, Some(&l.ink2)));
        }
        let mut kids = vec![];
        if !glyph.is_empty() {
            kids.push(self.glyph(format!("{id}.i"), &glyph, Some(&l.ink2)));
        }
        let y = if words.len() > 1 { 4. } else { 0. };
        kids.push(View::down(format!("{id}.w"), 1., words).style(|s| s.grow = 1.));
        let (here, off) = (self.on(c, "current", i), self.off(c, i));
        let mut v = View::across(id.clone(), 8., kids).on(|o| o.press = !off).style(|st| {
            st.min_h = Some(Len::Pt(s.row));
            st.pad = [y, s.inset, y, s.inset];
            st.paint.bg = here.then(|| l.hover.clone());
        });
        self.link_said(c, i, &mut v);
        if !off {
            let (n, at, bar) = (c.clone(), i.at.clone(), bar.to_string());
            self.on_press(&id, move |ui| {
                ui.hold(&bar).at = None;
                follow(ui, &n, &at);
            });
        }
        self.finish(c, i, &t, &mut v);
        Some(v)
    }

    // ---------------------------------------------------------------- panels, at the key that opens them

    /// What's drawn at the key that opens it, not in its own place, by its `#id`: a panel, or anything with
    /// `+float`, when a key somewhere else opens it.
    pub fn floating(&self) -> HashMap<String, Option<Rc<Node>>> {
        let mut out = HashMap::new();
        let Some(root) = &self.ui.tree.root else { return out };
        let mut keys: Vec<(String, Rc<Node>)> = vec![];
        root.each(&mut |n| {
            if let Some(id) = opens(n).filter(|_| matches!(n.kind.as_str(), "button" | "toggle")) {
                keys.push((id.into(), n.clone()));
            }
        });
        root.each(&mut |n| {
            let Some(id) = n.id.as_ref().filter(|_| n.kind == "panel" || n.has("float")) else { return };
            let within = |key: &Rc<Node>| {
                let mut found = false;
                n.each(&mut |k| found |= Rc::ptr_eq(k, key));
                found
            };
            if keys.iter().any(|(opens, key)| opens == id && !within(key)) {
                out.entry(id.clone()).or_insert_with(|| Some(n.clone()));
            }
        });
        out
    }

    /// Whether it's drawn at the key that opens it.
    pub fn floats(&self, n: &Node) -> bool {
        n.id.as_ref().is_some_and(|id| self.floated.contains_key(id)) && (n.kind == "panel" || n.has("float"))
    }

    /// A key, with the panel it opens floating by it when there's one: by the first of the keys that open it.
    pub fn anchored(&mut self, n: &Rc<Node>, i: &In, key: View) -> View {
        let Some(id) = opens(n).map(str::to_string) else { return key };
        let Some(panel) = self.floated.get_mut(&id).and_then(Option::take) else { return key };
        let open = truthy(&self.ui.store.read(&id));
        let framed = i.framed();
        let inside = self.there(&panel, &framed).then(|| self.hushed(open, |cx| cx.afloat(&panel, &framed))).flatten();
        let by = side(&panel, Side::Bottom);
        let align = match by {
            _ if panel.kind == "panel" => Align::End,
            Side::Left | Side::Right => Align::Start,
            _ => Align::Center,
        };
        let v = self.popup(&key.id.clone(), (by, align), open, false, key, inside);
        // On a phone what floats is always put away with a press beside it.
        if panel.has("dismissable") || self.phone() {
            self.hand(&v.id, move |ui, e| {
                if matches!(e, Event::Dismiss) {
                    ui.set(&id, Value::Bool(false));
                    if panel.kind != "panel" && panel.has("dismissable") {
                        ui.fire(&panel, &At::default(), Press::default());
                    }
                }
            });
        }
        v
    }

    /// What floats, as it's drawn in its frame.
    fn afloat(&mut self, n: &Rc<Node>, i: &In) -> Option<View> {
        let mut t = self.tokens(n, i);
        t.0.extend(self.part(n, "popup", i, &["open"]).0);
        let mut v = self.make(n, i, &t)?;
        self.finish(n, i, &t, &mut v);
        // The popup is what's put away.
        v.on.dismiss = false;
        Some(v)
    }

    /// A panel no key opens: in its place while its `#id` holds.
    pub fn panel(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let floats = self.floats(n);
        if !floats && n.id.is_some() && !truthy(&self.value(n, i)) {
            return None;
        }
        let mut v = self.col(n, i, t)?;
        (v.said.role, v.said.label) = (Some(Role::Dialog), self.name(n, i));
        if !floats && n.has("dismissable") {
            v.on.dismiss = true;
            self.put_away(&v.id, n, i);
        }
        Some(v)
    }

    // ---------------------------------------------------------------- over the window

    /// A dialog, a question or a drawer, and the key that opens it when it has one.
    pub fn modal(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let open = truthy(&self.value(n, i));
        let keyed = n.prop("trigger").is_some() || n.id.is_none();
        let over = self.over(n, i, t, open);
        if !keyed {
            return Some(over);
        }
        let key = self.trigger(n, i, t, "Open").said(|s| s.open = Some(open));
        if !self.off(n, i) {
            let (k, at) = (n.clone(), i.at.clone());
            self.on_press(&id, move |ui| {
                let href = ui.store.said(&k, "href", &at);
                if !href.is_empty() {
                    ui.open(&href);
                }
                show(ui, &k, &at, true);
            });
        }
        Some(self.placed(i, View::across(format!("{id}.with"), 0., vec![key, over])))
    }

    fn over(&mut self, n: &Rc<Node>, i: &In, t: &Tokens, open: bool) -> View {
        let id = self.id(n, i);
        let alert = n.kind == "alert";
        let kind = match (n.kind.as_str(), self.said(n, "side", i).as_str()) {
            ("dialog", _) => ModalKind::Dialog,
            ("alert", _) => ModalKind::Alert,
            (_, "top") => ModalKind::Top,
            (_, "left" | "start") => ModalKind::Left,
            (_, "right" | "end") => ModalKind::Right,
            _ => ModalKind::Bottom,
        };
        let framed = i.framed();
        let stays = n.prop("dismissible").is_some() && !self.on(n, "dismissible", i);
        let mut inside = self.inside(n, i, "body", open).unwrap_or_else(|| View::down(format!("{id}.in"), 0., vec![]));
        let shuts = self.out.shuts.len();
        if alert {
            let wrong = self.ui.error(&id);
            if !wrong.is_empty() {
                inside.kids.push(self.wrong(&id, wrong, &framed));
            }
            let foot = self.answers(n, i, t);
            inside.kids.push(foot);
        } else {
            self.shutting(n, i, &inside, true);
            // One that nothing beside it puts away says how it is.
            if stays && self.out.shuts.len() == shuts {
                let key = self.key(&format!("{id}.shut"), KeyLook::Key, "Close", "");
                self.shut_by(&key.id, n, i);
                inside.kids.push(self.foot_keys(&id, vec![key]));
            }
        }
        let snap = if n.kind == "drawer" { snaps(&self.said(n, "snap", i)) } else { vec![] };
        let title = self.label(n, i);
        let free = !alert && n.prop("modal").is_some() && !self.on(n, "modal", i);
        let mut v = View::new(format!("{id}.modal"), Part::Modal { open, kind: if stays && kind == ModalKind::Dialog { ModalKind::Alert } else { kind }, title, detail: self.second(n, i), snap, free });
        v.said.label = self.name(n, i);
        // It takes no room where it's written.
        v.style.place = Some(Place { top: Some(Len::Pt(0.)), left: Some(Len::Pt(0.)), ..Place::default() });
        if stays && kind == ModalKind::Dialog {
            v.style.w = Some(Len::Pt(440.));
        }
        self.part(n, "popup", i, &[]).frame(&mut v.style, &self.look);
        v.kids = vec![inside];
        if !stays {
            self.shut_by(&v.id, n, i);
        }
        v
    }

    /// Put away with no more done: a press on it, or a `Dismiss`.
    fn shut_by(&mut self, view: &str, n: &Rc<Node>, i: &In) {
        let (n, at) = (n.clone(), i.at.clone());
        self.hand(view, move |ui, e| {
            if matches!(e, Event::Press { .. } | Event::Dismiss) {
                show(ui, &n, &at, false);
            }
        });
    }

    /// A question's keys. A yes is busy until what it does is done, and shuts it then; a no, or a call that failed,
    /// leaves it open with why.
    fn answers(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> View {
        let id = self.id(n, i);
        let or = |said: String, or: &str| if said.is_empty() { or.into() } else { said };
        let no = self.key(&format!("{id}.no"), KeyLook::Flat, &or(self.said(n, "cancel", i), "Cancel"), "");
        let look = if t.tone() == Some(Tone::Danger) { KeyLook::Danger } else { KeyLook::Go };
        let mut yes = self.key(&format!("{id}.yes"), look, &or(self.said(n, "confirm", i), "Confirm"), "");
        if let Part::Key { busy, .. } = &mut yes.part {
            *busy = self.ui.pending(&id);
        }
        self.shut_by(&no.id, n, i);
        let (k, at) = (n.clone(), i.at.clone());
        self.on_press(&yes.id, move |ui| {
            let (n, a) = (k.clone(), at.clone());
            let then = when_done(move |ui, _| ui.put(&n, &a, Value::Bool(false)));
            ui.fire(&k, &at, Press { value: Value::String("confirm".into()), then: Some(then), ..Press::default() });
        });
        self.foot_keys(&id, vec![no, yes])
    }

    /// The keys along the foot of what's over the window.
    fn foot_keys(&self, id: &str, keys: Vec<View>) -> View {
        let s = self.sizes();
        let mut v = View::across(format!("{id}.foot"), 8., keys).style(|st| st.pad = [s.inset, s.inset, s.inset, s.inset]);
        if let Part::Flow { justify, .. } = &mut v.part {
            *justify = Justify::End;
        }
        v
    }

    /// Words along the window's foot for a moment, once its `#id` holds; it takes that back as it shows.
    pub fn toast(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let own = n.id.clone()?;
        let id = self.id(n, i);
        let act = self.said(n, "action", i);
        if *self.ui.store.get(&own) == Value::Bool(true) {
            let (n, at, id, tells) = (n.clone(), i.at.clone(), id.clone(), act.is_empty() && !n.events.is_empty());
            self.out.soon.push(Box::new(move |ui| {
                ui.set(&own, Value::Bool(false));
                forget(ui, &id);
                ui.hold(&id).open = true;
                if tells {
                    ui.fire(&n, &at, Press { value: Value::String("shown".into()), ..Press::default() });
                }
            }));
        }
        let ms = if self.on(n, "sticky", i) { 0 } else { self.num(n, "duration", i).filter(|d| *d > 0.).unwrap_or(5000.) as u32 };
        let (s, l) = (self.sizes(), self.look());
        let label = Some(self.label(n, i)).filter(|l| !l.is_empty()).unwrap_or_else(|| "Done".into());
        let wrong = self.ui.error(&id).to_string();
        let mut words = vec![self.words(format!("{id}.t"), label, s.body, None)];
        if !wrong.is_empty() {
            words.push(self.wrong(&id, &wrong, &i.line()));
        } else if n.prop("sub").is_some() {
            words.push(self.words(format!("{id}.s"), self.second(n, i), s.small, Some(&l.ink2)));
        }
        let mut kids = vec![];
        let mark = match t.tone() {
            Some(Tone::Positive) => Some(Mark::Done),
            Some(Tone::Danger | Tone::Warning) => Some(Mark::Warn),
            _ => None,
        };
        kids.extend(mark.map(|mark| View::new(format!("{id}.m"), Part::Mark { mark, size: s.glyph }).style(|s| s.keep = true).said(|s| s.hidden = true)));
        kids.push(View::down(format!("{id}.w"), 2., words).style(|s| s.grow = 1.));
        if !act.is_empty() {
            let mut key = self.key(&format!("{id}.do"), KeyLook::Flat, &act, "").style(|s| s.keep = true);
            if let Part::Key { busy, .. } = &mut key.part {
                *busy = self.ui.pending(&id);
            }
            let (n, at, id) = (n.clone(), i.at.clone(), id.clone());
            self.on_press(&key.id, move |ui| {
                // Its `action:` is the key's words: with no `!action`, a press only puts it away.
                if n.events.is_empty() {
                    ui.hold(&id).open = false;
                    return;
                }
                let id = id.clone();
                let then = when_done(move |ui, _| ui.hold(&id).open = false);
                ui.fire(&n, &at, Press { value: Value::String("action".into()), then: Some(then), ..Press::default() });
            });
            kids.push(key);
        }
        if ms == 0 {
            let key = self.only(&format!("{id}.x"), "x", "Dismiss");
            let id = id.clone();
            self.on_press(&key.id, move |ui| ui.hold(&id).open = false);
            kids.push(key);
        }
        let mut v = View::new(id.clone(), Part::Toast { open: self.ui.held(&id).open, ms }).said(|s| (s.role, s.live) = (Some(Role::Status), Some(false)));
        v.style.place = Some(Place { top: Some(Len::Pt(0.)), left: Some(Len::Pt(0.)), ..Place::default() });
        v.kids = vec![View::across(format!("{id}.in"), s.gap, kids)];
        self.hand(&id.clone(), move |ui, e| {
            if matches!(e, Event::Dismiss) {
                ui.hold(&id).open = false;
            }
        });
        Some(v)
    }

    // ---------------------------------------------------------------- in place

    /// A line that opens what's under it: its glyph, its words, and a chevron at its end that turns.
    fn opener(&self, id: &str, n: &Node, i: &In, words: String, open: bool) -> View {
        let (s, l) = (self.sizes(), self.look());
        let (glyph, sub, off) = (self.said(n, "icon", i), self.second(n, i), self.off(n, i));
        let mut kids = vec![];
        if !glyph.is_empty() {
            kids.push(self.glyph(format!("{id}.i"), &glyph, Some(&l.ink2)));
        }
        kids.push(self.words(format!("{id}.t"), words.clone(), s.body, None).style(|s| s.grow = if sub.is_empty() { 1. } else { 0. }));
        if !sub.is_empty() {
            let mut sub = self.words(format!("{id}.s"), sub, s.small, Some(&l.ink2)).style(|s| s.grow = 1.);
            if let Part::Text(t) = &mut sub.part {
                t.lines = 1;
            }
            kids.push(sub);
        }
        kids.push(self.glyph(format!("{id}.e"), if open { "chevron" } else { "chevron-right" }, Some(&l.ink3)));
        View::across(id, 8., kids)
            .on(|o| o.press = !off)
            .said(|s| (s.role, s.label, s.open, s.off) = (Some(Role::Button), words, Some(open), off))
            .style(|st| {
                st.min_h = Some(Len::Pt(s.row));
                if i.alone() {
                    st.pad = [0., s.inset, 0., s.inset];
                }
            })
    }

    /// What a line opened, under it.
    fn under(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let inner = In { lay: Lay::Down, flush: i.alone() && !boxed(t), set: false, ..i.clone() };
        let mut kids = self.held_kids(n, &inner);
        self.regions(&mut kids, false);
        let gap = self.apart(&mut kids, t.space("gap").unwrap_or(0.), inner.flush);
        let mut v = View::down(format!("{}.in", self.id(n, i)), gap, kids);
        t.frame(&mut v.style, &self.look);
        (!v.kids.is_empty()).then_some(v)
    }

    /// Lines that each open what's under them, one at a time or `multiple`. Its `#id` lists the open ones, in the
    /// order they were opened.
    pub fn accordion(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let many = self.on(n, "multiple", i);
        let mut now = listed(&self.value(n, i));
        if !many {
            now.truncate(1);
        }
        let repeats = self.repeats(n, i).is_some();
        let part = self.part(n, "panel", i, &[]);
        let mut kids = vec![];
        for (c, it) in &self.listed(n, i, |_| true) {
            let head = self.id(c, it);
            let label = Some(self.worded(c, it)).filter(|l| !l.is_empty()).unwrap_or_else(|| self.plain(c, it));
            let name = self.known(c, it, repeats);
            let open = now.contains(&name);
            let mut both = vec![self.opener(&head, c, it, label, open)];
            if open {
                both.extend(self.under(c, it, &part));
            }
            if !self.off(c, it) && !self.off(n, i) {
                let (n, at, k, place) = (n.clone(), i.at.clone(), c.clone(), it.at.clone());
                self.on_press(&head, move |ui| {
                    let mut next = listed(&ui.value(&n, &at));
                    if next.contains(&name) {
                        next.retain(|v| *v != name);
                    } else {
                        if !many {
                            next.clear();
                        }
                        next.push(name.clone());
                    }
                    let next = Value::Array(next.into_iter().map(Value::String).collect());
                    if !does(ui, &k, &place) {
                        return choose(ui, &n, &at, next);
                    }
                    let (n, at) = (n.clone(), at.clone());
                    own_first(ui, &k, &place, Value::String(name.clone()), move |ui| choose(ui, &n, &at, next.clone()));
                });
            }
            let t = self.tokens(c, it);
            let mut v = View::down(format!("{head}.all"), 0., both);
            self.finish(c, it, &t, &mut v);
            kids.push(v);
        }
        if kids.is_empty() {
            return None;
        }
        self.ruled(&mut kids, Weight::Hair);
        let mut v = View::down(id.clone(), 0., kids).said(|s| (s.role, s.label) = (Some(Role::Group), self.said(n, "label", i)));
        // From one line to the next, never into what's open.
        self.roving(&id, v.kids.iter_mut().filter_map(|k| k.kids.first_mut()).filter(|h| !h.said.off).collect(), true, false);
        Some(v)
    }

    /// One line that opens what's under it.
    pub fn collapsible(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let open = truthy(&self.value(n, i));
        let label = Some(self.label(n, i)).filter(|l| !l.is_empty()).unwrap_or_else(|| "Details".into());
        let mut kids = vec![self.opener(&id, n, i, label, open)];
        if open {
            let part = self.part(n, "panel", i, &[]);
            kids.extend(self.under(n, i, &part));
        }
        if !self.off(n, i) {
            let (n, at) = (n.clone(), i.at.clone());
            self.on_press(&id, move |ui| {
                let now = truthy(&ui.value(&n, &at));
                turn(ui, &n, &at, !now);
            });
        }
        Some(View::down(format!("{id}.all"), 0., kids))
    }

    // ---------------------------------------------------------------- a page at a time

    /// Pages side by side, slid or turned with keys, their place said between them; `play:` turns them by itself,
    /// until it's stopped or while the pointer is on them.
    pub fn carousel(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let per = self.num(n, "per", i).filter(|p| *p >= 1.).unwrap_or(1.) as usize;
        let slides = self.slides(n, i, per);
        if slides.is_empty() {
            return None;
        }
        let pages = slides.len().div_ceil(per);
        // It starts on page 1, where a number that says nothing is 0.
        if let Some(own) = n.id.clone().filter(|own| number(self.ui.store.get(own)).unwrap_or(0.) < 1.) {
            self.out.soon.push(Box::new(move |ui| {
                ui.store.values.insert(own, num(1.));
            }));
        }
        let page = number(&self.first(n, i)).unwrap_or(1.).clamp(1., pages as f64) as usize;
        let plays = n.prop("play").is_some() && self.prop(n, "play", i) != Value::Bool(false) && pages > 1;
        if plays {
            self.playing(n, i, page, pages);
        }
        let mut pager = View::new(id.clone(), Part::Pager { index: page - 1, per: per as u32, down: self.on(n, "vertical", i) }).said(|s| (s.role, s.label) = (Some(Role::Group), self.name(n, i)));
        pager.kids = slides;
        let (k, at) = (n.clone(), i.at.clone());
        self.hand(&id, move |ui, e| {
            if let Event::Change { value } = e && let Some(index) = number(value) {
                paged(ui, &k, &at, index as usize + 1);
            }
        });
        let mut kids = vec![pager];
        if pages > 1 {
            kids.push(self.pages(n, i, page, pages, plays));
        }
        let mut v = View::down(format!("{id}.all"), 0., kids);
        if plays {
            v.on.hover = true;
            let play = format!("{id}.play");
            self.hand(&v.id, move |ui, e| {
                if let Event::Hover { on } = e {
                    let h = ui.hold(&play);
                    (h.value, h.n) = (Value::Bool(*on), 0.);
                }
            });
        }
        Some(v)
    }

    /// Each child a page, or each row; side by side with room between when they aren't against the edges.
    fn slides(&mut self, n: &Rc<Node>, i: &In, per: usize) -> Vec<View> {
        let inner = In { lay: Lay::Down, flush: i.alone(), set: false, ..i.clone() };
        let mut slides = self.held_kids(n, &inner);
        if per > 1 && !inner.flush {
            slides = slides.into_iter().map(|v| View::down(format!("{}.slide", v.id), 0., vec![v]).style(|s| s.pad = [0., 4., 0., 4.])).collect();
        }
        slides
    }

    /// The keys under the pages, and which one it is.
    fn pages(&mut self, n: &Rc<Node>, i: &In, page: usize, pages: usize, plays: bool) -> View {
        let (s, id, off) = (self.sizes(), self.id(n, i), self.off(n, i));
        let round = plays || self.on(n, "loop", i);
        let turns = |cx: &mut Self, name: &str, glyph: &str, says: &str, to: Option<usize>| {
            let mut key = cx.only(&format!("{id}.{name}"), glyph, says);
            key.said.off = off || to.is_none();
            if let Some(to) = to.filter(|_| !off) {
                let (n, at) = (n.clone(), i.at.clone());
                cx.on_press(&key.id, move |ui| paged(ui, &n, &at, to));
            }
            key
        };
        let back = turns(self, "prev", "chevron-left", "Previous", if page > 1 { Some(page - 1) } else { round.then_some(pages) });
        let on = turns(self, "next", "chevron-right", "Next", if page < pages { Some(page + 1) } else { round.then_some(1) });
        // Said as it's turned by hand; one that turns by itself would never stop.
        let mut place = self.words(format!("{id}.at"), format!("{page} of {pages}"), s.figure, Some(&self.look.ink2)).said(|s| s.live = (!plays).then_some(false));
        place.style.keep = true;
        let mut kids = vec![back, place, on];
        if plays {
            let play = format!("{id}.play");
            let still = self.ui.held(&play).open;
            let key = self.only(&play, if still { "play" } else { "pause" }, if still { "Play" } else { "Pause" });
            self.on_press(&play.clone(), move |ui| {
                let h = ui.hold(&play);
                (h.open, h.n) = (!h.open, 0.);
            });
            kids.push(key);
        }
        let mut v = View::across(format!("{id}.bar"), s.gap, kids).style(|st| st.min_h = Some(Len::Pt(s.row)));
        if let Part::Flow { justify, .. } = &mut v.part {
            *justify = Justify::Center;
        }
        v
    }

    /// Turns the page when its time is up, and starts the next one's. Its time is kept only while it's drawn.
    fn playing(&mut self, n: &Rc<Node>, i: &In, page: usize, pages: usize) {
        let play = format!("{}.play", self.id(n, i));
        let h = self.ui.held(&play);
        if h.open || h.value == Value::Bool(true) || self.off(n, i) {
            return;
        }
        let every = self.num(n, "play", i).filter(|s| *s > 0. && !self.prop(n, "play", i).is_boolean()).unwrap_or(5.) * 1000.;
        let ends = h.n;
        if ends > self.ui.now {
            self.again(ends);
            return;
        }
        let (n, at) = (n.clone(), i.at.clone());
        self.out.soon.push(Box::new(move |ui| {
            if ends > 0. {
                choose(ui, &n, &at, num((page % pages + 1) as f64));
            }
            ui.hold(&play).n = ui.now + every;
        }));
    }
}

/// Whether it's seen to its edges: a raised key, a field, a strip of choices.
fn edges(v: &View) -> bool {
    match &v.part {
        Part::Popup { .. } | Part::Menu { .. } => v.kids.first().is_some_and(edges),
        Part::Key { look, .. } => !matches!(look, KeyLook::Flat | KeyLook::Bare),
        part => matches!(part, Part::Segmented { .. } | Part::Select { .. } | Part::Field(_)),
    }
}

/// Whether a menu's item ticks.
fn ticks(n: &Node) -> bool {
    matches!(n.kind.as_str(), "checkbox" | "switch" | "toggle")
}

/// Opens or shuts what's over the window: a question tells nothing by that, only by its answer.
fn show(ui: &mut Ui, n: &Rc<Node>, at: &At, on: bool) {
    if n.kind == "alert" {
        ui.put(n, at, Value::Bool(on));
        forget(ui, &at.name(&n.key));
    } else {
        turn(ui, n, at, on);
    }
}

/// Turns to a page by hand: its time starts over.
fn paged(ui: &mut Ui, n: &Rc<Node>, at: &At, page: usize) {
    ui.hold(&format!("{}.play", at.name(&n.key))).n = 0.;
    choose(ui, n, at, num(page as f64));
}

/// What an accordion holds, as names: a list, or one alone.
fn listed(v: &Value) -> Vec<String> {
    match v {
        Value::Array(a) => a.iter().map(|v| text(v).into_owned()).collect(),
        v if blank(v) || *v == Value::Bool(false) => vec![],
        v => vec![text(v).into_owned()],
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::made::{Made, each, find, says};

    fn open(m: &mut Made, id: &str) -> bool {
        match m.at(id).part {
            Part::Popup { open, .. } | Part::Modal { open, .. } | Part::Toast { open, .. } => open,
            p => panic!("{id} doesn't open: {p:?}"),
        }
    }

    fn busy(m: &mut Made, id: &str) -> bool {
        matches!(m.at(id).part, Part::Key { busy: true, .. })
    }

    fn items(m: &mut Made, id: &str) -> Vec<MenuItem> {
        let Part::Menu { items, .. } = m.at(id).part else { panic!("{id} is no menu") };
        items
    }

    fn asked(m: &Made) -> String {
        m.asked.iter().rev().find_map(|e| match e { Effect::Ask { call, .. } => Some(call.clone()), _ => None }).unwrap()
    }

    /// The value each of its calls carried.
    fn told(m: &Made) -> Vec<(String, Value)> {
        m.asked.iter().filter_map(|e| match e { Effect::Act { action, value, .. } => Some((action.clone(), value.clone())), _ => None }).collect()
    }

    fn icon_at(v: &View) -> Option<String> {
        v.kids.iter().rev().find_map(|k| match &k.part { Part::Icon { name, .. } => Some(name.clone()), _ => None })
    }

    #[test]
    fn a_popover_opens_by_its_key() {
        let mut m = Made::of("row\n  popover \"Filters\" icon:settings > popup :above w:80\n    text \"By price\"\n    button \"Done\" close\n  popover #sort\n    text \"By name\"\n");
        assert!(matches!(m.at("n2.popup").part, Part::Popup { open: false, side: Side::Top, hover: false, .. }));
        m.press("n2");
        assert!(open(&mut m, "n2.popup") && m.at("n2").said.open == Some(true));
        assert_eq!(m.at("n2.in").style.w, Some(Len::Pt(320.)));
        assert_eq!(m.at("n3").style.pad[3], 8., "its lines run to its frame, their words in from it");
        m.send("n2.popup", Event::Dismiss);
        assert!(!open(&mut m, "n2.popup"));
        m.press("n2");
        m.press("n4");
        assert!(!open(&mut m, "n2.popup"), "a button that says close shuts it");
        assert_eq!((m.at("n5").said.label.as_str(), icon_at(&m.at("n5"))), ("More", Some("more".into())));
        m.press("n5");
        assert_eq!(m.get("sort"), json!(true));
    }

    #[test]
    fn a_popover_that_asks_waits_for_the_word() {
        let mut m = Made::of("popover \"Safe\" ?unlock !opened\n  text \"Gold\"\n");
        m.press("n1");
        assert!(!open(&mut m, "n1.popup") && busy(&mut m, "n1"));
        let call = asked(&m);
        let more = m.ui.answered(&call, true, "");
        m.asked.extend(more);
        m.answer(Ok(json!({})));
        assert!(open(&mut m, "n1.popup"));
        assert_eq!(told(&m), vec![("opened".into(), json!(true))]);
    }

    #[test]
    fn what_a_row_names_still_holds_something() {
        let rows = |jot: &str| Made::with(jot, json!({ "rooms": [{ "id": "a", "name": "Den", "who": "Ada", "on": true, "beds": [] }] }));
        for kind in ["popover", "dialog"] {
            let mut m = rows(&format!("col @rooms\n  {kind} ^name\n    text ^who\n"));
            m.press("n1/a/n2");
            assert!(m.words().contains("Ada"), "{kind}: {}", m.words());
        }
        assert_eq!(rows("col @rooms\n  collapsible ^on \"More\"\n    text ^who\n").words(), "More\nAda");
        let mut m = rows("col @rooms\n  menu ^name\n    item ^who\n    list ^beds\n      item ^kind\n");
        assert_eq!(items(&mut m, "n1/a/n2.menu").iter().map(|x| x.label.as_str()).collect::<Vec<_>>(), ["Ada"], "no beds, no rows");
    }

    #[test]
    fn whats_shut_asks_for_nothing() {
        let mut m = Made::of("col\n  button \"Off\"\n  popover \"Find\"\n    input #q \"Find\" focus:true\n    carousel play:1\n      text \"a\"\n      text \"b\"\n");
        m.press("n2");
        assert!(!m.asked.iter().any(|e| matches!(e, Effect::Focus { .. })));
        assert_eq!(m.ui.wake(), None);
        let on = m.press("n3");
        assert!(on.iter().any(|e| matches!(e, Effect::Focus { view } if view == "n4")), "the keyboard goes to it once it's open");
        assert!(m.ui.wake().is_some());
    }

    #[test]
    fn a_hovercard_shows_where_a_link_goes() {
        let jot = "hovercard \"Ada\" href:\"https://a.example/ada\"\n  text \"Wrote the first program\"\n";
        let mut m = Made::of(jot);
        let Part::Text(t) = m.at("n1").part else { panic!() };
        assert_eq!(t.runs[0].href.as_deref(), Some("https://a.example/ada"), "the client opens it");
        assert!(matches!(m.at("n1.popup").part, Part::Popup { hover: true, open: false, .. }));
        m.send("n1.popup", Event::Open);
        assert!(open(&mut m, "n1.popup"));
        m.send("n1.popup", Event::Dismiss);
        assert!(!open(&mut m, "n1.popup"));
        let mut m = Made::phone(jot, json!({}));
        assert!(m.press("n1").is_empty() && open(&mut m, "n1.popup"), "a tap shows it");
        let out = m.press("n1.go");
        assert!(out.iter().any(|e| matches!(e, Effect::Open { href } if href == "https://a.example/ada")));
        assert!(!open(&mut m, "n1.popup"));
    }

    #[test]
    fn a_tooltip_is_its_childs() {
        let mut m = Made::of("col\n  tooltip \"Copy link\"\n    button icon:copy !copy\n  tooltip \"Only yours\"\n  tooltip \"Since May\"\n    text \"12\"\n");
        let key = m.at("n3");
        assert_eq!((key.said.label.as_str(), key.tip.as_deref()), ("Copy link", Some("Copy link")));
        m.press("n3");
        m.answer(Err("not now"));
        assert_eq!(m.at("n3").tip.as_deref(), Some("not now"), "what went wrong comes first");
        assert_eq!((m.at("n4").said.label.as_str(), m.at("n4").tip.as_deref()), ("More info", Some("Only yours")));
        m.press("n4");
        assert!(open(&mut m, "n4.popup"), "a tap says it too");
        assert_eq!(m.at("n6").tip.as_deref(), Some("Since May"));
    }

    #[test]
    fn a_menu_does_what_was_chosen() {
        let jot = "menu \"File\" !did\n  item \"New\" icon:plus shortcut:\"mod+shift+n\" args:kind=plain !new\n  divider\n  divider\n  checkbox #wrap \"Wrap lines\"\n  item \"Share\"\n    item \"By mail\" set:#by to:mail\n  section \"Danger\"\n    item \"Erase\" tone:danger disabled !erase\n  divider\n";
        let mut m = Made::of(jot);
        let all = items(&mut m, "n1.menu");
        let labels: Vec<&str> = all.iter().map(|i| i.label.as_str()).collect();
        assert_eq!(labels, ["New", "", "Wrap lines", "Share", "", "Danger", "Erase"], "one line where there were two, and none at its end");
        assert_eq!((all[0].keys.as_str(), all[0].icon.as_ref().map(|i| i.0.as_str())), ("⇧⌘N", Some("plus")));
        assert!(all[6].danger && all[6].off && all[5].heading);
        m.choose("n1.menu", "n2");
        assert_eq!(m.calls(), vec![("new".into(), json!({ "kind": "plain" })), ("did".into(), json!({}))]);
        assert_eq!(told(&m)[1].1, json!("New"), "the menu hears which it was");
        assert!(busy(&mut m, "n1"));
        m.choose("n1.menu", &all[2].id);
        assert_eq!((m.get("wrap"), items(&mut m, "n1.menu")[2].on), (json!(true), Some(true)));
        m.choose("n1.menu", &all[3].items[0].id);
        assert_eq!(m.get("by"), json!("mail"));
        let calls = m.calls().len();
        m.choose("n1.menu", &all[6].id);
        assert_eq!(m.calls().len(), calls, "what's off does nothing");
    }

    #[test]
    fn a_menus_key_says_what_went_wrong() {
        let mut m = Made::with("col @rows\n  row\n    text ^name\n    menu icon:more label:\"Actions\"\n      item \"Rename {^name}\" args:id !rename\n", json!({ "rows": [{ "id": "a", "name": "Attic" }, { "id": "b", "name": "Barn" }] }));
        assert_eq!(m.at("n1/b/n4").said.label, "Actions");
        assert_eq!(items(&mut m, "n1/b/n4.menu")[0].label, "Rename Barn");
        m.choose("n1/b/n4.menu", "n1/b/n5");
        assert_eq!(m.calls(), vec![("rename".into(), json!({ "id": "b" }))]);
        assert!(busy(&mut m, "n1/b/n4") && !busy(&mut m, "n1/a/n4"));
        m.answer(Err("taken"));
        assert_eq!(m.at("n1/b/n4").tip.as_deref(), Some("taken"));
        assert_eq!(m.at("n1/a/n2").style.pad[1], 4., "a glyph alone at a line's end is its own room, menu or not");
    }

    #[test]
    fn a_menu_asks_again_first() {
        let mut m = Made::of("menu \"More\"\n  item \"Delete\" confirm:\"Really delete\" !delete\n");
        m.choose("n1.menu", "n2");
        assert!(m.calls().is_empty());
        let now = &items(&mut m, "n1.menu")[0];
        assert!(now.danger && now.label == "Really delete");
        m.choose("n1.menu", "n2");
        assert_eq!(m.calls().len(), 1);
    }

    #[test]
    fn rows_are_a_menus_items() {
        let mut m = Made::with("menu \"Go to\"\n  section \"Rooms\" @rooms\n    item ^name args:id !go\n", json!({ "rooms": [{ "id": 4, "name": "Attic" }, { "id": 9, "name": "Cellar" }] }));
        let all = items(&mut m, "n1.menu");
        assert_eq!(all.iter().map(|i| i.label.as_str()).collect::<Vec<_>>(), ["Rooms", "Attic", "Cellar"]);
        m.choose("n1.menu", &all[2].id);
        assert_eq!(m.calls(), vec![("go".into(), json!({ "id": 9 }))]);
    }

    #[test]
    fn a_menubar_says_which_menu() {
        let mut m = Made::of("menubar \"App\" !ran\n  menu \"File\"\n    item \"New\" !new\n  menu \"Edit\"\n    item \"Undo\"\n");
        let bar = m.at("n1");
        assert_eq!((bar.said.role, bar.said.label.as_str()), (Some(Role::Toolbar), "App"));
        m.choose("n2.menu", "n3");
        assert_eq!(told(&m), vec![("new".into(), Value::Null), ("ran".into(), json!("File › New"))]);
        assert!(m.key("n2", "ArrowRight").contains(&Effect::Focus { view: "n4".into() }));
    }

    #[test]
    fn a_toolbar_is_one_stop() {
        let mut m = Made::of("toolbar \"Formatting\"\n  toggle #b \"Bold\"\n  toggle #i \"Italic\"\n  button \"Not now\" disabled\n  divider\n  menu icon:more label:\"More\"\n    item \"Clear\" !clear\n");
        let stops = |m: &mut Made| {
            let mut out = vec![];
            each(&m.view(), &mut |v| if v.on.focus == Some(Focus::Tab) { out.push(v.id.clone()) });
            out
        };
        assert_eq!(stops(&mut m), ["n2"]);
        let to = |id: &str| Effect::Focus { view: id.into() };
        assert!(m.key("n2", "ArrowRight").contains(&to("n3")));
        assert!(m.key("n3", "ArrowRight").contains(&to("n6")), "what's off is passed over");
        assert!(m.key("n6", "ArrowRight").contains(&to("n2")), "and round");
        m.send("n6", Event::Focus { on: true });
        assert_eq!(stops(&mut m), ["n6"], "Tab comes back to where it was left");
        assert!(matches!(m.at("n5").part, Part::Rule { down: true, .. }));
        let mut m = Made::of("toolbar vertical\n  button icon:plus label:Add !add\n  button icon:minus label:Less !less\n");
        assert_eq!(m.at("n1").said.label, "Toolbar");
        assert!(m.key("n2", "ArrowDown").contains(&to("n3")));
    }

    #[test]
    fn a_nav_opens_one_at_a_time() {
        let mut m = Made::of("nav \"Main\"\n  item \"Products\"\n    link \"Clocks\" \"That tick\" href:\"/clocks\" icon:sun\n    link \"Lamps\" href:\"/lamps\"\n  item \"Help\"\n    link \"Write to us\" href:\"https://a.example/help\"\n  link \"Prices\" href:\"/prices\" current\n");
        m.send("n2.popup", Event::Open);
        m.press("n2");
        assert!(open(&mut m, "n2.popup"), "the press that comes with the pointer doesn't shut it");
        m.press("n5");
        assert!(!open(&mut m, "n2.popup") && open(&mut m, "n5.popup"));
        assert!(says(find(&m.at("n3"), &|v| v.id == "n3.s").unwrap()) == "That tick");
        let out = m.press("n6");
        assert!(out.iter().any(|e| matches!(e, Effect::Open { href } if href == "https://a.example/help")));
        assert!(!open(&mut m, "n5.popup"));
        assert!(matches!(m.at("n7").part, Part::Key { latched: true, .. }) && m.at("n7").said.picked == Some(true));
        let mut m = Made::of("nav hover:false\n  item \"One\"\n    link \"Two\" href:\"/two\"\n");
        assert!(matches!(m.at("n2.popup").part, Part::Popup { hover: false, .. }));
        m.press("n2");
        m.press("n2");
        assert!(!open(&mut m, "n2.popup"));
    }

    #[test]
    fn a_panel_floats_at_its_key() {
        let mut m = Made::of("col\n  row\n    text \"Print\"\n    button \"Help\" toggles:#help\n    button \"Help again\" toggles:#help\n  panel #help \"How it works\" +dismissable > popup :right w:60\n    text \"Press it\"\n    button \"Close\" toggles:#help\n");
        let views = |m: &mut Made, id: &str| {
            let mut n = 0;
            each(&m.view(), &mut |v| n += usize::from(v.id == id));
            n
        };
        assert_eq!((views(&mut m, "n6"), open(&mut m, "n4.popup")), (1, false), "drawn once, at the first of its keys");
        assert_eq!(m.at("n1").kids.len(), 1, "not in its own place");
        m.press("n4");
        assert!(open(&mut m, "n4.popup"));
        assert!(matches!(m.at("n4.popup").part, Part::Popup { side: Side::Right, align: Align::End, .. }));
        assert_eq!(m.at("n6").style.w, Some(Len::Pt(240.)));
        assert!(m.words().contains("How it works"));
        m.press("n8");
        assert_eq!((m.get("help"), open(&mut m, "n4.popup")), (json!(false), false));
        m.press("n5");
        m.send("n4.popup", Event::Dismiss);
        assert_eq!(m.get("help"), json!(false));
    }

    #[test]
    fn a_panel_with_no_key_is_in_its_place() {
        let mut m = Made::of("col\n  switch #more \"More\"\n  panel #more \"Settings\"\n    text \"Deep\"\n  panel #stay +dismissable =true\n    text \"Here\"\n");
        assert_eq!(m.words(), "More\nHere");
        m.press("n2.line");
        assert!(m.words().contains("Settings\nDeep"));
        assert!(m.at("n5").on.dismiss);
        m.send("n5", Event::Dismiss);
        assert!(!m.there("n5"));
    }

    #[test]
    fn what_floats_without_dismissable_stays_on_a_desk() {
        let jot = "col\n  button \"Tip\" toggles:#tip\n  card #tip +float\n    text \"Over here\"\n";
        let mut m = Made::of(jot);
        m.press("n2");
        assert!(open(&mut m, "n2.popup") && m.at("n1").kids.len() == 1);
        m.send("n2.popup", Event::Dismiss);
        assert_eq!(m.get("tip"), json!(true));
        let mut m = Made::phone(jot, json!({}));
        m.press("n2");
        m.send("n2.popup", Event::Dismiss);
        assert_eq!(m.get("tip"), json!(false));
        let mut m = Made::of("col\n  button \"Tip\" toggles:#tip\n  card #tip +float +dismissable !gone\n    text \"Over here\"\n");
        m.press("n2");
        m.send("n2.popup", Event::Dismiss);
        assert_eq!((m.get("tip"), m.calls().len()), (json!(false), 1));
    }

    #[test]
    fn a_dialog_shuts_once_its_done() {
        let mut m = Made::of("col\n  dialog #edit \"Edit profile\" \"Everyone sees it\" trigger:\"Edit\" > popup w:100\n    input #name \"Name\"\n    button \"Cancel\" close\n    button \"Save\" args:name !save\n    button \"Clear\" set:#name to:\"\"\n");
        assert!(matches!(&m.at("n2.modal").part, Part::Modal { open: false, kind: ModalKind::Dialog, title, detail, .. } if title == "Edit profile" && detail == "Everyone sees it"));
        assert_eq!(m.at("n2.modal").style.w, Some(Len::Pt(400.)));
        m.press("n2");
        assert_eq!(m.get("edit"), json!(true));
        m.press("n4");
        assert_eq!(m.get("edit"), json!(false));
        m.press("n2");
        m.change("n3", json!("Ada"));
        m.press("n6");
        assert!(open(&mut m, "n2.modal"), "a key that only sets something leaves it open");
        m.press("n5");
        assert!(open(&mut m, "n2.modal") && busy(&mut m, "n5"));
        m.answer(Err("that name is taken"));
        assert!(open(&mut m, "n2.modal"));
        assert_eq!(m.at("n5").tip.as_deref(), Some("that name is taken"));
        m.press("n5");
        m.answer(Ok(json!({})));
        assert!(!open(&mut m, "n2.modal"));
        m.press("n2");
        m.send("n2.modal", Event::Dismiss);
        assert_eq!(m.get("edit"), json!(false));
    }

    #[test]
    fn a_dialog_waits_for_a_yes_and_tells_its_own() {
        let mut m = Made::of("col\n  button \"Open\" toggles:#pay\n  dialog #pay \"Pay\" !moved\n    button \"Pay\" confirm:\"Pay now\" ?pay\n");
        assert!(m.at("n1").kids.iter().all(|k| !matches!(k.part, Part::Key { .. }) || k.id == "n2"), "with no trigger it has no key");
        m.press("n2");
        assert_eq!(told(&m), vec![("moved".into(), json!(true))], "opened by a key elsewhere, it says so");
        m.answer(Ok(json!({})));
        m.press("n4");
        assert!(open(&mut m, "n3.modal") && m.calls().len() == 1, "asked again first");
        m.press("n4");
        let call = asked(&m);
        m.ui.answered(&call, false, "over the limit");
        assert!(open(&mut m, "n3.modal"));
        m.press("n4");
        m.press("n4");
        let call = asked(&m);
        let more = m.ui.answered(&call, true, "");
        m.asked.extend(more);
        assert!(!open(&mut m, "n3.modal"));
        assert_eq!(told(&m)[1], ("moved".into(), json!(false)));
    }

    #[test]
    fn a_row_has_a_dialog_of_its_own() {
        let mut m = Made::with("col @rows\n  dialog \"Edit {^name}\" trigger:\"Edit\" href:\"https://a.example/edit\"\n    button \"Save\" args:id !save\n", json!({ "rows": [{ "id": "a", "name": "Attic" }, { "id": "b", "name": "Barn" }] }));
        let out = m.press("n1/b/n2");
        assert!(out.iter().any(|e| matches!(e, Effect::Open { .. })));
        assert!(open(&mut m, "n1/b/n2.modal") && !open(&mut m, "n1/a/n2.modal"));
        m.press("n1/b/n3");
        m.answer(Ok(json!({})));
        assert!(!open(&mut m, "n1/b/n2.modal"));
    }

    #[test]
    fn one_that_stays_has_a_way_out() {
        let mut m = Made::of("dialog #terms \"Terms\" dismissible:false =true\n  text \"Read them\"\n");
        assert!(matches!(m.at("n1.modal").part, Part::Modal { kind: ModalKind::Alert, open: true, .. }));
        m.send("n1.modal", Event::Dismiss);
        assert_eq!(m.get("terms"), json!(true));
        m.press("n1.shut");
        assert_eq!(m.get("terms"), json!(false));
    }

    #[test]
    fn a_question_is_shut_by_its_answer() {
        let mut m = Made::of("alert #del \"Delete it?\" \"For good\" confirm:\"Delete\" cancel:\"Keep\" tone:danger args:id=7 ?delete =true\n");
        assert!(matches!(m.at("n1.modal").part, Part::Modal { kind: ModalKind::Alert, open: true, .. }));
        assert!(matches!(m.at("n1.yes").part, Part::Key { look: KeyLook::Danger, busy: false, .. }));
        assert_eq!(m.words(), "Keep\nDelete");
        m.press("n1.yes");
        assert_eq!(m.calls(), vec![("delete".into(), json!({ "id": 7 }))]);
        assert!(open(&mut m, "n1.modal") && busy(&mut m, "n1.yes"));
        let call = asked(&m);
        m.ui.answered(&call, false, "it's still in use");
        assert!(open(&mut m, "n1.modal") && !busy(&mut m, "n1.yes"));
        assert!(m.words().contains("it's still in use"));
        m.press("n1.no");
        assert_eq!(m.get("del"), json!(false));
        assert!(!m.words().contains("in use"), "it's a new question the next time");
        m.press("n1.yes");
        let call = asked(&m);
        m.ui.state(json!({ "del": true }));
        m.ui.answered(&call, true, "");
        assert_eq!(m.get("del"), json!(false));
    }

    #[test]
    fn a_questions_call_that_fails_says_why() {
        let mut m = Made::of("alert \"Send it?\" trigger:\"Send\" !send\n");
        m.press("n1");
        assert!(open(&mut m, "n1.modal") && m.calls().is_empty());
        assert!(matches!(m.at("n1.yes").part, Part::Key { look: KeyLook::Go, .. }));
        m.press("n1.yes");
        m.answer(Err("no signal"));
        assert!(open(&mut m, "n1.modal") && m.words().contains("no signal"));
        m.press("n1.yes");
        m.answer(Ok(json!({})));
        assert!(!open(&mut m, "n1.modal"));
        assert_eq!(told(&m)[0].1, json!("confirm"));
    }

    #[test]
    fn a_drawer_comes_from_its_side() {
        let mut m = Made::of("col\n  drawer #a \"Cart\" side:right\n    text \"Two\"\n  drawer #b \"Near\" snap:[0.4,0.9]\n    text \"Three\"\n");
        assert!(matches!(m.at("n2.modal").part, Part::Modal { kind: ModalKind::Right, .. }));
        assert!(matches!(&m.at("n4.modal").part, Part::Modal { kind: ModalKind::Bottom, snap, .. } if *snap == [0.4, 0.9]));
        assert_eq!(snaps("50%|320px"), [0.5, 320.]);
        assert!(m.at("n2.modal").style.place.is_some(), "it takes no room where it's written");
    }

    #[test]
    fn a_widget_with_only_shut_dialogs_shows_nothing() {
        assert!(Made::of("col\n  dialog #a \"A\"\n    text \"Words\"\n  toast #b \"Saved\"\n").ui.empty());
        assert!(!Made::of("dialog \"A\"\n  text \"Words\"\n").ui.empty());
    }

    #[test]
    fn a_toast_takes_its_state_back() {
        let mut m = Made::of("col\n  button \"Save\" set:#saved to:true\n  toast #saved \"Saved\" \"It's live\" tone:positive action:\"Undo\" !undo\n");
        assert!(!open(&mut m, "n3"));
        m.press("n2");
        assert_eq!((open(&mut m, "n3"), m.get("saved")), (true, json!(false)));
        assert!(matches!(m.at("n3").part, Part::Toast { ms: 5000, .. }));
        assert!(matches!(m.at("n3.m").part, Part::Mark { mark: Mark::Done, .. }));
        m.send("n3", Event::Dismiss);
        assert!(!open(&mut m, "n3") && m.calls().is_empty());
        m.press("n2");
        m.press("n3.do");
        assert_eq!(told(&m), vec![("undo".into(), json!("action"))]);
        m.answer(Err("too late"));
        assert!(open(&mut m, "n3") && m.words().contains("too late"));
        m.press("n3.do");
        m.answer(Ok(json!({})));
        assert!(!open(&mut m, "n3"));
    }

    #[test]
    fn a_toast_that_stays_is_put_away() {
        let mut m = Made::of("col\n  toast #a \"Lost\" sticky !seen =true\n  toast #b \"Moved\" duration:900 action:\"OK\" =true\n");
        assert!(open(&mut m, "n2") && open(&mut m, "n3"));
        assert_eq!(told(&m), vec![("seen".into(), json!("shown"))]);
        assert!(matches!(m.at("n2").part, Part::Toast { ms: 0, .. }) && matches!(m.at("n3").part, Part::Toast { ms: 900, .. }));
        m.press("n2.x");
        m.press("n3.do");
        assert!(!open(&mut m, "n2") && !open(&mut m, "n3"));
        assert_eq!(m.calls().len(), 1, "a key with no action calls nothing");
    }

    #[test]
    fn an_accordion_lists_whats_open() {
        let jot = |many: &str| format!("accordion #open {many} =Shipping !moved\n  item \"Shipping\" \"2 days\" icon:mail\n    text \"By post\"\n  item \"Returns\" value:back\n    text \"In a month\"\n  item \"Gifts\" disabled\n    text \"No\"\n");
        let mut m = Made::of(&jot(""));
        assert!(m.words().contains("By post") && !m.words().contains("In a month"));
        assert_eq!((icon_at(&m.at("n2")), icon_at(&m.at("n4"))), (Some("chevron".into()), Some("chevron-right".into())));
        m.press("n4");
        assert_eq!((m.get("open"), told(&m)), (json!(["back"]), vec![("moved".into(), json!(["back"]))]));
        m.answer(Ok(json!({})));
        m.press("n4");
        assert_eq!(m.get("open"), json!([]));
        assert!(m.at("n6").said.off && !m.at("n6").on.press);
        m.press("n6");
        assert_eq!(m.get("open"), json!([]));
        assert!(m.key("n2", "End").contains(&Effect::Focus { view: "n4".into() }));
        let mut m = Made::of(&jot("multiple"));
        m.press("n4");
        assert_eq!(m.get("open"), json!(["Shipping", "back"]));
        assert_eq!(m.at("n4").said.open, Some(true));
        let mut m = Made::with("accordion #open @faq\n  item ^q\n    text ^a\n", json!({ "faq": [{ "id": "x", "q": "Why", "a": "So" }] }));
        m.press("n1/x/n2");
        assert_eq!((m.get("open"), m.words()), (json!(["Why"]), "Why\nSo".into()));
    }

    #[test]
    fn a_line_opens_whats_under_it() {
        let mut m = Made::phone("col\n  collapsible #more \"Line items\" !looked\n    text \"Lamp\"\n  collapsible\n    text \"Post\"\n", json!({}));
        assert_eq!(m.words(), "Line items\nDetails");
        assert_eq!(m.at("n2").style.min_h, Some(Len::Pt(44.)));
        m.press("n2");
        assert_eq!((m.words(), m.get("more")), ("Line items\nLamp\nDetails".into(), json!(true)));
        assert_eq!(told(&m), vec![("looked".into(), json!(true))]);
        m.press("n4");
        assert!(m.words().ends_with("Details\nPost"));
        m.press("n4");
        assert!(!m.words().contains("Post"));
    }

    fn page(m: &mut Made, id: &str) -> usize {
        let Part::Pager { index, .. } = m.at(id).part else { panic!() };
        index
    }

    #[test]
    fn a_carousel_goes_a_page_at_a_time() {
        let shots = json!({ "shots": [{ "id": 1, "name": "One" }, { "id": 2, "name": "Two" }, { "id": 3, "name": "Three" }] });
        let mut m = Made::with("carousel @shots #page \"Featured\" !slide\n  text ^name\n", shots.clone());
        assert_eq!((m.get("page"), says(&m.at("n1.at"))), (json!(1), "1 of 3".into()));
        assert!(m.at("n1.prev").said.off);
        m.press("n1.prev");
        m.press("n1.next");
        assert_eq!((m.get("page"), page(&mut m, "n1")), (json!(2), 1));
        assert_eq!(told(&m), vec![("slide".into(), json!(2))]);
        m.change("n1", json!(2));
        assert_eq!((m.get("page"), says(&m.at("n1.at"))), (json!(3), "3 of 3".into()));
        assert!(m.at("n1.next").said.off);
        let mut m = Made::with("carousel @shots per:2 loop\n  text ^name\n", shots);
        assert_eq!(says(&m.at("n1.at")), "1 of 2");
        m.press("n1.prev");
        assert_eq!(page(&mut m, "n1"), 1, "round to the last");
        m.press("n1.next");
        assert_eq!(page(&mut m, "n1"), 0);
        assert!(!Made::of("carousel\n  text \"Alone\"\n").there("n1.bar"));
    }

    #[test]
    fn a_carousel_plays_until_its_stopped() {
        let mut m = Made::of("carousel #at play:2\n  text \"a\"\n  text \"b\"\n");
        m.wait(1900.);
        assert_eq!(m.get("at"), json!(1));
        m.wait(200.);
        assert_eq!(m.get("at"), json!(2));
        m.wait(2100.);
        assert_eq!(m.get("at"), json!(1), "and round");
        m.send("n1.all", Event::Hover { on: true });
        m.wait(9000.);
        assert_eq!(m.get("at"), json!(1), "it waits for the pointer");
        m.send("n1.all", Event::Hover { on: false });
        m.wait(1000.);
        m.press("n1.next");
        m.wait(1500.);
        assert_eq!(m.get("at"), json!(2), "turned by hand, its time starts over");
        m.press("n1.play");
        m.wait(9000.);
        assert_eq!((m.get("at"), m.at("n1.play").said.label), (json!(2), "Play".into()));
    }
}
