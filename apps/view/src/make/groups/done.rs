//! What's done with a group's items: gone to, picked, found, moved and renamed.

use jot_runtime::value::same;
use serde_json::json;

use super::*;

/// What happened to an item.
pub(super) fn used(ui: &mut Ui, g: &Rc<Group>, k: usize, e: &Event) {
    match e {
        Event::Press { mods } if g.many.is_some() => {
            let on = |m: &str| mods.iter().any(|x| x == m);
            let how = if g.many == Some(false) { How::Only } else if on("shift") { How::Extend } else if on("mod") || g.phone { How::Flip } else { How::Only };
            pick(ui, g, k, how, None);
        }
        Event::Double => edit(ui, g, k),
        Event::Focus { on: true } => {
            noted(ui, g, k, 0.);
            // The keyboard went elsewhere: what was carried goes back.
            if g.carry(ui).is_some_and(|c| c.key != g.items[k].key) {
                ui.hold(&g.carried()).value = Value::Null;
            }
            if ui.held(&g.sub("acts")).at.as_ref().is_some_and(|at| *at != g.items[k].key) {
                ui.hold(&g.sub("acts")).at = None;
            }
        }
        Event::Focus { on: false } => left(ui, g, k),
        Event::Size { x, y, w, h } => {
            ui.boxed(&g.items[k].view, [*x, *y, *w, *h]);
            let sight = g.sub("sight");
            if g.has("virtual") && *h > 0. && (f64::from(*h) - ui.held(&sight).n).abs() > 0.5 {
                ui.hold(&sight).n = f64::from(*h);
            }
        }
        Event::Key { key } => keyed(ui, g, k, key),
        _ => {}
    }
}

/// The keyboard is on an item (or, `inside`, on a key of its own).
pub(super) fn noted(ui: &mut Ui, g: &Group, k: usize, inside: f64) {
    let near = g.items[k + 1..].iter().take(NEAR).chain(g.items[..k].iter().rev().take(NEAR)).map(|o| Value::String(o.key.clone())).collect();
    let now = ui.hold(&g.sub("now"));
    (now.at, now.open, now.n, now.value) = (Some(g.items[k].key.clone()), true, inside, Value::Array(near));
}

pub(super) fn left(ui: &mut Ui, g: &Group, k: usize) {
    if ui.held(&g.sub("now")).at.as_deref() == Some(&g.items[k].key) {
        ui.hold(&g.sub("now")).open = false;
    }
}

/// Takes the keyboard to an item, drawn first when it's out of sight.
pub(super) fn go(ui: &mut Ui, g: &Group, k: usize) {
    let view = g.items[k].view.clone();
    ui.hold(&g.sub("now")).at = Some(g.items[k].key.clone());
    if g.has("virtual") {
        let (tall, sight) = (g.tall(ui), g.sub("sight"));
        let [_, y, w, h] = ui.held(&sight).size.unwrap_or([0., 0., 0., tall * (FIRST - SPARE) as f32]);
        let top = k as f32 * tall;
        let y = if top < y { top } else { y.max(top + tall - h) };
        ui.boxed(&sight, [0., y, w, h]);
        ui.effect(Effect::Reveal { view: view.clone() });
    }
    ui.effect(Effect::Focus { view });
}

fn keyed(ui: &mut Ui, g: &Rc<Group>, k: usize, key: &str) {
    let one = &g.items[k];
    if let Some(c) = g.carry(ui).filter(|c| c.key == one.key) {
        return carrying(ui, g, c, key);
    }
    let sorts = g.has("sortable") || g.board.is_some();
    // A letter goes on with the word that's being typed, Space too.
    let typing = g.has("typeahead") && ui.now - ui.held(&g.sub("typed")).n <= WORD;
    if g.has("typeahead") && (key.chars().count() == 1 && key != " " || key == " " && typing) {
        return seek(ui, g, k, key);
    }
    match key {
        "Enter" | "F2" if g.has("editable") => edit(ui, g, k),
        " " | "Enter" if g.many.is_some() => pick(ui, g, k, How::Flip, None),
        " " | "Enter" if sorts => lift(ui, g, k),
        "shift+ " | "shift+Enter" => pick(ui, g, k, How::Extend, Some(k)),
        "mod+a" => {
            let all: Vec<usize> = (0..g.items.len()).collect();
            let all = if g.picked(ui).len() == all.len() { vec![] } else { all };
            take(ui, g, &all);
        }
        "Escape" | "ArrowRight" if ui.held(&g.sub("acts")).at.as_deref() == Some(&one.key) => {
            ui.hold(&g.sub("acts")).at = None;
            go(ui, g, k);
        }
        "Escape" => take(ui, g, &[]),
        "ArrowLeft" if g.has("swipe") && g.way == Way::Down => {
            ui.hold(&g.sub("acts")).at = Some(one.key.clone());
            if let Some((b, _)) = swiped(&g.n.kids).first() {
                ui.effect(Effect::Focus { view: one.at.name(&b.key) });
            }
        }
        _ => {
            if let Some(arrow) = key.strip_prefix("alt+").filter(|_| sorts) {
                nudge(ui, g, k, arrow);
            } else if let Some(way) = key.strip_prefix("shift+") {
                if let Some(to) = g.next(ui, k, way) {
                    go(ui, g, to);
                    pick(ui, g, to, How::Extend, Some(k));
                }
            } else if let Some(to) = g.next(ui, k, key) {
                go(ui, g, to);
            }
        }
    }
}

/// Finds an item by how its words start: the same letter again steps through those that start with it.
fn seek(ui: &mut Ui, g: &Group, from: usize, letter: &str) {
    let at = g.sub("typed");
    let now = ui.now;
    let was = ui.held(&at);
    let mut words = if now - was.n <= WORD { was.words.clone() } else { String::new() };
    words.push_str(&plain(letter));
    let first: String = words.chars().take(1).collect();
    let again = words.chars().all(|c| first.starts_with(c));
    let sought = if again { &first } else { &words };
    let start = if again { from + 1 } else { from };
    let count = g.items.len();
    let found = (0..count).map(|k| (start + k) % count).find(|k| !g.items[*k].off && plain(&reads(ui, &g.items[*k].kids, &g.items[*k].at)).starts_with(sought.as_str()));
    let h = ui.hold(&at);
    (h.words, h.n) = (words, now);
    if let Some(k) = found {
        go(ui, g, k);
    }
}

// ---------------------------------------------------------------- picking

/// Picks an item: it alone, it too (or no longer), or all from the last one picked to it.
fn pick(ui: &mut Ui, g: &Rc<Group>, k: usize, how: How, from: Option<usize>) {
    if g.items[k].off {
        return;
    }
    let mark = g.sub("mark");
    let keys = |of: &[usize]| Value::Array(of.iter().map(|k| Value::String(g.items[*k].key.clone())).collect());
    let mut now = g.picked(ui);
    if g.many != Some(true) || how == How::Only {
        let h = ui.hold(&mark);
        (h.at, h.value) = (Some(g.items[k].key.clone()), keys(&[]));
        return take(ui, g, &[k]);
    }
    if how == How::Flip {
        match now.iter().position(|x| *x == k) {
            Some(at) => drop(now.remove(at)),
            None => now.push(k),
        }
        let h = ui.hold(&mark);
        (h.at, h.value) = (Some(g.items[k].key.clone()), keys(&now));
        return take(ui, g, &now);
    }
    // From where the last pick was, else from where the keyboard was; what was picked besides stays.
    let from = match ui.held(&mark).at.as_ref().and_then(|at| g.place(at)) {
        Some(at) => at,
        None => {
            let at = from.or_else(|| ui.held(&g.sub("now")).at.as_ref().and_then(|at| g.place(at))).unwrap_or(k);
            let h = ui.hold(&mark);
            (h.at, h.value) = (Some(g.items[at].key.clone()), keys(&now));
            at
        }
    };
    let run: Vec<usize> = (from.min(k)..=from.max(k)).filter(|k| !g.items[*k].off).collect();
    let mut out: Vec<usize> = ui.held(&mark).value.as_array().into_iter().flatten().filter_map(|v| g.place(v.as_str()?)).filter(|k| !run.contains(k)).collect();
    out.extend(run);
    take(ui, g, &out);
}

/// Just these are picked: kept, and told as its actions take it.
fn take(ui: &mut Ui, g: &Rc<Group>, picked: &[usize]) {
    if g.picked(ui) == picked {
        return;
    }
    let value = g.values(picked);
    let (own, to) = (g.clone(), value.clone());
    told(ui, &g.n, &g.at, value, move |ui| keep(ui, &own.n, &own.id, to.clone()));
}

impl Group {
    fn values(&self, picked: &[usize]) -> Value {
        let mut all = picked.iter().map(|k| self.items[*k].value.clone());
        if self.many == Some(true) { Value::Array(all.collect()) } else { all.next().unwrap_or_default() }
    }
}

// ---------------------------------------------------------------- moving

/// What happened to the view its items are in: something dropped, a rectangle drawn, a scroll.
pub(super) fn penned(ui: &mut Ui, g: &Rc<Group>, first: usize, e: &Event) {
    match e {
        Event::Moved { item, from, index } => {
            let from = from.strip_suffix(".in").or_else(|| from.strip_suffix(".body")).unwrap_or(from);
            let from = if g.board.is_some() && from != g.id { from.to_string() } else { g.n.key.clone() };
            settle(ui, g, &Carry { key: item.clone(), from, to: g.n.key.clone(), index: index + first }, "Dropped");
        }
        Event::Lasso { items, add } => lassoed(ui, g, items, *add),
        Event::Scroll { y, w, h, inner_h, .. } => {
            let (sight, was) = (g.sub("sight"), g.window(ui));
            ui.boxed(&sight, [0., *y, *w, *h]);
            if g.window(ui) != was {
                ui.touch();
            }
            if g.has("stick") {
                let away = y + h < inner_h - 24.;
                let last = g.items.last().map(|o| o.key.clone()).unwrap_or_default();
                if ui.held(&sight).open != away || !away && ui.held(&sight).words != last {
                    ui.hold(&sight).open = away;
                    ui.typed(&sight, &last);
                }
            }
        }
        _ => {}
    }
}

/// Picks what a rectangle touches as it's drawn, and tells it once it rests.
fn lassoed(ui: &mut Ui, g: &Rc<Group>, items: &[String], add: bool) {
    let base = g.sub("lasso");
    if items.is_empty() {
        let was = if add { g.values(&g.picked(ui)) } else { Value::Array(vec![]) };
        ui.hold(&base).value = was;
    }
    let mut next: Vec<Value> = ui.held(&base).value.as_array().filter(|_| add).cloned().unwrap_or_default();
    for k in items.iter().filter_map(|k| g.place(k)) {
        if !next.iter().any(|v| same(v, &g.items[k].value)) {
            next.push(g.items[k].value.clone());
        }
    }
    let next = Value::Array(next);
    if next == g.values(&g.picked(ui)) {
        return;
    }
    if !g.n.before() {
        keep(ui, &g.n, &g.id, next.clone());
    }
    let g = g.clone();
    ui.later(&base, 250., move |ui| {
        let (own, to) = (g.clone(), next.clone());
        told(ui, &g.n, &g.at, next.clone(), move |ui| keep(ui, &own.n, &own.id, to.clone()));
    });
}

/// The lists that trade rows with this one, in the widget's order.
pub(super) fn board_of(ui: &Ui, n: &Node) -> String {
    Some(ui.store.said(n, "group", &At::default())).filter(|g| !g.is_empty()).unwrap_or_else(|| "board".into())
}

fn boards(ui: &Ui, name: &str) -> Vec<Rc<Node>> {
    let mut out = vec![];
    if let Some(root) = &ui.tree.root {
        root.each(&mut |n| {
            if n.has("transfer") && n.bind.is_some() && board_of(ui, n) == name {
                out.push(n.clone());
            }
        });
    }
    out
}

/// The rows a list on a board shows.
fn shown(ui: &Ui, n: &Node) -> Vec<String> {
    ui.store.items(n, &At::default()).unwrap_or_default().into_iter().map(|it| it.key).collect()
}

/// Says where an item is now.
fn say_place(ui: &mut Ui, g: &Group, c: &Carry, verb: &str) {
    let words = g.items.iter().find(|o| o.key == c.key).map(|o| reads(ui, &o.kids, &o.at)).unwrap_or_else(|| c.key.clone());
    let to = ui.tree.root.as_ref().filter(|_| g.board.is_some()).and_then(|r| find_node(r, &c.to));
    let (list, count) = to.map_or((String::new(), g.order.len()), |n| (format!(", {}", named(ui, &n, &At::default())), shown(ui, &n).len() + usize::from(c.from != c.to)));
    let at = format!("position {} of {count}", c.index + 1);
    let said = match verb {
        "" => format!("{words}{list}, {at}."),
        "Moved" => format!("Moved {words} back{list} to {at}."),
        "Dropped" => format!("Dropped {words}{list} at {at}."),
        verb => format!("{verb} {words}{list}, {at}."),
    };
    ui.say(&said, true);
}

/// Picks an item up, to move it with the arrows.
fn lift(ui: &mut Ui, g: &Group, k: usize) {
    let c = Carry { key: g.items[k].key.clone(), from: g.n.key.clone(), to: g.n.key.clone(), index: k };
    ui.hold(&g.carried()).value = c.value();
    say_place(ui, g, &c, "Picked up");
}

/// A key while an item is carried: it moves, it's put down, or it goes back.
fn carrying(ui: &mut Ui, g: &Rc<Group>, mut c: Carry, key: &str) {
    let view = g.place(&c.key).map(|k| g.items[k].view.clone());
    if matches!(key, " " | "Enter" | "Escape") {
        ui.hold(&g.carried()).value = Value::Null;
        if key == "Escape" {
            c.to = c.from.clone();
            c.index = if c.from == g.n.key { g.order.iter().position(|k| *k == c.key).unwrap_or(0) } else { origin(ui, &c) };
            say_place(ui, g, &c, "Moved");
        } else {
            settle(ui, g, &c, "Dropped");
            return ui.effect(Effect::Focus { view: moved(&view.unwrap_or_default(), &c) });
        }
    } else {
        let Some(next) = step(ui, g, &c, key) else { return };
        ui.hold(&g.carried()).value = next.value();
        say_place(ui, g, &next, "");
    }
    if let Some(view) = view {
        ui.effect(Effect::Focus { view });
    }
}

/// A row's view once it's in the list it was put in.
fn moved(view: &str, c: &Carry) -> String {
    view.replacen(&format!("{}/", c.from), &format!("{}/", c.to), 1)
}

fn origin(ui: &Ui, c: &Carry) -> usize {
    ui.tree.root.as_ref().and_then(|r| find_node(r, &c.from)).and_then(|n| shown(ui, &n).iter().position(|k| *k == c.key)).unwrap_or(0)
}

/// Where an arrow takes what's carried: along its list, or to the next one of its board.
fn step(ui: &Ui, g: &Group, c: &Carry, key: &str) -> Option<Carry> {
    let last = g.items.len().saturating_sub(1);
    let mut next = c.clone();
    let sideways = matches!(key, "ArrowLeft" | "ArrowRight");
    match &g.board {
        Some(board) if sideways && g.way == Way::Down => {
            let lists = boards(ui, board);
            let at = lists.iter().position(|n| n.key == c.to)?;
            let to = if key == "ArrowLeft" { at.checked_sub(1)? } else { at + 1 };
            let to = lists.get(to)?;
            let room = shown(ui, to).iter().filter(|k| to.key != c.from || **k != c.key).count();
            next.to = to.key.clone();
            next.index = c.index.min(room);
        }
        _ => {
            next.index = match (g.way, key) {
                (_, "Home") => 0,
                (_, "End") => last,
                (Way::Cells(n), "ArrowUp") => c.index.checked_sub(n)?,
                (Way::Cells(n), "ArrowDown") => c.index + n,
                (Way::Down, "ArrowLeft" | "ArrowRight") => return None,
                (_, "ArrowUp" | "ArrowLeft") => c.index.checked_sub(1)?,
                _ => c.index + 1,
            };
        }
    }
    (next.index <= last || next.to != c.to).then_some(next).filter(|n| n != c)
}

/// Moves an item one place, or to the next list, at once.
fn nudge(ui: &mut Ui, g: &Rc<Group>, k: usize, arrow: &str) {
    let c = Carry { key: g.items[k].key.clone(), from: g.n.key.clone(), to: g.n.key.clone(), index: k };
    let Some(next) = step(ui, g, &c, arrow) else { return };
    let view = moved(&g.items[k].view, &next);
    ui.hold(&g.sub("now")).at = Some(c.key.clone());
    settle(ui, g, &next, "");
    ui.effect(Effect::Focus { view });
}

/// Puts an item where it was dropped, in its own list or another, and tells it.
fn settle(ui: &mut Ui, g: &Rc<Group>, c: &Carry, verb: &str) {
    say_place(ui, g, c, verb);
    if g.board.is_some() {
        return across(ui, c);
    }
    let mut keys: Vec<String> = g.order.iter().filter(|k| **k != c.key).cloned().collect();
    keys.insert(c.index.min(keys.len()), c.key.clone());
    if keys == g.order {
        return;
    }
    let value = Value::Array(keys.iter().cloned().map(Value::String).collect());
    let (g2, order) = (g.clone(), value.clone());
    told(ui, &g.n, &g.at, value, move |ui| {
        if ui.store.items(&g2.n, &g2.at).is_none() {
            ui.hold(&g2.sub("order")).value = order.clone();
            return;
        }
        // What a filter hides stays after what it shows.
        let mut left: Vec<(String, Value)> = rows(ui, &g2.n, &g2.at).into_iter().enumerate().map(|(i, r)| (key_of(&r, i), r)).collect();
        let mut all: Vec<Value> = keys.iter().filter_map(|k| left.iter().position(|(key, _)| key == k).map(|at| left.remove(at).1)).collect();
        all.extend(left.into_iter().map(|(_, r)| r));
        put_rows(ui, &g2.n, &g2.at, all);
    });
}

/// Moves a row between two lists of a board (or along one), before the one shown at its new place. Both lists
/// hear it, and it waits for either's yes.
fn across(ui: &mut Ui, c: &Carry) {
    let Some(root) = ui.tree.root.clone() else { return };
    let (Some(from), Some(to)) = (find_node(&root, &c.from), find_node(&root, &c.to)) else { return };
    let (Some(a), Some(b)) = (from.bind.clone(), to.bind.clone()) else { return };
    let at = At::default();
    if from.key == to.key && shown(ui, &from).iter().position(|k| *k == c.key) == Some(c.index) {
        return;
    }
    let Some(row) = rows(ui, &from, &at).into_iter().enumerate().find(|(i, r)| key_of(r, *i) == c.key).map(|(_, r)| r) else { return };
    let value = json!({ "item": row, "from": a, "to": b, "index": c.index });
    let (first, second) = if to.before() || !from.before() { (to.clone(), from.clone()) } else { (from.clone(), to.clone()) };
    let (c, payload) = (c.clone(), value.clone());
    let twice = second.key != first.key;
    told(ui, &first, &at, value, move |ui| {
        let at = At::default();
        let mut row = row.clone();
        let mut left = rows(ui, &from, &at);
        let Some(was) = left.iter().enumerate().position(|(i, r)| key_of(r, i) == c.key) else { return };
        left.remove(was);
        if from.key != to.key {
            // The keyboard goes with it, not to what was next to it.
            ui.hold(&format!("{}.now", from.key)).open = false;
        }
        put_rows(ui, &from, &at, left);
        let mut all = rows(ui, &to, &at);
        if all.iter().enumerate().any(|(i, r)| key_of(r, i) == c.key) && let Some(o) = row.as_object_mut() {
            o.insert("id".into(), Value::String(format!("{}-{b}", c.key)));
        }
        let seen = shown(ui, &to);
        let place = |k: &String| all.iter().enumerate().position(|(i, r)| key_of(r, i) == *k);
        let put = seen.get(c.index).and_then(place).or_else(|| seen.last().and_then(place).map(|p| p + 1)).unwrap_or(all.len());
        all.insert(put, row);
        put_rows(ui, &to, &at, all);
        if twice {
            ui.fire(&second, &at, Press { value: payload.clone(), ..Press::default() });
        }
    });
}

// ---------------------------------------------------------------- renaming

/// The field an item is renamed by (`field:`, else the first it shows), and the node that shows it.
pub(super) fn renames(ui: &Ui, g: &Group) -> Option<(String, Option<String>)> {
    fn field(e: &Expr) -> Option<&str> {
        match e {
            Expr::Field(f) => Some(f),
            Expr::Words(parts) => parts.iter().find_map(field),
            _ => None,
        }
    }
    fn go(kids: &[Rc<Node>], named: &str) -> Option<(String, String)> {
        kids.iter().find_map(|k| {
            let own = k.text.as_ref().or(k.value.as_ref()).and_then(field).filter(|f| (named.is_empty() || *f == named) && k.kind != "button");
            own.map(|f| (f.to_string(), k.key.clone())).or_else(|| go(&k.kids, named))
        })
    }
    g.n.bind.as_ref()?;
    let named = ui.store.said(&g.n, "field", &g.at);
    match go(&g.n.kids, &named) {
        Some((f, node)) => Some((f, Some(node))),
        None => (!named.is_empty()).then_some((named, None)),
    }
}

pub(super) fn edit(ui: &mut Ui, g: &Group, k: usize) {
    let Some((field, _)) = renames(ui, g).filter(|_| g.has("editable")) else { return };
    let words = text(&ui.store.row(&g.items[k].at)[field.as_str()]).into_owned();
    let h = ui.hold(&g.sub("edit"));
    (h.at, h.words) = (Some(g.items[k].key.clone()), words);
    ui.effect(Effect::Focus { view: format!("{}.edit", g.items[k].view) });
}

/// Writes an item's new name; with none, or the one it had, it stays as it was.
pub(super) fn rename(ui: &mut Ui, g: &Rc<Group>, k: usize, words: &str) {
    ui.hold(&g.sub("edit")).at = None;
    let (Some((field, _)), Some(bind)) = (renames(ui, g), g.n.bind.clone()) else { return };
    let (key, words) = (g.items[k].key.clone(), words.trim().to_string());
    let mut row = ui.store.row(&g.items[k].at).clone();
    if words.is_empty() || !row.is_object() || text(&row[field.as_str()]) == words {
        return;
    }
    row[field.as_str()] = Value::String(words.clone());
    let value = json!({ "id": key, "field": field, "value": words, "item": row });
    told(ui, &g.n, &g.at, value, move |ui| {
        let mut all = ui.store.read(&bind).into_owned();
        let row = all.as_array_mut().into_iter().flatten().enumerate().find(|(i, r)| key_of(r, *i) == key);
        if let Some((_, row)) = row {
            row[field.as_str()] = Value::String(words.clone());
            ui.set(&bind, all);
        }
    });
}
