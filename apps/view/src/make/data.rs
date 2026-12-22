//! A table: its columns, rows, sorting, selection and keys.

use std::cmp::Ordering;
use std::collections::HashSet;

use jot_runtime::format::grouped;
use jot_runtime::store::clean;

use super::*;
use crate::event::Effect;

/// Past this many rows, only those near what's in sight are drawn.
const MANY: usize = 200;
/// How tall a table of many rows is when nothing says, as Jot's is.
const TALL: f32 = 420.;
/// Rows drawn past each end of what's in sight, and how many go by before it's drawn again.
const SPARE: usize = 20;
const STEP: usize = 10;
/// Rows whose words are measured for a column's width.
const ENOUGH: usize = 300;
/// Between a cell's words and the next cell's: this much on each side.
const BETWEEN: f32 = 8.;
/// The house's arrow in a sorted column's header, and the room it takes.
const ARROW: f32 = 10.;
const ARROWED: f32 = ARROW + 4.;
/// The most a phone's column keeps for its longest word: a longer one breaks.
const WORD: f32 = 80.;
/// Over and under a phone's words, when they take more than a line.
const ROUND: f32 = 8.;
/// In a stacked row: between two of its columns, a column's name and what it holds, and two lines.
const APART: f32 = 14.;
const NAMED: f32 = 5.;
const UNDER: f32 = 2.;

struct Column {
    /// None for one made from the rows' own fields.
    node: Option<Rc<Node>>,
    label: String,
    /// What it holds of a row: what it sorts by, and copies as.
    read: Option<Expr>,
    /// What `sort:` calls it; none, it doesn't sort.
    by: Option<String>,
    /// What each cell draws; empty, the value's words.
    template: Vec<Rc<Node>>,
    /// All it holds is figures.
    figures: bool,
    side: Justify,
}

/// A column's width, the same in every line since each line is laid by itself.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Width {
    w: f32,
    /// What it takes at least, when it takes what the others leave.
    least: Option<f32>,
}

/// A table as it's drawn, for what's done to it: its rows in the order they're shown.
struct Shown {
    n: Rc<Node>,
    at: At,
    id: String,
    columns: Vec<Column>,
    widths: Vec<Width>,
    /// On a phone, the column holding the most words: it's cut where its row ends, the others wrap whole.
    longest: Option<usize>,
    /// On a phone, some words take more than a line.
    wraps: bool,
    /// On a phone, its columns can't all be read side by side: a row is its first words, and under them the rest by name.
    stacks: bool,
    rows: Vec<Item>,
    /// It has a column of boxes.
    chooses: bool,
    /// Its element without its actions, when a press of a row does what its line says (`open:`, `href:`).
    opens: Option<Rc<Node>>,
    off: bool,
    /// Room at a line's ends.
    edge: f32,
    /// How tall every row is, when only some are drawn.
    tall: Option<f32>,
}

impl Cx<'_> {
    /// Rows under a line of small words, a hairline between each two. It scrolls in the height it's given, its header
    /// staying; and on a desk sideways, when its columns need more room than there is. A phone's always fits.
    pub fn table(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let Some(all) = self.ui.store.items(&without(n, &["filter", "limit"]), &i.at) else {
            self.fault(n, "the table has no rows: bind some, `table @rows`");
            return None;
        };
        let columns = self.table_columns(n, i, &all);
        let rows = self.table_order(n, i, &columns, &all);
        let chooses = self.on(n, "select", i) || n.has("select") || n.has("multiselect");
        let opens = Rc::new(Node { events: vec![], props: without(n, &["confirm", "sort"]).props, ..Node::clone(n) });
        let opens = rows.first().is_some_and(|it| self.acts(&opens, &i.at(&it.at))).then_some(opens);
        let edge = if i.alone() { self.sizes().inset } else { 0. };
        let mut shown = Shown { n: n.clone(), at: i.at.clone(), id: id.clone(), columns, widths: vec![], longest: None, wraps: false, stacks: false, rows, chooses, opens, off: self.off(n, i), edge, tall: None };
        let room = [self.ui.held(&id).size.map(|b| b[2]).or(self.ui.env.width), t.len("w").and_then(points)].into_iter().flatten().reduce(f32::min);
        let across = if self.phone() {
            self.table_fitted(&mut shown, &all, i, room);
            None
        } else {
            self.table_widths(&mut shown, &all, i, room)
        };
        if shown.rows.len() > MANY {
            let s = self.sizes();
            let line = if shown.wraps { 2. * s.body.line + 2. * ROUND } else { s.row };
            let line = shown.columns.iter().flat_map(|c| &c.template).map(|k| self.cell_tall(k) + 8.).fold(line, f32::max);
            shown.tall = Some(if shown.stacks { self.stacked_tall(&shown, room) } else { line });
        }
        let shown = Rc::new(shown);

        let foot = self.table_foot(&shown, i, all.len());
        let mut kids = vec![];
        if !shown.columns.is_empty() && (shown.chooses || shown.columns.iter().any(|c| shown.heads(c))) {
            kids.push(self.table_head(&shown, i));
        }
        let mut wrong = Some(self.ui.error(&id)).filter(|e| !e.is_empty()).map(|e| self.wrong(&id, e, i));
        if shown.rows.is_empty() {
            kids.push(self.table_none(&shown, i, all.len()));
        } else {
            let (lines, failed) = self.table_rows(&shown, i, foot.is_some());
            wrong = wrong.or(failed);
            kids.push(self.table_body(&shown, lines, t, foot.is_some()));
        }
        let scrolls = kids.last().is_some_and(|v| v.style.grow > 0.);
        if let Some(whole) = across {
            let all = View::down(format!("{id}.wide"), 0., kids).style(|s| {
                s.w = Some(Len::Pt(whole));
                s.h = scrolls.then_some(Len::Of { of: 1. });
            });
            kids = vec![self.scrolled(&format!("{id}.across"), all, Axis::Across, false).style(|s| s.grow = if scrolls { 1. } else { 0. })];
        }
        kids.extend(foot);
        kids.extend(wrong);
        let mut v = View::down(&id, 0., kids).said(|s| {
            s.role = Some(Role::Table);
            s.label = [self.said(n, "label", i), self.label(n, i), n.bind.clone().unwrap_or_default()].into_iter().find(|s| !s.is_empty()).unwrap_or_else(|| "table".into());
        });
        if shown.tall.is_some() && !t.has("maxh") {
            // A share of a column's height has a least; `h:` goes over this.
            *(if t.has("grow") { &mut v.style.min_h } else { &mut v.style.h }) = Some(Len::Pt(TALL));
        }
        if i.lay == Lay::Line && !t.has("w") {
            v.style.grow = 1.;
        }
        v.on.size = true;
        self.hand(&id.clone(), move |ui, e| {
            if let Event::Size { x, y, w, h } = e
                && ui.held(&id).size.is_none_or(|b| (b[2] - w).abs() > 0.5)
            {
                ui.hold(&id).size = Some([*x, *y, *w, *h]);
            }
        });
        Some(v)
    }

    // ---------------------------------------------------------------- what's in it

    /// Its columns: those written, else one for each field the rows have.
    fn table_columns(&self, n: &Node, i: &In, rows: &[Item]) -> Vec<Column> {
        let first = rows.first().map(|it| self.ui.store.row(&it.at)).and_then(Value::as_object);
        let written: Vec<_> = n.kids.iter().filter(|k| k.kind == "column").collect();
        let figures = |read: &Expr| {
            let mut all = some(rows).map(|it| self.ui.store.eval(read, &it.at)).filter(|v| !blank(v)).peekable();
            all.peek().is_some() && all.all(|v| v.is_number())
        };
        if written.is_empty() {
            let plain = first.is_some_and(|o| o.len() == 2 && o.contains_key("value") && o.contains_key("index"));
            return first
                .into_iter()
                .flatten()
                .filter(|(k, v)| *k != "id" && !(plain && *k == "index") && !v.is_array() && !v.is_object())
                .map(|(k, _)| {
                    let read = Expr::Field(k.clone());
                    let figures = figures(&read);
                    Column { node: None, label: titled(k), read: Some(read), by: Some(k.clone()), template: vec![], figures, side: if figures { Justify::End } else { Justify::Start } }
                })
                .collect();
        }
        let column = |(k, c): (usize, &Rc<Node>)| {
            let label = self.label(c, i);
            let template: Vec<_> = c.kids.iter().filter(|k| self.drawn(k)).cloned().collect();
            let read = c.value.as_ref().or(c.sub()).cloned().or_else(|| {
                // A name alone reads the field it's the name of.
                let name = label.to_lowercase();
                let squeezed = name.split_whitespace().collect::<String>();
                (template.is_empty() && !name.is_empty()).then(|| Expr::Field(first.and_then(|o| o.keys().find(|k| k.to_lowercase() == squeezed)).cloned().unwrap_or(name)))
            });
            let sorts = !matches!(c.prop("sort"), Some(Expr::Lit(Value::Bool(false))));
            let by = read.as_ref().filter(|_| sorts).map(|e| if let Expr::Field(f) = e { f.clone() } else { format!("col{}", k + 1) });
            let figures = template.is_empty() && read.as_ref().is_some_and(figures);
            let side = match self.tokens(c, i).said("align").as_str() {
                "end" | "right" => Justify::End,
                "center" => Justify::Center,
                "" if figures => Justify::End,
                _ => Justify::Start,
            };
            Column { node: Some(c.clone()), label, read, by, template, figures, side }
        };
        written.into_iter().filter(|c| self.there(c, i)).enumerate().map(column).collect()
    }

    /// The rows it shows: those its filter finds, in the order of its sorted column, up to its limit.
    fn table_order(&self, n: &Node, i: &In, columns: &[Column], all: &[Item]) -> Vec<Item> {
        let mut rows = if self.said(n, "filter", i).trim().is_empty() { all.to_vec() } else { self.ui.store.items(&without(n, &["limit"]), &i.at).unwrap_or_default() };
        let (by, down) = sort_of(self.ui, n, &i.at);
        if !by.is_empty() {
            let field = Expr::Field(by.clone());
            let read = columns.iter().find(|c| c.by.as_ref() == Some(&by)).and_then(|c| c.read.as_ref()).unwrap_or(&field);
            let mut keyed: Vec<(Rank, Item)> = rows.into_iter().map(|it| (Rank::of(&self.ui.store.eval(read, &it.at)), it)).collect();
            keyed.sort_by(|(a, _), (b, _)| match (a, b) {
                // What's missing is last either way.
                (Rank::Nothing, _) | (_, Rank::Nothing) => matches!(a, Rank::Nothing).cmp(&matches!(b, Rank::Nothing)),
                _ if down => b.against(a),
                _ => a.against(b),
            });
            rows = keyed.into_iter().map(|(_, it)| it).collect();
        }
        if let Some(most) = self.num(n, "limit", i).filter(|m| *m > 0.) {
            rows.truncate(most as usize);
        }
        rows
    }

    // ---------------------------------------------------------------- widths

    /// Gives each column its width; answers the whole's when it needs more than there is, and scrolls sideways.
    /// Figures and short words take what they need, long ones share what's left and are cut.
    fn table_widths(&self, t: &mut Shown, rows: &[Item], i: &In, room: Option<f32>) -> Option<f32> {
        let lead = self.table_lead(t);
        let left = room.map(|r| r - lead);
        let most = room.map_or(320., |r| (r * 0.6).clamp(160., 320.));
        let mut fixed = vec![];
        let own: Vec<(f32, f32)> = (0..t.columns.len())
            .map(|c| {
                let set = self.column_set(&t.columns[c], i, room);
                fixed.push(set.is_some());
                let own = set.unwrap_or_else(|| self.column_needs(&t.columns[c], rows, i, false) + t.beside(c));
                (own, if set.is_some() || t.columns[c].figures { own } else { own.min(104.) })
            })
            .collect();
        let grows = |c: usize| t.columns[c].node.as_ref().is_some_and(|n| self.tokens(n, i).has("grow"));
        let Some(now) = level(&own, left.unwrap_or(f32::MAX)) else {
            t.widths = own.iter().zip(&fixed).map(|((own, _), fixed)| Width { w: if *fixed { *own } else { own.min(most) }, least: None }).collect();
            return Some(lead + t.widths.iter().map(|w| w.w).sum::<f32>());
        };
        let mut takes: Vec<bool> = (0..own.len()).map(|c| now[c] < own[c].0 - 0.5 || grows(c)).collect();
        if !takes.contains(&true) {
            // Room to spare goes to the longest words, or to every column when all are figures.
            let words = |c: &usize| !fixed[*c] && !t.columns[*c].figures;
            match (0..own.len()).filter(words).max_by(|a, b| own[*a].0.total_cmp(&own[*b].0)) {
                Some(c) => takes[c] = true,
                None => takes = fixed.iter().map(|f| !f).collect(),
            }
        }
        t.widths = (0..own.len()).map(|c| Width { w: now[c], least: takes[c].then_some(own[c].1) }).collect();
        None
    }

    /// Gives a phone's columns their widths. They always fit: a sideways scroll there reads as words cut off. Each gives
    /// up what it has over its longest word, the one holding the least first and those whose width is said last; what's to
    /// spare goes to the longest. When words can't be read even so, the columns are stacked.
    fn table_fitted(&self, t: &mut Shown, rows: &[Item], i: &In, room: Option<f32>) {
        let room = room.unwrap_or(320.) - self.table_lead(t);
        let all = 0..t.columns.len();
        let set: Vec<Option<f32>> = t.columns.iter().map(|c| self.column_set(c, i, Some(room))).collect();
        let holds: Vec<usize> = t.columns.iter().map(|c| some(rows).map(|it| self.column_says(c, &i.at(&it.at)).len()).sum()).collect();
        let own: Vec<f32> = all.clone().map(|c| self.column_needs(&t.columns[c], rows, i, false) + t.beside(c)).collect();
        let mut now: Vec<f32> = all.clone().map(|c| set[c].unwrap_or(own[c])).collect();
        let (mut order, mut said): (Vec<usize>, Vec<usize>) = all.clone().partition(|c| set[*c].is_none());
        order.sort_by_key(|c| holds[*c]);
        said.sort_by_key(|c| holds[*c]);
        for c in order.iter().chain(&said) {
            let over = now.iter().sum::<f32>() - room;
            if over > 0. {
                let least = self.column_needs(&t.columns[*c], rows, i, true) + t.beside(*c);
                now[*c] = (now[*c] - over).max(least.min(now[*c]));
            }
        }
        // What words take is about: a little over, they give a little more.
        let squeezed: Vec<_> = all.clone().map(|c| (now[c], if t.columns[c].figures { now[c] } else { now[c] * 0.9 })).collect();
        let Some(fits) = level(&squeezed, room) else {
            t.stacks = true;
            t.longest = all.max_by_key(|c| holds[*c]);
            t.widths = own.iter().map(|w| Width { w: w.min(room), least: None }).collect();
            return;
        };
        now = fits;
        t.longest = order.iter().copied().rfind(|c| !t.columns[*c].figures);
        let spare = (room - now.iter().sum::<f32>()).max(0.);
        match t.longest {
            Some(c) => now[c] += spare,
            None => order.iter().for_each(|c| now[*c] += spare / order.len() as f32),
        }
        t.wraps = all.clone().any(|c| !t.columns[c].figures && now[c] < own[c] - 0.5);
        t.widths = all.map(|c| Width { w: now[c], least: (t.longest == Some(c)).then_some(0.) }).collect();
    }

    /// How tall every stacked row is when only some are drawn: its first words, and the lines the rest take at the most.
    fn stacked_tall(&self, t: &Shown, room: Option<f32>) -> f32 {
        let (s, first) = (self.sizes(), t.first());
        let room = room.unwrap_or(320.) - self.table_lead(t) - BETWEEN - t.edge;
        let tall = |c: usize, line: f32| t.columns[c].template.iter().map(|k| self.cell_tall(k)).fold(line, f32::max);
        let (mut lines, mut x) = (vec![], f32::MAX);
        for c in (0..t.columns.len()).filter(|c| *c != first) {
            let takes = wide(&t.columns[c].label, s.small) + NAMED + t.widths[c].w - t.beside(c);
            if x + APART + takes > room {
                (x, _) = (takes, lines.push(0.));
            } else {
                x += APART + takes;
            }
            if let Some(line) = lines.last_mut() {
                *line = tall(c, s.small.line).max(*line);
            }
        }
        tall(first, s.body.line) + lines.iter().map(|l| l + UNDER).sum::<f32>() + 2. * ROUND
    }

    /// The width a column's line gives it.
    fn column_set(&self, c: &Column, i: &In, room: Option<f32>) -> Option<f32> {
        match self.tokens(c.node.as_ref()?, i).len("w")? {
            Len::Pt(w) => Some(w),
            Len::Of { of } => room.map(|r| r * of),
        }
    }

    /// All the words in a column's cell.
    fn column_says(&self, c: &Column, i: &In) -> String {
        if c.template.is_empty() { self.cell_words(c, i) } else { c.template.iter().map(|k| self.cell_spoken(k, i)).collect::<Vec<_>>().join(" ") }
    }

    /// The column of boxes' width.
    fn table_lead(&self, t: &Shown) -> f32 {
        if t.chooses { t.edge + if self.phone() { 22. } else { 14. } + BETWEEN } else { 0. }
    }

    /// What a column's words and what its cells hold take, about; or the `least` they do, their words wrapped.
    fn column_needs(&self, c: &Column, rows: &[Item], i: &In, least: bool) -> f32 {
        let label = if least { word(&c.label, self.sizes().small) } else { wide(&c.label, self.sizes().small) };
        let head = label + if c.by.is_some() { ARROWED } else { 0. };
        if !c.template.is_empty() {
            return some(rows).map(|it| self.cell_takes(&c.template, &i.at(&it.at), true, least)).fold(head, f32::max);
        }
        // Those it doesn't look at may hold longer words than those it does.
        let longest = c.read.as_ref().and_then(|e| rows.iter().max_by_key(|it| text(&self.ui.store.eval(e, &it.at)).len()));
        let takes = |i: In| {
            let (words, kind) = (self.cell_words(c, &i), c.node.as_ref().map_or(self.sizes().body, |n| self.cell_type(n, &i)));
            // A date or a code stays whole.
            if least && !c.figures && words.chars().count() > 12 { word(&words, kind) } else { wide(&words, kind) }
        };
        some(rows).chain(longest).map(|it| takes(i.at(&it.at))).fold(head, f32::max)
    }

    /// The type an element's words are in.
    fn cell_type(&self, n: &Node, i: &In) -> Type {
        let (s, t) = (self.sizes(), self.tokens(n, i));
        let base = t.size(s).unwrap_or(s.body);
        base.weight(t.weight().unwrap_or(base.weight))
    }

    /// The room elements take, side by side or one under another.
    fn cell_takes(&self, kids: &[Rc<Node>], i: &In, across: bool, least: bool) -> f32 {
        let all = kids.iter().filter(|k| self.there(k, i)).map(|k| self.cell_take(k, i, least));
        if across { all.reduce(|a, b| a + self.sizes().gap + b).unwrap_or(0.) } else { all.fold(0., f32::max) }
    }

    fn cell_take(&self, n: &Rc<Node>, i: &In, least: bool) -> f32 {
        if let Some(w) = self.tokens(n, i).len("w").and_then(points) {
            return w;
        }
        let s = self.sizes();
        let words = || wide(&if matches!(n.kind.as_str(), "checkbox" | "switch" | "button" | "toggle") { self.label(n, i) } else { self.cell_spoken(n, i) }, self.cell_type(n, i));
        let glyph = if n.prop("icon").is_some() { s.glyph + 4. } else { 0. };
        match n.kind.as_str() {
            "row" | "wrap" => self.cell_takes(&n.kids, i, true, least),
            "col" | "card" | "stack" => self.cell_takes(&n.kids, i, false, least),
            "text" | "title" | "heading" | "caption" | "link" if least => word(&self.cell_spoken(n, i), self.cell_type(n, i)),
            "text" | "title" | "heading" | "caption" | "code" | "link" | "timer" | "status" => words(),
            // Narrow capitals.
            "badge" | "kbd" => words() + glyph + 14.,
            "button" | "toggle" => words() + glyph + 18.,
            "checkbox" => words() + 24.,
            "switch" => words() + 40.,
            "icon" | "swatch" | "mark" => s.glyph,
            "avatar" => s.row.max(24.),
            "image" => 64.,
            "rating" => 5. * (s.glyph + 8.),
            _ => 120.,
        }
    }

    /// How tall an element in a cell is, about.
    fn cell_tall(&self, n: &Node) -> f32 {
        let s = self.sizes();
        match n.kind.as_str() {
            "col" | "card" => n.kids.iter().map(|k| self.cell_tall(k)).sum(),
            "row" | "wrap" | "stack" => n.kids.iter().map(|k| self.cell_tall(k)).fold(0., f32::max),
            "input" | "select" | "segmented" | "slider" | "number" | "password" | "textarea" | "date" | "time" | "dateinput" | "combobox" => s.field,
            "button" | "toggle" | "toggles" => s.key,
            "avatar" => if self.phone() { 32. } else { 24. },
            "image" => if self.phone() { 64. } else { 48. },
            _ => s.body.line,
        }
    }

    // ---------------------------------------------------------------- lines

    /// The columns' names: pressed, one sorts by it, and the other way when it does already. Stacked rows say their
    /// columns' names themselves, so only those that sort are over them.
    fn table_head(&mut self, t: &Rc<Shown>, i: &In) -> View {
        let (s, l) = (self.sizes(), self.look());
        let (by, down) = sort_of(self.ui, &t.n, &t.at);
        let mut cells = vec![];
        if t.chooses {
            let chosen: HashSet<String> = t.chosen(self.ui).into_iter().collect();
            let count = t.rows.iter().filter(|it| chosen.contains(&it.key)).count();
            let every = count > 0 && count == t.rows.len();
            cells.push(self.table_box(t, &format!("{}.head.all", t.id), &format!("{}.all", t.id), (every, count > 0 && !every), "Select all rows".into(), Role::ColumnHeader, |t, ui, _| t.choose_all(ui)));
        }
        let part = |cx: &Self| if t.n.part("header").is_some() { cx.part(&t.n, "header", i, &[]) } else { Tokens::default() };
        let stop = t.columns.iter().position(|c| c.by.as_ref() == Some(&by)).or_else(|| t.columns.iter().position(|c| c.by.is_some()));
        for (k, c) in t.columns.iter().enumerate().filter(|(_, c)| t.heads(c)) {
            let id = t.head(k);
            let sorted = c.by.as_ref() == Some(&by);
            let mut words = self.lettered(format!("{id}.t"), vec![Run { t: c.label.clone(), ..Run::default() }], &part(self), s.small, Some(if sorted { &l.ink } else { &l.ink2 }.clone()));
            if self.phone() {
                sided(&mut words, c.side);
            } else {
                at_most(&mut words, 1);
            }
            let mut kids = vec![words];
            if sorted {
                // Before figures' name, so the name stays over them.
                let arrow = self.glyph_at(format!("{id}.i"), if down { "chevron" } else { "chevron-up" }, ARROW, Some(&l.ink));
                kids.insert(usize::from(c.side != Justify::End), arrow);
            }
            let mut v = t.cell(k, id.clone(), ARROWED - ARROW, kids).said(|s| {
                (s.role, s.label) = (Some(Role::ColumnHeader), c.label.clone());
                s.rising = sorted.then_some(!down);
            });
            if self.phone() {
                (v.style.pad[0], v.style.pad[2]) = (4., 4.);
            }
            if c.by.is_some() && !t.off {
                v.on.press = true;
                if !self.phone() {
                    v.on.focus = Some(if stop == Some(k) { Focus::Tab } else { Focus::Quiet });
                    if self.ui.held(&id).open {
                        v.on.keys = ["ArrowLeft", "ArrowRight", "ArrowDown"].map(str::to_string).into();
                    }
                }
                let t = t.clone();
                self.hand(&id, move |ui, e| t.on_head(ui, k, e));
            }
            cells.push(v);
        }
        if t.stacks {
            let names = cells.split_off(usize::from(t.chooses));
            cells.push(t.beside_box(0., wrapping(format!("{}.head.names", t.id), names)));
        }
        let mut v = t.line(format!("{}.head", t.id), cells).style(|st| st.min_h = Some(Len::Pt(s.row))).edge(2, Weight::Hair);
        part(self).frame(&mut v.style, &l);
        v
    }

    /// Its rows, or in a long table those near what's in sight with room for the rest; and what went wrong with one.
    fn table_rows(&mut self, t: &Rc<Shown>, i: &In, foot: bool) -> (Vec<View>, Option<View>) {
        let chosen: HashSet<String> = if t.chooses { t.chosen(self.ui).into_iter().collect() } else { HashSet::new() };
        let active = self.ui.held(&t.id).at.as_ref().and_then(|k| t.place(k));
        let near = self.table_near(t, active);
        let (mut out, mut wrong, mut next) = (vec![], None, 0);
        let gap = |from: usize, to: usize| View::down(format!("{}.gap.{}", t.id, if from == 0 { "above".into() } else { t.rows[from - 1].key.clone() }), 0., vec![]).style(|s| (s.h, s.keep) = (Some(Len::Pt((to - from) as f32 * t.tall.unwrap_or_default())), true));
        for k in near {
            if k > next {
                out.push(gap(next, k));
            }
            next = k + 1;
            let it = &t.rows[k];
            let inner = In { picked: chosen.contains(&it.key), ..i.line().at(&it.at) };
            let mut v = self.table_row(t, k, &inner, active.unwrap_or(0) == k);
            if foot || next < t.rows.len() {
                v = v.edge(2, Weight::Hair);
            }
            let failed = self.ui.error(&v.id);
            if wrong.is_none() && !failed.is_empty() {
                wrong = Some(self.wrong(&v.id, failed, i));
            }
            out.push(v);
        }
        if next < t.rows.len() {
            out.push(gap(next, t.rows.len()));
        }
        (out, wrong)
    }

    /// The rows drawn, by their places.
    fn table_near(&self, t: &Shown, active: Option<usize>) -> Vec<usize> {
        let count = t.rows.len();
        let Some(tall) = t.tall else { return (0..count).collect() };
        let held = self.ui.held(&t.scroll());
        let sight = held.size.map_or(2. * TALL, |b| b[3]).max(tall);
        let sight = (sight / tall).ceil() as usize;
        let top = (held.n as usize).min(count.saturating_sub(sight));
        let mut near: Vec<usize> = (top.saturating_sub(SPARE)..(top + sight + STEP + SPARE).min(count)).collect();
        // The one the keyboard's on stays, wherever it is.
        if let Some(k) = active.filter(|k| !near.contains(k)) {
            near.push(k);
            near.sort_unstable();
        }
        near
    }

    /// A row. Pressed, it's chosen, or does what the table's line says; its box chooses it either way.
    fn table_row(&mut self, t: &Rc<Shown>, k: usize, i: &In, stop: bool) -> View {
        let (l, desk) = (self.look(), !self.phone());
        let it = &t.rows[k];
        let id = t.row(it);
        let lines = self.table_lines(t, i);
        let mut cells = vec![];
        if t.chooses {
            let name = t.columns.iter().find(|c| self.cell_value(c, i).is_string()).or(t.columns.first()).map(|c| self.cell_words(c, i)).filter(|w| !w.is_empty()).unwrap_or_else(|| format!("row {}", k + 1));
            let key = it.key.clone();
            cells.push(self.table_box(t, &format!("{id}.pick"), &format!("{id}.box"), (i.picked, false), format!("Select {name}"), Role::Cell, move |t, ui, mods| {
                t.choose(ui, &key, mods);
                if desk {
                    ui.effect(Effect::Focus { view: t.row(&t.rows[k]) });
                }
            }));
            if lines > 1 || t.stacks {
                topped(&mut cells[0], ROUND);
            }
        }
        let mut cut = vec![];
        for c in 0..t.columns.len() {
            cells.push(self.table_cell(t, c, &format!("{id}.{c}"), i, lines, &mut cut));
        }
        if t.stacks {
            let of = cells.split_off(usize::from(t.chooses));
            cells.push(self.table_stacked(t, &id, of, i));
        }
        let mut v = t.line(id.clone(), cells).said(|s| (s.role, s.busy) = (Some(Role::Row), self.ui.pending(&id)));
        match t.tall {
            Some(tall) => (v.style.h, v.style.keep, v.style.clip) = (Some(Len::Pt(tall)), true, true),
            None => v.style.min_h = Some(Len::Pt(self.sizes().row)),
        }
        if t.chooses {
            v.said.picked = Some(i.picked);
        }
        if i.picked {
            v.style.paint.bg = Some(l.hover.clone());
        }
        for (name, on) in [("row", true), ("selected", i.picked)] {
            if on && t.n.part(name).is_some() {
                self.part(&t.n, name, i, &[]).frame(&mut v.style, &l);
            }
        }
        // A finger rests on the line, not on the words in it.
        if !desk && !cut.is_empty() {
            v.tip = Some(cut.join("\n"));
        }
        v.on.press = !t.off && (t.chooses || t.acts());
        if desk {
            v.on.focus = Some(if stop { Focus::Tab } else { Focus::Quiet });
            // Only while it's the row that's focused: what's typed in a field in it is the field's.
            let held = self.ui.held(&t.id);
            if held.open && held.at.as_ref() == Some(&it.key) {
                v.on.keys = t.keys();
            }
        }
        let t = t.clone();
        self.hand(&id, move |ui, e| t.on_row(ui, k, e));
        v
    }

    /// What a stacked row holds: its first words, and under them the rest, each after its column's name. One with nothing
    /// in it is left out.
    fn table_stacked(&self, t: &Shown, id: &str, mut cells: Vec<View>, i: &In) -> View {
        let first = t.first();
        let mut kids = vec![cells.remove(first)];
        let rest = (0..t.columns.len()).filter(|c| *c != first).zip(cells);
        let rest: Vec<_> = rest
            .filter(|(c, _)| !t.columns[*c].template.is_empty() || !self.cell_words(&t.columns[*c], i).is_empty())
            .map(|(c, cell)| {
                let name = self.words(format!("{id}.{c}.name"), t.columns[c].label.clone(), self.sizes().small, Some(&self.look.ink3)).style(|s| s.keep = true);
                if t.columns[c].label.is_empty() { cell } else { View::across(format!("{id}.{c}.named"), NAMED, vec![name, cell]) }
            })
            .collect();
        if !rest.is_empty() {
            kids.push(wrapping(format!("{id}.rest"), rest));
        }
        t.beside_box(ROUND, View::down(format!("{id}.in"), UNDER, kids))
    }

    /// How many lines of words a row has: one on a desk, on a phone as many as its cells wrap to, the longest column's
    /// cut to the others' or to two.
    fn table_lines(&self, t: &Shown, i: &In) -> u16 {
        if !self.phone() || !t.wraps {
            return 1;
        }
        if t.tall.is_some() {
            return 2;
        }
        let of = |c: usize| if t.columns[c].figures { 1 } else { self.cell_lines(t, c, i) };
        let others = (0..t.columns.len()).filter(|c| t.longest != Some(*c)).map(of).max().unwrap_or(1);
        others.max(t.longest.map_or(1, |c| of(c).min(2)))
    }

    /// The lines a cell's words take at its column's width, about.
    fn cell_lines(&self, t: &Shown, c: usize, i: &In) -> u16 {
        let col = &t.columns[c];
        let kind = col.node.as_ref().map_or(self.sizes().body, |n| self.cell_type(n, i));
        wrapped(&self.column_says(col, i), kind, t.widths[c].w - t.beside(c))
    }

    /// One cell, in a row of so many `lines`. Words it cuts are said in full while the pointer rests on it.
    fn table_cell(&mut self, t: &Shown, c: usize, id: &str, i: &In, lines: u16, cut: &mut Vec<String>) -> View {
        let (s, phone) = (self.sizes(), self.phone());
        let col = &t.columns[c];
        // None: as many lines as they take.
        let most = match () {
            _ if !phone || col.figures => Some(1),
            _ if t.tall.is_some() => Some(lines),
            _ => (t.longest == Some(c)).then_some(lines.max(2)),
        };
        let mut tip = None;
        let mut room = 0.;
        let kids = if col.template.is_empty() {
            let words = self.cell_words(col, i);
            let (style, kind) = col.node.as_ref().map_or((Tokens::default(), s.body), |n| (self.tokens(n, i), self.cell_type(n, i)));
            let over = match most {
                Some(1) => wide(&words, kind) + t.beside(c) > t.widths[c].w + 0.5,
                most => most.is_some_and(|m| self.cell_lines(t, c, i) > m),
            };
            if over {
                cut.push(words.clone());
                tip = (!phone).then(|| words.clone());
            }
            let mut v = self.lettered(format!("{id}.t"), vec![Run { t: words, ..Run::default() }], &style, if t.stacks && t.first() != c { s.small } else { s.body }, None);
            if !t.stacks {
                sided(&mut v, col.side);
            }
            if let Some(most) = most {
                at_most(&mut v, most);
            }
            vec![v]
        } else {
            let tall = col.template.iter().map(|k| self.cell_tall(k)).fold(0., f32::max);
            room = if tall < s.row { self.room(tall).min(4.) } else { 4. };
            let mut kids = self.each(&col.template, i);
            for v in &mut kids {
                if matches!(v.part, Part::Check { .. } | Part::Switch { .. }) && v.said.label.is_empty() {
                    v.said.label = col.label.clone();
                }
                if let Some(most) = most.filter(|_| phone || t.tall.is_some()) {
                    at_most(v, most);
                }
            }
            kids
        };
        let mut v = t.cell(c, id.into(), if col.template.len() > 1 { s.gap } else { 0. }, kids).said(|s| s.role = Some(Role::Cell));
        if t.tall.is_none() && !t.stacks {
            (v.style.pad[0], v.style.pad[2]) = (room, room);
        }
        if lines > 1 {
            // What stands taller than a line starts higher, so its middle is on the first line of words.
            let tall = col.template.iter().map(|k| self.cell_tall(k)).fold(s.body.line, f32::max);
            topped(&mut v, (ROUND - (tall - s.body.line) / 2.).max(4.));
        }
        if t.n.part("cell").is_some() {
            self.part(&t.n, "cell", i, &[]).frame(&mut v.style, &self.look);
        }
        v.tip = tip;
        v
    }

    /// A cell with a box to tick, the whole of it pressed: `on` and whether it's on for some.
    #[allow(clippy::too_many_arguments)]
    fn table_box(&mut self, t: &Rc<Shown>, id: &str, own: &str, (on, mixed): (bool, bool), name: String, role: Role, done: impl Fn(&Rc<Shown>, &mut Ui, &[String]) + 'static) -> View {
        // The row is the keyboard's stop: Space chooses it.
        let focus = (!self.phone()).then_some(Focus::Quiet);
        let box_ = View::new(own, Part::Check { value: on, mixed, round: false }).style(|s| s.keep = true).on(|o| o.focus = focus).said(|s| (s.label, s.off) = (name, t.off));
        let mut v = View::across(id, 0., vec![box_]).said(|s| s.role = Some(role)).style(|s| {
            (s.w, s.keep) = (Some(Len::Pt(self.table_lead(t))), true);
            s.pad = [0., BETWEEN, 0., t.edge];
        });
        if !t.off {
            (v.on.press, v.on.quiet, v.on.focus) = (true, true, focus);
            let done = Rc::new(done);
            for view in [id, own] {
                let (t, done) = (t.clone(), done.clone());
                self.hand(view, move |ui, e| match e {
                    Event::Press { mods } => done(&t, ui, mods),
                    Event::Change { .. } => done(&t, ui, &[]),
                    _ => {}
                });
            }
        }
        v
    }

    // ---------------------------------------------------------------- round them

    /// The lines as they are, or scrolled when the table has a height.
    fn table_body(&mut self, t: &Rc<Shown>, lines: Vec<View>, k: &Tokens, foot: bool) -> View {
        let id = t.scroll();
        let least = k.len("maxh").and_then(points);
        if t.tall.is_none() && !k.has("h") && least.is_none() {
            return View::down(id, 0., lines);
        }
        let s = self.sizes();
        let mut v = self.scrolled(&id, View::down(format!("{id}.in"), 0., lines), Axis::Down, false);
        match least.filter(|_| !k.has("h")) {
            Some(most) => v.style.max_h = Some(Len::Pt((most - s.row - if foot { s.row } else { 0. }).max(s.row))),
            None => v.style.grow = 1.,
        }
        if let Some(tall) = t.tall {
            v.on.scroll = true;
            self.hand(&id.clone(), move |ui, e| {
                let Event::Scroll { x, y, w, h, .. } = e else { return };
                let top = ((y / tall).max(0.) as usize / STEP * STEP) as f64;
                let held = ui.held(&id);
                if held.n != top || held.size.is_none_or(|b| (b[3] - h).abs() > 0.5) {
                    let held = ui.hold(&id);
                    (held.n, held.size) = (top, Some([*x, *y, *w, *h]));
                }
            });
        }
        v
    }

    /// How many rows there are, when that isn't plain to see, and how many are chosen.
    fn table_foot(&self, t: &Shown, i: &In, all: usize) -> Option<View> {
        let figure = |n: usize| grouped(n as f64, 0, 0);
        let count = t.rows.len();
        let mut said = vec![];
        if !self.said(&t.n, "filter", i).trim().is_empty() && count != all {
            said.push(format!("{} of {} rows", figure(count), figure(all)));
        } else if t.tall.is_some() || t.chooses {
            said.push(format!("{} row{}", figure(count), if count == 1 { "" } else { "s" }));
        }
        let chosen = if t.chooses { t.chosen(self.ui).len() } else { 0 };
        if chosen > 0 {
            said.push(format!("{} selected", figure(chosen)));
        }
        if said.is_empty() || count == 0 {
            return None;
        }
        let s = self.sizes();
        let y = ((s.row - s.small.line) / 2.).min(8.);
        Some(self.words(format!("{}.foot", t.id), said.join(" · "), s.small, Some(&self.look.ink3)).style(|st| (st.pad, st.keep) = ([y, t.edge, y, t.edge], true)).said(|s| (s.role, s.live) = (Some(Role::Status), Some(false))))
    }

    /// What it says with no rows.
    fn table_none(&self, t: &Shown, i: &In, all: usize) -> View {
        let s = self.sizes();
        let find = self.said(&t.n, "filter", i);
        let words = if all > 0 && !find.trim().is_empty() { format!("No rows match “{}”", find.trim()) } else { "No rows yet".into() };
        let y = self.room(s.body.line);
        self.words(format!("{}.none", t.id), words, s.body, Some(&self.look.ink3)).style(|st| st.pad = [y, t.edge, y, t.edge]).said(|s| s.role = Some(Role::Status))
    }

    fn cell_value(&self, c: &Column, i: &In) -> Value {
        c.read.as_ref().map(|e| self.ui.store.eval(e, &i.at).into_owned()).unwrap_or_default()
    }

    /// A cell's words: its value as its column's line shows it, a flag as yes or no.
    fn cell_words(&self, c: &Column, i: &In) -> String {
        let v = self.cell_value(c, i);
        match (&v, &c.node) {
            (Value::Bool(b), n) if n.as_ref().is_none_or(|n| n.prop("fmt").is_none()) => yes(*b),
            (v, Some(n)) => c.read.as_ref().map_or_else(|| self.figured(n, v, i), |e| self.figure_of(n, e, i)),
            (v, None) if blank(v) => String::new(),
            (v, None) => self.ui.store.shown(v, ""),
        }
    }

    /// Every word an element says, and those in it.
    fn cell_spoken(&self, n: &Node, i: &In) -> String {
        let own = match (&n.text, &n.value) {
            (None, None) => String::new(),
            (None, Some(e)) if self.ui.store.eval(e, &i.at).is_boolean() => yes(truthy(&self.ui.store.eval(e, &i.at))),
            _ => self.runs(n, i, false).1.iter().map(|r| r.t.as_str()).collect(),
        };
        std::iter::once(own).chain(n.kids.iter().map(|k| self.cell_spoken(k, i))).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ")
    }

    /// Rows as tab separated text, figures as they are, so a spreadsheet reads them back.
    fn table_copied(&self, t: &Shown, rows: &[&Item]) -> String {
        let cell = |c: &Column, it: &Item| {
            let i = In::default().at(&it.at);
            let words = match self.cell_value(c, &i) {
                v @ Value::Number(_) => text(&v).into_owned(),
                _ if c.read.is_none() => c.template.iter().map(|k| self.cell_spoken(k, &i)).collect::<Vec<_>>().join(" "),
                _ => self.cell_words(c, &i),
            };
            if words.contains(['\t', '\n', '\r', '"']) { format!("\"{}\"", words.replace('"', "\"\"")) } else { words }
        };
        rows.iter().map(|it| t.columns.iter().map(|c| cell(c, it)).collect::<Vec<_>>().join("\t")).collect::<Vec<_>>().join("\n")
    }
}

// ---------------------------------------------------------------- what's done to it

impl Shown {
    fn row(&self, it: &Item) -> String {
        it.at.name(&self.n.key)
    }

    fn head(&self, c: usize) -> String {
        format!("{}.head.{c}", self.id)
    }

    fn scroll(&self) -> String {
        format!("{}.rows", self.id)
    }

    fn place(&self, key: &str) -> Option<usize> {
        self.rows.iter().position(|it| it.key == key)
    }

    /// Room round a cell's words: the line's own at its ends.
    fn pads(&self, c: usize) -> [f32; 4] {
        let left = if c == 0 && !self.chooses { self.edge } else { BETWEEN };
        [0., if c + 1 == self.columns.len() { self.edge } else { BETWEEN }, 0., left]
    }

    fn beside(&self, c: usize) -> f32 {
        let [_, right, _, left] = self.pads(c);
        left + right
    }

    fn line(&self, id: String, cells: Vec<View>) -> View {
        let mut v = View::across(id, 0., cells).said(|s| s.role = Some(Role::Row));
        if let Part::Flow { align, .. } = &mut v.part {
            *align = Align::Stretch;
        }
        v
    }

    /// The column a stacked row starts with: the first that says something.
    fn first(&self) -> usize {
        fn says(n: &Node) -> bool {
            matches!(n.kind.as_str(), "text" | "title" | "heading" | "link" | "status") || n.kids.iter().any(|k| says(k))
        }
        self.columns.iter().position(|c| !c.figures && (c.template.is_empty() || c.template.iter().any(|k| says(k)))).unwrap_or(0)
    }

    /// All a stacked line holds but its box, `y` from its top and bottom.
    /// Whether a column's name is over the rows.
    fn heads(&self, c: &Column) -> bool {
        !self.stacks || c.by.is_some() && !self.off
    }

    fn beside_box(&self, y: f32, v: View) -> View {
        v.style(|s| {
            (s.grow, s.min_w) = (1., Some(Len::Pt(0.)));
            s.pad = [y, self.edge, y, if self.chooses { BETWEEN } else { self.edge }];
        })
    }

    fn cell(&self, c: usize, id: String, gap: f32, kids: Vec<View>) -> View {
        let w = self.widths[c];
        if self.stacks {
            return View::across(id, gap, kids);
        }
        let mut v = View::across(id, gap, kids).style(|s| {
            s.pad = self.pads(c);
            match w.least {
                Some(least) => (s.grow, s.min_w) = (1., Some(Len::Pt(least))),
                None => (s.w, s.keep) = (Some(Len::Pt(w.w)), true),
            }
        });
        if let Part::Flow { justify, .. } = &mut v.part {
            *justify = self.columns[c].side;
        }
        v
    }

    /// Its element as only one of its actions, with what its calls carry.
    fn only(&self, action: &str) -> Rc<Node> {
        let events = self.n.events.iter().filter(|e| e.name == action).cloned().collect();
        let props = self.n.props.iter().filter(|(k, _)| *k == "args").map(|(k, e)| (k.clone(), e.clone())).collect();
        Rc::new(Node { events, props, kids: vec![], ..Node::clone(&self.n) })
    }

    /// Whether a press of a row does more than choose it.
    fn acts(&self) -> bool {
        self.opens.is_some() || self.n.events.iter().any(|e| e.name == "activate")
    }

    /// Changes what it holds and tells the action of that name; one that asks first, only once it's let.
    fn change(self: &Rc<Self>, ui: &mut Ui, action: &str, value: Value, keep: fn(&Shown, &mut Ui, Value)) {
        let n = self.only(action);
        if n.before() {
            let (t, v) = (self.clone(), value.clone());
            let then = when_done(move |ui, _| keep(&t, ui, v.clone()));
            return ui.fire(&n, &self.at, Press { value, then: Some(then), ..Press::default() });
        }
        keep(self, ui, value.clone());
        ui.fire(&n, &self.at, Press { value, ..Press::default() });
    }

    // ---------------------------------------------------------------- sorting

    fn on_head(self: &Rc<Self>, ui: &mut Ui, c: usize, e: &Event) {
        let to = match e {
            Event::Focus { on } => {
                ui.hold(&self.head(c)).open = *on;
                return;
            }
            Event::Press { .. } => return self.sort(ui, c),
            Event::Key { key } => match key.as_str() {
                "ArrowLeft" => (0..c).rev().find(|k| self.columns[*k].by.is_some()),
                "ArrowRight" => (c + 1..self.columns.len()).find(|k| self.columns[*k].by.is_some()),
                "ArrowDown" => return self.go(ui, 0),
                _ => None,
            },
            _ => None,
        };
        if let Some(k) = to {
            ui.effect(Effect::Focus { view: self.head(k) });
        }
    }

    fn sort(self: &Rc<Self>, ui: &mut Ui, c: usize) {
        let Some(by) = self.columns[c].by.clone() else { return };
        let down = sort_of(ui, &self.n, &self.at) == (by.clone(), false);
        self.change(ui, "sort", Value::String(if down { format!("-{by}") } else { by }), |t, ui, v| match t.n.prop("sort").and_then(Expr::data) {
            Some(id) => ui.set(id, v),
            None => ui.hold(&t.id).words = text(&v).into_owned(),
        });
    }

    // ---------------------------------------------------------------- choosing

    /// The rows chosen, by their ids, in the order they were.
    fn chosen(&self, ui: &Ui) -> Vec<String> {
        match self.n.id.as_ref().map_or(&ui.held(&self.id).value, |id| ui.store.get(id)) {
            Value::Array(a) => a.iter().map(|v| text(v).into_owned()).collect(),
            v if blank(v) => vec![],
            v => vec![text(v).into_owned()],
        }
    }

    fn keep(self: &Rc<Self>, ui: &mut Ui, keys: Vec<String>) {
        if keys == self.chosen(ui) {
            return;
        }
        let value = Value::Array(keys.into_iter().map(Value::String).collect());
        self.change(ui, "select", value, |t, ui, v| match &t.n.id {
            Some(id) => ui.set(id, v),
            None => ui.hold(&t.id).value = v,
        });
    }

    /// Chosen, or let go of; with Shift, all from the last one that was to this.
    fn choose(self: &Rc<Self>, ui: &mut Ui, key: &str, mods: &[String]) {
        if mods.iter().any(|m| m == "shift") {
            return self.extend(ui, key, key);
        }
        let mut now = self.chosen(ui);
        match now.iter().position(|k| k == key) {
            Some(k) => {
                now.remove(k);
            }
            None => now.push(key.into()),
        }
        self.start(ui, key, &now);
        self.keep(ui, now);
    }

    /// Where the next range starts, and what was chosen as it did.
    fn start(&self, ui: &mut Ui, key: &str, base: &[String]) {
        let list = |keys: &[String]| Value::Array(keys.iter().cloned().map(Value::String).collect());
        let from = ui.hold(&format!("{}.from", self.id));
        (from.at, from.value) = (Some(key.into()), list(base));
    }

    /// Every row from where the range started to this one, beside what was chosen before it. With no start, or one
    /// that's gone from the choice since, it starts at `from`.
    fn extend(self: &Rc<Self>, ui: &mut Ui, from: &str, to: &str) {
        let now = self.chosen(ui);
        let held = ui.held(&format!("{}.from", self.id));
        let base: Vec<String> = held.value.as_array().into_iter().flatten().map(|v| text(v).into_owned()).collect();
        let started = held.at.clone().filter(|k| base.iter().all(|b| now.contains(b)) && self.place(k).is_some());
        let (start, base) = started.map(|k| (k, base)).unwrap_or_else(|| {
            self.start(ui, from, &now);
            (from.into(), now)
        });
        let (Some(a), Some(b)) = (self.place(&start), self.place(to)) else { return };
        let mut next = base;
        for it in &self.rows[a.min(b)..=a.max(b)] {
            if !next.contains(&it.key) {
                next.push(it.key.clone());
            }
        }
        self.keep(ui, next);
    }

    /// Every row it shows; pressed again, none of them.
    fn choose_all(self: &Rc<Self>, ui: &mut Ui) {
        let now = self.chosen(ui);
        let has: HashSet<&String> = now.iter().collect();
        let shown: HashSet<&String> = self.rows.iter().map(|it| &it.key).collect();
        let next = if self.rows.iter().all(|it| has.contains(&it.key)) {
            now.iter().filter(|k| !shown.contains(k)).cloned().collect()
        } else {
            now.iter().cloned().chain(self.rows.iter().map(|it| it.key.clone()).filter(|k| !has.contains(k))).collect()
        };
        self.keep(ui, next);
    }

    // ---------------------------------------------------------------- a row

    fn on_row(self: &Rc<Self>, ui: &mut Ui, k: usize, e: &Event) {
        let it = &self.rows[k];
        match e {
            Event::Focus { on: true } => {
                let held = ui.hold(&self.id);
                (held.at, held.open) = (Some(it.key.clone()), true);
            }
            Event::Focus { .. } if ui.held(&self.id).at.as_ref() == Some(&it.key) => ui.hold(&self.id).open = false,
            _ if self.off => {}
            Event::Press { mods } if self.chooses && (!self.acts() || !mods.is_empty()) => self.choose(ui, &it.key, mods),
            Event::Press { .. } if self.acts() => {
                if let Some(n) = &self.opens {
                    press(ui, n, &it.at);
                }
                let value = clean(ui.store.row(&it.at));
                ui.fire(&self.only("activate"), &it.at, Press { value, ..Press::default() });
            }
            Event::Key { key } => self.key(ui, k, key),
            _ => {}
        }
    }

    /// The keys a row hears while it's focused. Enter is its press.
    fn keys(&self) -> Vec<String> {
        let mut keys = vec!["ArrowUp", "ArrowDown", "Home", "End", "mod+Home", "mod+End", "PageUp", "PageDown", "mod+c"];
        if self.chooses && !self.off {
            keys.extend([" ", "mod+a", "shift+ArrowUp", "shift+ArrowDown"]);
        }
        keys.into_iter().map(str::to_string).collect()
    }

    fn key(self: &Rc<Self>, ui: &mut Ui, k: usize, key: &str) {
        let last = self.rows.len() - 1;
        let page = self.tall.zip(ui.held(&self.scroll()).size).map_or(STEP, |(tall, b)| ((b[3] / tall) as usize).max(2) - 1);
        let to = match key {
            "ArrowDown" | "shift+ArrowDown" => (k + 1).min(last),
            "ArrowUp" if k == 0 => {
                if let Some(c) = self.columns.iter().position(|c| c.by.is_some()).filter(|_| !self.off) {
                    ui.effect(Effect::Focus { view: self.head(c) });
                }
                return;
            }
            "ArrowUp" | "shift+ArrowUp" => k.saturating_sub(1),
            "PageDown" => (k + page).min(last),
            "PageUp" => k.saturating_sub(page),
            "Home" | "mod+Home" => 0,
            "End" | "mod+End" => last,
            " " => return self.choose(ui, &self.rows[k].key, &[]),
            "mod+a" => return self.choose_all(ui),
            "mod+c" => return self.copy(ui, k),
            _ => return,
        };
        if key.starts_with("shift+") {
            self.extend(ui, &self.rows[k].key, &self.rows[to].key);
        }
        self.go(ui, to);
    }

    /// The keyboard goes to a row, and the row into sight.
    fn go(&self, ui: &mut Ui, k: usize) {
        let Some(it) = self.rows.get(k) else { return };
        ui.hold(&self.id).at = Some(it.key.clone());
        let view = self.row(it);
        ui.effect(Effect::Focus { view: view.clone() });
        ui.effect(Effect::Reveal { view });
    }

    /// Copies the chosen rows, or with none the one the keyboard's on.
    fn copy(&self, ui: &mut Ui, k: usize) {
        let chosen: HashSet<String> = if self.chooses { self.chosen(ui).into_iter().collect() } else { HashSet::new() };
        let mut rows: Vec<&Item> = self.rows.iter().filter(|it| chosen.contains(&it.key)).collect();
        if rows.is_empty() {
            rows.push(&self.rows[k]);
        }
        let words = Cx::new(ui).table_copied(self, &rows);
        ui.effect(Effect::Copy { text: words.clone() });
        ui.say(&if rows.len() == 1 { "Copied".into() } else { format!("Copied {} rows", rows.len()) }, false);
        ui.fire(&self.only("copy"), &self.at, Press { value: Value::String(words), ..Press::default() });
    }
}

// ---------------------------------------------------------------- words and widths

/// A node without some of its props.
fn without(n: &Node, props: &[&str]) -> Node {
    let mut n = n.clone();
    n.props.retain(|k, _| !props.contains(&k.as_str()));
    n
}

/// The column it's sorted by, and whether from its end: as a header pressed here left it, else as its line says.
fn sort_of(ui: &Ui, n: &Node, at: &At) -> (String, bool) {
    let here = &ui.held(&at.name(&n.key)).words;
    let by = if here.is_empty() { ui.store.said(n, "sort", at) } else { here.clone() };
    by.strip_prefix('-').map_or((by.clone(), false), |b| (b.into(), true))
}

/// Rows enough to know the rest by, from all through them.
fn some(rows: &[Item]) -> impl Iterator<Item = &Item> {
    rows.iter().step_by(rows.len().div_ceil(ENOUGH).max(1))
}

fn points(l: Len) -> Option<f32> {
    match l {
        Len::Pt(p) => Some(p),
        Len::Of { .. } => None,
    }
}

fn yes(b: bool) -> String {
    if b { "Yes" } else { "No" }.into()
}

/// A field's name as a header: "due_date" is "Due date".
fn titled(field: &str) -> String {
    let words = field.replace(['_', '-'], " ");
    let mut c = words.chars();
    c.next().map_or_else(String::new, |f| f.to_uppercase().chain(c).collect())
}

/// Its words on so many lines at most, cut where they don't fit.
fn at_most(v: &mut View, lines: u16) {
    if let Part::Text(t) = &mut v.part {
        t.lines = if t.lines == 0 { lines } else { t.lines.min(lines) };
    }
    v.kids.iter_mut().for_each(|k| at_most(k, lines));
}

/// A stacked line's parts, on as many lines as they take.
fn wrapping(id: String, kids: Vec<View>) -> View {
    View { kids, ..View::new(id, Part::Flow { dir: Dir::Across, gap: APART, line_gap: UNDER, align: Align::Center, justify: Justify::Start, wrap: true }) }
}

/// Words that wrap keep to their column's side.
fn sided(v: &mut View, side: Justify) {
    if let Part::Text(t) = &mut v.part {
        t.align = match side {
            Justify::End => TextAlign::End,
            Justify::Center => TextAlign::Center,
            _ => TextAlign::Start,
        };
    }
}

/// A cell in a row of more than one line: from the top, so first lines are level.
fn topped(v: &mut View, room: f32) {
    if let Part::Flow { align, .. } = &mut v.part {
        *align = Align::Start;
    }
    (v.style.pad[0], v.style.pad[2]) = (room, room);
}

/// The width of the longest word, about, as far as one is kept whole.
fn word(words: &str, t: Type) -> f32 {
    words.split_whitespace().map(|w| wide(w, t)).fold(0., f32::max).min(WORD)
}

/// How many lines words take in so much room, about.
fn wrapped(words: &str, t: Type, room: f32) -> u16 {
    let (room, space) = (room.max(t.size), wide(" ", t));
    let mut lines = 0;
    for line in words.lines() {
        lines += 1;
        let mut x = 0.;
        for w in line.split_whitespace().map(|w| wide(w, t)) {
            if x > 0. && x + space + w > room {
                (lines, x) = (lines + 1, 0.);
            }
            x += if x > 0. { space + w } else { w };
            // One longer than a line breaks.
            while x > room {
                (lines, x) = (lines + 1, x - room);
            }
        }
    }
    lines.max(1)
}

/// How wide words are, about: a share of their size for each letter, sooner over than under.
pub(super) fn wide(words: &str, t: Type) -> f32 {
    let of = |c: char| match c {
        ' ' | '.' | ',' | ':' | ';' | '\'' | '|' | '!' | 'i' | 'j' | 'l' | 'I' => 0.31,
        'f' | 'r' | 't' | '(' | ')' | '-' | '/' => 0.42,
        'm' | 'w' | 'M' | 'W' | '%' | '@' | '\u{2014}' | '…' => 0.95,
        'A'..='Z' => 0.71,
        // Ideographs and pictures are square.
        c if c >= '\u{1100}' && !('\u{2000}'..'\u{2190}').contains(&c) => 1.15,
        _ => 0.62,
    };
    (words.chars().map(of).sum::<f32>() * t.size * if t.weight >= 600 { 1.05 } else { 1. }).ceil()
}

/// Columns in the room there is, each as `(its own width, its least)`: as wide as they'd be, or the widest brought
/// down to one width until all fit. None when they can't.
fn level(own: &[(f32, f32)], room: f32) -> Option<Vec<f32>> {
    let at = |most: f32| own.iter().map(move |(w, least)| w.min(most).max(*least));
    if at(0.).sum::<f32>() > room {
        return None;
    }
    let (mut lo, mut hi) = (0., own.iter().map(|o| o.0).fold(0., f32::max));
    if at(hi).sum::<f32>() <= room {
        return Some(at(hi).collect());
    }
    for _ in 0..20 {
        let mid = (lo + hi) / 2.;
        if at(mid).sum::<f32>() <= room { lo = mid } else { hi = mid }
    }
    Some(at(lo).collect())
}

/// A value as a table sorts it.
enum Rank {
    Nothing,
    Flag(bool),
    Figure(f64),
    /// Without case.
    Words(Vec<char>),
}

impl Rank {
    fn of(v: &Value) -> Rank {
        match v {
            v if blank(v) => Rank::Nothing,
            Value::Bool(b) => Rank::Flag(*b),
            Value::Number(_) => Rank::Figure(number(v).unwrap_or_default()),
            v => Rank::Words(text(v).chars().flat_map(char::to_lowercase).collect()),
        }
    }

    /// Kinds that aren't alike keep apart, so a column that mixes them has one order.
    fn kind(&self) -> u8 {
        match self {
            Rank::Figure(_) => 0,
            Rank::Words(_) => 1,
            Rank::Flag(_) => 2,
            Rank::Nothing => 3,
        }
    }

    /// Figures by size, what's so before what isn't, words by their letters.
    fn against(&self, other: &Rank) -> Ordering {
        match (self, other) {
            (Rank::Figure(a), Rank::Figure(b)) => a.total_cmp(b),
            (Rank::Flag(a), Rank::Flag(b)) => b.cmp(a),
            (Rank::Words(a), Rank::Words(b)) => natural(a, b),
            _ => self.kind().cmp(&other.kind()),
        }
    }
}

/// Words in order, the figures in them by size: "room 9" before "room 10".
fn natural(a: &[char], b: &[char]) -> Ordering {
    let (mut i, mut j) = (0, 0);
    let digits = |s: &[char]| s.iter().take_while(|c| c.is_ascii_digit()).count();
    while i < a.len() && j < b.len() {
        let (m, n) = (digits(&a[i..]), digits(&b[j..]));
        let o = if m > 0 && n > 0 {
            let noughts = |s: &[char]| s.iter().take_while(|c| **c == '0').count();
            let (x, y) = (&a[i + noughts(&a[i..i + m])..i + m], &b[j + noughts(&b[j..j + n])..j + n]);
            (i, j) = (i + m, j + n);
            x.len().cmp(&y.len()).then_with(|| x.cmp(y))
        } else {
            (i, j) = (i + 1, j + 1);
            a[i - 1].cmp(&b[j - 1])
        };
        if o.is_ne() {
            return o;
        }
    }
    (a.len() - i).cmp(&(b.len() - j))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::env::{Env, Form};
    use crate::made::{Made, each, find, says};

    const TEAM: &str = "col\n  input #q\n  table @people #picked select sort:#by filter:#q !sort !select !copy\n    column \"Name\" ^name\n    column \"Status\" ^status w:[110px]\n      badge ^status tone:^tone\n    column \"Seats\" ^seats mono\n    column \"Spend\" ^spend fmt:usd\n    column \"Done\" align:center\n      checkbox ^done\n";

    fn people() -> Value {
        json!({ "people": [
            { "id": "a", "name": "Ana Ortiz", "status": "Active", "tone": "positive", "seats": 12, "spend": 4820.5, "done": true },
            { "id": "b", "name": "ben Okafor", "status": "Invited", "tone": "info", "seats": 4, "spend": 960, "done": false },
            { "id": "c", "name": "Chloe Martin", "status": "Active", "tone": "positive", "seats": 1200, "spend": null, "done": true },
        ] })
    }

    fn shown(v: &View) -> String {
        let mut out = vec![];
        each(v, &mut |v| out.push(says(v)));
        out.retain(|w| !w.is_empty());
        out.join(" ")
    }

    /// The first words of each row, down the table.
    fn first(m: &mut Made, table: &str) -> Vec<String> {
        let rows = m.at(&format!("{table}.rows"));
        let mut out = vec![];
        each(&rows, &mut |v| {
            if v.said.role == Some(Role::Row) {
                out.push(shown(v.kids.iter().find(|c| !c.id.ends_with(".pick")).unwrap()));
            }
        });
        out
    }

    fn focused(asked: &[Effect]) -> Option<&str> {
        asked.iter().rev().find_map(|e| match e { Effect::Focus { view } => Some(view.as_str()), _ => None })
    }

    fn acts(asked: &[Effect]) -> Vec<(String, Value)> {
        asked.iter().filter_map(|e| match e { Effect::Act { action, value, .. } => Some((action.clone(), value.clone())), _ => None }).collect()
    }

    #[test]
    fn columns_and_what_their_cells_say() {
        let mut m = Made::with(TEAM, people());
        let row = m.at("n3/a/n3");
        assert_eq!(row.kids.iter().map(shown).collect::<Vec<_>>(), ["", "Ana Ortiz", "ACTIVE", "12", "$4,820.50", ""]);
        assert_eq!(shown(&m.at("n3/c/n3.3")), "", "nothing said for nothing");
        assert_eq!((m.at("n3").said.role, row.said.role), (Some(Role::Table), Some(Role::Row)));
        assert!(row.kids.iter().all(|c| c.said.role == Some(Role::Cell)));
        assert!(m.at("n3.head").kids.iter().all(|c| c.said.role == Some(Role::ColumnHeader)));
        assert_eq!(m.at("n3").said.label, "people");
        let side = |v: View| match v.part { Part::Flow { justify, .. } => justify, p => panic!("{p:?}") };
        assert_eq!([0, 2, 3, 4].map(|c| side(m.at(&format!("n3/a/n3.{c}")))), [Justify::Start, Justify::End, Justify::End, Justify::Center], "figures are at their column's end");
        assert_eq!(side(m.at("n3.head.2")), Justify::End);
        let check = m.at("n3/a/n10");
        assert_eq!(check.said.label, "Done", "a box alone is named by its column");
        m.change("n3/b/n10", json!(true));
        assert_eq!(m.get("people")[1]["done"], json!(true), "a control in a cell writes to its row");
        assert!(m.at("n3.rows").kids[0].style.paint.lines[2].is_some(), "a hairline between rows");
    }

    #[test]
    fn with_no_columns_its_rows_fields_make_them() {
        let mut m = Made::with("table @files sort:-size\n", json!({ "files": [{ "id": "x", "file_name": "a.pdf", "size": 2.4, "tags": ["q"] }, { "id": "y", "file_name": "b.key", "size": 18.2, "tags": [] }] }));
        assert_eq!(shown(&m.at("n1.head")), "File name Size", "no ids, no lists");
        assert_eq!(first(&mut m, "n1"), ["b.key", "a.pdf"]);
        m.press("n1.head.1");
        assert_eq!(first(&mut m, "n1"), ["a.pdf", "b.key"], "a header sorts though nothing holds it");
        let mut m = Made::with("table @days\n", json!({ "days": ["Mon", "Tue"] }));
        assert_eq!(shown(&m.at("n1.head")), "Value");
        assert_eq!(first(&mut m, "n1"), ["Mon", "Tue"]);
    }

    #[test]
    fn a_name_alone_reads_its_field() {
        let mut m = Made::with("table @rows\n  column \"Due date\"\n  column \"Left\" ^days sort:false\n  column \"Due in\" \"{^days} days\"\n", json!({ "rows": [{ "id": 1, "dueDate": "May 2", "days": 4 }] }));
        assert_eq!(shown(&m.at("n1/1/n1")), "May 2 4 4 days");
        assert!(!m.at("n1.head.1").on.press && m.at("n1.head.2").on.press);
        m.press("n1.head.2");
        assert_eq!(m.at("n1.head.2").said.rising, Some(true));
    }

    #[test]
    fn a_header_sorts_and_turns_it_over() {
        let mut m = Made::with(TEAM, people());
        let asked = m.press("n3.head.0");
        assert_eq!((m.get("by"), acts(&asked)), (json!("name"), vec![("sort".into(), json!("name"))]));
        assert_eq!(first(&mut m, "n3"), ["Ana Ortiz", "ben Okafor", "Chloe Martin"], "without case");
        m.answer(Ok(json!({})));
        m.press("n3.head.0");
        assert_eq!((m.get("by"), first(&mut m, "n3")[0].clone()), (json!("-name"), "Chloe Martin".into()));
        let head = m.at("n3.head.0");
        assert_eq!(head.said.rising, Some(false));
        assert!(matches!(&head.kids[1].part, Part::Icon { name, .. } if name == "chevron"));
        for _ in 0..2 {
            m.press("n3.head.3");
            assert_eq!(first(&mut m, "n3")[2], "Chloe Martin", "what's missing is last either way");
        }
        m.press("n3.head.2");
        assert_eq!(first(&mut m, "n3"), ["ben Okafor", "Ana Ortiz", "Chloe Martin"], "figures by size");
    }

    #[test]
    fn a_column_of_mixed_kinds_has_one_order() {
        let rows: Vec<Value> = [json!("-1a"), json!(true), json!(-1), json!(1.5), json!("1.3"), json!(-2), json!(1.25), Value::Null].iter().enumerate().map(|(k, v)| json!({ "id": k, "v": v })).collect();
        let mut m = Made::with("table @rows sort:v\n", json!({ "rows": rows }));
        assert_eq!(first(&mut m, "n1"), ["-2", "-1", "1.25", "1.5", "-1a", "1.3", "Yes", ""], "figures, words, flags, and nothing last");
    }

    #[test]
    fn figures_in_words_sort_by_size_and_a_limit_comes_after() {
        let data = json!({ "rooms": [{ "id": 1, "name": "Room 10" }, { "id": 2, "name": "room 9" }, { "id": 3, "name": "Attic" }] });
        let mut m = Made::with("table @rooms limit:2\n  column \"Name\" ^name\n", data);
        assert_eq!(first(&mut m, "n1"), ["Room 10", "room 9"]);
        m.press("n1.head.0");
        assert_eq!(first(&mut m, "n1"), ["Attic", "room 9"]);
    }

    #[test]
    fn a_filter_finds_and_says_when_it_doesnt() {
        let mut m = Made::with(TEAM, people());
        assert_eq!(says(&m.at("n3.foot")), "3 rows");
        let wide = m.at("n3.head.0").style;
        m.change("n2", json!("okaf"));
        assert_eq!((first(&mut m, "n3"), says(&m.at("n3.foot"))), (vec!["ben Okafor".into()], "1 of 3 rows".into()));
        assert_eq!(m.at("n3.head.0").style, wide, "its columns stay where they were");
        m.change("n2", json!("zz"));
        assert_eq!(says(&m.at("n3.none")), "No rows match \u{201c}zz\u{201d}");
        assert!(m.there("n3.head") && !m.there("n3.foot"));
        let mut m = Made::with("table @rows\n", json!({ "rows": [] }));
        assert_eq!(m.words(), "No rows yet");
        let m = Made::of("table\n  column \"A\"\n");
        assert!(m.faults()[0].contains("no rows"));
    }

    #[test]
    fn rows_are_chosen_by_their_boxes_and_lines() {
        let mut m = Made::with(TEAM, people());
        let asked = m.change("n3/b/n3.box", json!(true));
        assert_eq!((m.get("picked"), acts(&asked)), (json!(["b"]), vec![("select".into(), json!(["b"]))]));
        let row = m.at("n3/b/n3");
        assert_eq!((row.style.paint.bg.as_deref(), row.said.picked), (Some("#ebebeb"), Some(true)));
        assert!(matches!(m.at("n3.all").part, Part::Check { value: false, mixed: true, .. }));
        assert_eq!(m.at("n3/b/n3.box").said.label, "Select ben Okafor");
        assert_eq!(says(&m.at("n3.foot")), "3 rows · 1 selected");
        m.press("n3/a/n3");
        assert_eq!(m.get("picked"), json!(["b", "a"]));
        m.press("n3/b/n3.pick");
        assert_eq!(m.get("picked"), json!(["a"]));
        m.change("n3.all", json!(true));
        assert_eq!(m.get("picked"), json!(["a", "b", "c"]));
        assert!(matches!(m.at("n3.all").part, Part::Check { value: true, mixed: false, .. }));
        m.change("n2", json!("ana"));
        m.press("n3.head.all");
        assert_eq!(m.get("picked"), json!(["b", "c"]), "only those in sight are let go of");
    }

    #[test]
    fn shift_chooses_from_the_last_to_here() {
        let rows: Vec<Value> = (1..=6).map(|n| json!({ "id": n, "n": n })).collect();
        let mut m = Made::with("col\n  table @rows #picked select\n  button \"None\" set:#picked to:\"\"\n", json!({ "rows": rows }));
        let shift = |m: &mut Made, n: u32| m.send(&format!("n2/{n}/n2"), Event::Press { mods: vec!["shift".into()] });
        m.press("n2/2/n2");
        shift(&mut m, 4);
        assert_eq!(m.get("picked"), json!(["2", "3", "4"]));
        shift(&mut m, 1);
        assert_eq!(m.get("picked"), json!(["2", "1"]), "from the same start, the other way");
        m.press("n3");
        shift(&mut m, 5);
        assert_eq!(m.get("picked"), json!(["5"]), "let go of elsewhere, it starts again");
    }

    #[test]
    fn a_choice_that_asks_waits_for_the_word() {
        let mut m = Made::with("table @rows #picked select ?select\n", json!({ "rows": [{ "id": "a", "n": 1 }] }));
        let asked = m.press("n1/a/n1");
        let Some(Effect::Ask { call, value, .. }) = asked.first() else { panic!("{asked:?}") };
        assert_eq!((value, blank(&m.get("picked"))), (&json!(["a"]), true));
        m.ui.answered(call, true, "");
        assert_eq!(m.get("picked"), json!(["a"]));
    }

    #[test]
    fn a_row_that_does_something_is_pressed_for_it() {
        let data = json!({ "rows": [{ "id": "a", "name": "One", "url": "https://example.com/1" }, { "id": "b", "name": "Two", "url": "https://example.com/2" }] });
        let jot = "table @rows #picked select args:name !activate\n  column \"Name\" ^name\n";
        let mut m = Made::with(jot, data.clone());
        let asked = m.press("n1/b/n1");
        assert_eq!(m.calls(), vec![("activate".into(), json!({ "name": "Two" }))]);
        assert_eq!(acts(&asked)[0].1["id"], json!("b"));
        assert!(blank(&m.get("picked")) && m.at("n1/b/n1").said.busy);
        m.answer(Err("it's gone"));
        assert_eq!(says(&m.at("n1/b/n1.wrong")), "it's gone");
        m.change("n1/b/n1.box", json!(true));
        m.send("n1/a/n1", Event::Press { mods: vec!["mod".into()] });
        assert_eq!(m.get("picked"), json!(["b", "a"]), "its box, or \u{2318} and a press, chooses it");
        let mut m = Made::with("table @rows href:^url\n  column \"Name\" ^name\n", data.clone());
        assert!(matches!(m.press("n1/b/n1").as_slice(), [Effect::Open { href }] if href.ends_with("/2")));
        let mut m = Made::with("table @rows\n  column \"Name\" ^name\n", data);
        assert!(!m.at("n1/a/n1").on.press, "one with nothing to do doesn't light");
    }

    #[test]
    fn off_it_only_shows() {
        let mut m = Made::with("table @rows #picked select disabled:true !activate\n", json!({ "rows": [{ "id": "a", "n": 1 }] }));
        m.press("n1/a/n1");
        m.change("n1/a/n1.box", json!(true));
        m.press("n1.head.0");
        assert!(m.calls().is_empty() && blank(&m.get("picked")));
        assert!(m.at("n1").said.off && !m.at("n1/a/n1").on.press && !m.at("n1.head.0").on.press);
    }

    #[test]
    fn keys_go_through_the_rows() {
        let mut m = Made::with(TEAM, people());
        let stops = |m: &mut Made| ["a", "b", "c"].into_iter().filter(|k| m.at(&format!("n3/{k}/n3")).on.focus == Some(Focus::Tab)).collect::<Vec<_>>();
        assert_eq!(stops(&mut m), ["a"], "one stop for Tab");
        assert!(m.at("n3/a/n3").on.keys.is_empty(), "a field in a row keeps its keys");
        m.send("n3/a/n3", Event::Focus { on: true });
        assert!(m.at("n3/a/n3").on.keys.contains(&"ArrowDown".to_string()));
        let asked = m.key("n3/a/n3", "ArrowDown");
        assert_eq!((focused(&asked), stops(&mut m)), (Some("n3/b/n3"), vec!["b"]));
        m.key("n3/b/n3", " ");
        m.answer(Ok(json!({})));
        m.key("n3/b/n3", "shift+ArrowDown");
        assert_eq!(m.get("picked"), json!(["b", "c"]));
        m.key("n3/c/n3", "mod+a");
        assert_eq!(m.get("picked"), json!(["b", "c", "a"]));
        assert_eq!(focused(&m.key("n3/c/n3", "Home")), Some("n3/a/n3"));
        assert_eq!(focused(&m.key("n3/a/n3", "ArrowUp")), Some("n3.head.0"));
        assert_eq!(focused(&m.key("n3.head.0", "ArrowRight")), Some("n3.head.1"));
        assert_eq!(focused(&m.key("n3.head.3", "ArrowLeft")), Some("n3.head.2"));
        assert_eq!(focused(&m.key("n3.head.0", "ArrowDown")), Some("n3/a/n3"));
        m.send("n3/a/n3", Event::Focus { on: false });
        assert!(m.at("n3/a/n3").on.keys.is_empty());
    }

    #[test]
    fn chosen_rows_are_copied_as_a_spreadsheet_reads_them() {
        let jot = "table @rows #picked select !copy\n  column \"Name\" ^name\n  column \"Spend\" ^spend fmt:usd\n  column \"Note\"\n    text ^note\n";
        let mut m = Made::with(jot, json!({ "rows": [{ "id": "a", "name": "say \"hi\"", "spend": 1234.5, "note": "x" }, { "id": "b", "name": "Two", "spend": 2, "note": "y" }, { "id": "c", "name": "Three", "spend": 3, "note": "z" }] }));
        let copied = |asked: &[Effect]| asked.iter().find_map(|e| match e { Effect::Copy { text } => Some(text.clone()), _ => None }).unwrap();
        assert_eq!(copied(&m.key("n1/b/n1", "mod+c")), "Two\t2\ty", "none chosen: the one the keyboard's on");
        m.answer(Ok(json!({})));
        m.press("n1/c/n1");
        m.press("n1/a/n1");
        let asked = m.key("n1/b/n1", "mod+c");
        let words = "\"say \"\"hi\"\"\"\t1234.5\tx\nThree\t3\tz";
        assert_eq!((copied(&asked).as_str(), acts(&asked)), (words, vec![("copy".into(), json!(words))]), "in the order they're shown");
    }

    // ---------------------------------------------------------------- widths

    fn room(width: f32, form: Form) -> Env {
        Env { width: Some(width), form, ..Env::default() }
    }

    fn row_of(n: usize, words: &str) -> Value {
        json!({ "id": n, "name": words, "how": format!("{words}, in rather more words than there is any room for on a line"), "qty": n * 1000, "sum": n * 7, "at": "12:30" })
    }

    const WIDE: &str = "table @rows\n  column \"Name\" ^name\n  column \"How\" ^how\n  column \"Qty\" ^qty\n";

    fn sides(v: &View) -> Vec<(Option<Len>, f32, bool)> {
        v.kids.iter().map(|c| (c.style.w, c.style.grow, c.style.keep)).collect()
    }

    #[test]
    fn columns_line_up_and_long_words_give_way() {
        let data = json!({ "rows": [row_of(1, "Oak"), row_of(2, "A longer name")] });
        let mut m = Made::on(room(400., Form::Desk), WIDE, data.clone());
        let head = sides(&m.at("n1.head"));
        assert_eq!((sides(&m.at("n1/1/n1")), sides(&m.at("n1/2/n1"))), (head.clone(), head.clone()));
        assert!(head[0].2 && head[1].1 == 1. && head[2].2, "{head:?}");
        assert!(!m.there("n1.across"));
        let how = m.at("n1/1/n1.1");
        assert!(how.tip.as_ref().is_some_and(|t| t.starts_with("Oak, in")) && m.at("n1/1/n1.0").tip.is_none(), "what's cut is said in full");
        let Part::Text(t) = &how.kids[0].part else { panic!() };
        assert_eq!(t.lines, 1);
        // In half the room, once it's told: every column at its own width, scrolled sideways.
        m.send("n1", Event::Size { x: 0., y: 0., w: 150., h: 100. });
        assert!(matches!(m.at("n1.across").part, Part::Scroll { axis: Axis::Across, .. }));
        let head = sides(&m.at("n1.head"));
        assert_eq!(head, sides(&m.at("n1/2/n1")));
        let sum: f32 = head.iter().map(|s| match s.0 { Some(Len::Pt(w)) => w, w => panic!("{w:?}") }).sum();
        assert_eq!(m.at("n1.wide").style.w, Some(Len::Pt(sum)));
    }

    #[test]
    fn a_width_said_is_kept_and_room_to_spare_goes_to_words() {
        let mut m = Made::on(room(600., Form::Desk), "table @rows\n  column \"Qty\" ^qty w:[120px]\n  column \"Name\" ^name\n  column \"At\" ^at\n", json!({ "rows": [row_of(1, "Oak and ash")] }));
        let head = sides(&m.at("n1.head"));
        assert_eq!(head[0], (Some(Len::Pt(120.)), 0., true));
        assert_eq!((head[1].1, head[2].2), (1., true));
    }

    /// Each column's width on a phone; the last says what's left for the one that grows.
    fn fits(m: &mut Made, line: &str, room: f32) -> Vec<f32> {
        let of = |c: &View| match c.style.w { Some(Len::Pt(w)) => w, _ => 0. };
        let mut all: Vec<f32> = m.at(line).kids.iter().map(of).collect();
        let left = room - all.iter().sum::<f32>();
        assert!(left > -0.5, "{all:?} in {room}");
        all.push(left);
        all
    }

    fn lines(m: &mut Made, cell: &str) -> u16 {
        match &m.at(&format!("{cell}.t")).part { Part::Text(t) => t.lines, p => panic!("{p:?}") }
    }

    #[test]
    fn a_phones_table_always_fits() {
        let data = json!({ "rows": [row_of(1, "Oak"), row_of(2, "Ash and willow by the river")] });
        let six = "table @rows\n  column \"Name\" ^name\n  column \"How it went\" ^how\n  column \"Qty\" ^qty\n  column \"Sum\" ^sum\n  column \"At\" ^at\n  column \"Set\" ^name w:[90px]\n";
        for (jot, width) in [(WIDE, 393.), (WIDE, 200.), (six, 393.)] {
            let mut m = Made::on(room(width, Form::Phone), jot, data.clone());
            assert!(!m.there("n1.across"), "not sideways");
            let head = fits(&mut m, "n1.head", width);
            assert_eq!(head, fits(&mut m, "n1/2/n1", width));
        }
        // Told it has less, it fits that.
        let mut m = Made::on(room(393., Form::Phone), WIDE, data.clone());
        m.send("n1", Event::Size { x: 0., y: 0., w: 200., h: 100. });
        fits(&mut m, "n1/1/n1", 200.);
    }

    #[test]
    fn a_phones_columns_stack_where_they_cant_be_read_side_by_side() {
        let words = |v: &View| {
            let mut out = vec![];
            each(v, &mut |v| out.push(says(v)));
            out.retain(|w| !w.is_empty());
            out.join(" ")
        };
        let team = |rows: usize| json!({ "rows": (1..=rows).map(|n| json!({ "id": n, "n": n, "name": "Ana Ortiz", "role": "Engineering", "note": if n == 1 { "" } else { "Away until the ninth" }, "seats": 12, "spend": 4820, "on": true })).collect::<Vec<_>>() });
        let jot = "table @rows #picked select sort:#by !select\n  column \"No\" ^n\n  column \"Name\" ^name\n  column \"Role\" ^role w:[120px]\n  column \"Note\" ^note\n  column \"Seats\" ^seats mono w:[90px]\n  column \"Spend\" ^spend w:[110px]\n  column \"Onboarded\" w:[104px]\n    checkbox ^on\n";
        let mut m = Made::on(room(393., Form::Phone), jot, team(3));
        assert!(!m.there("n1.across"), "never sideways");
        let row = m.at("n1/2/n1");
        assert_eq!(row.kids.len(), 2, "its box, and all the rest");
        let [first, rest] = row.kids[1].kids.as_slice() else { panic!("{:?}", row.kids[1].kids.len()) };
        assert_eq!(words(first), "Ana Ortiz", "the first that says something, not its number");
        assert!(matches!(rest.part, Part::Flow { dir: Dir::Across, wrap: true, .. }));
        assert_eq!(rest.kids.iter().map(words).collect::<Vec<_>>(), ["No 2", "Role Engineering", "Note Away until the ninth", "Seats 12", "Spend 4,820", "Onboarded"]);
        assert!(find(&row, &|v| v.style.w.is_some_and(|w| w == Len::Pt(120.))).is_none(), "no column's width");
        // One with nothing to say isn't named.
        assert!(!words(&m.at("n1/1/n1")).contains("Note"));
        // It still sorts by its names, and is chosen by its row.
        assert_eq!(words(&m.at("n1.head")), "No Name Role Note Seats Spend", "what sorts: the rows say the rest");
        m.press("n1.head.1");
        assert_eq!(m.get("by"), json!("name"));
        let still = "table @rows\n  column \"Name\" ^name sort:false\n  column \"Note\" ^note sort:false\n  column \"Seats\" ^seats sort:false w:[90px]\n  column \"Spend\" ^spend sort:false w:[110px]\n";
        let mut bare = Made::on(room(260., Form::Phone), still, team(3));
        assert_eq!((words(&bare.at("n1/2/n1")).as_str(), bare.there("n1.head")), ("Ana Ortiz Note Away until the ninth Seats 12 Spend 4,820", false), "nothing over them when nothing sorts");
        m.press("n1/2/n1");
        assert_eq!(m.get("picked"), json!(["2"]));
        // With many rows each is as tall as the tallest.
        let mut m = Made::on(room(393., Form::Phone), jot, team(300));
        let tall = |m: &mut Made, id: &str| match m.at(id).style.h { Some(Len::Pt(h)) => h, h => panic!("{h:?}") };
        let (a, b) = (tall(&mut m, "n1/1/n1"), tall(&mut m, "n1/2/n1"));
        assert_eq!(a, b);
        assert!((60. ..120.).contains(&a), "{a}");
    }

    #[test]
    fn a_phones_words_wrap_and_the_longest_is_cut_where_its_row_ends() {
        let long = "deletes the old ones and turns what is left into one, then says so to everyone who asked about it twice before";
        let data = json!({ "rows": [
            { "id": 1, "step": "Oak", "note": long, "n": 4 },
            { "id": 2, "step": "Fix the context and then the memories of every one of them", "note": long, "n": 5 },
        ] });
        let mut m = Made::on(room(320., Form::Phone), "table @rows select\n  column \"Step taken\" ^step\n  column \"Note\" ^note\n  column \"How many\" ^n\n", data);
        let row = m.at("n1/1/n1");
        assert_eq!((row.style.min_h, row.on.focus), (Some(Len::Pt(44.)), None));
        assert_eq!((lines(&mut m, "n1.head.0"), lines(&mut m, "n1.head.2")), (0, 0), "headings in full");
        assert_eq!((lines(&mut m, "n1/2/n1.0"), lines(&mut m, "n1/2/n1.2")), (0, 1), "words wrap, figures don't");
        let (short, tall) = (lines(&mut m, "n1/1/n1.1"), lines(&mut m, "n1/2/n1.1"));
        assert!(short == 2 && tall > 2, "two lines, or as many as the row has: {short} {tall}");
        assert!(row.tip.is_some_and(|t| t == long), "a finger held on the line says it");
        let w = |v: View| match v.style.w { Some(Len::Pt(w)) => w, w => panic!("{w:?}") };
        assert!(w(m.at("n1/2/n1.0")) < 110., "the column with fewer words gives first");
        let top = |v: View| match v.part { Part::Flow { align, .. } => align, p => panic!("{p:?}") };
        assert_eq!([0, 1, 2].map(|c| top(m.at(&format!("n1/2/n1.{c}")))), [Align::Start; 3], "first lines are level");
        assert_eq!(top(m.at("n1/2/n1.pick")), Align::Start);
    }

    #[test]
    fn a_phones_long_table_has_rows_of_two_lines() {
        let rows: Vec<Value> = (0..300).map(|n| row_of(n, "Oak")).collect();
        let mut m = Made::on(room(393., Form::Phone), WIDE, json!({ "rows": rows }));
        let Some(Len::Pt(tall)) = m.at("n1/1/n1").style.h else { panic!() };
        assert!(tall > 44. && lines(&mut m, "n1/1/n1.1") == 2);
        let rows: Vec<Value> = (0..300).map(|n| json!({ "id": n, "name": "Oak" })).collect();
        let mut m = Made::on(room(393., Form::Phone), "table @rows\n", json!({ "rows": rows }));
        assert_eq!(m.at("n1/1/n1").style.h, Some(Len::Pt(44.)), "one line when that's all they take");
    }

    // ---------------------------------------------------------------- many rows

    #[test]
    fn only_rows_near_whats_in_sight_are_drawn() {
        let rows: Vec<Value> = (0..1000).map(|n| row_of(n, "Oak")).collect();
        let mut m = Made::with("table @rows h:[264px]\n", json!({ "rows": rows }));
        let drawn = |m: &mut Made| {
            let v = m.at("n1.rows.in");
            let tall: f32 = v.kids.iter().map(|k| match k.style.h { Some(Len::Pt(h)) => h, h => panic!("{h:?}") }).sum();
            assert_eq!(tall, 24_000., "the rest is room");
            v.kids.iter().filter(|k| k.said.role == Some(Role::Row)).map(|k| k.id.clone()).collect::<Vec<_>>()
        };
        assert!(drawn(&mut m).len() < 100);
        let scroll = |m: &mut Made, y: f32| m.send("n1.rows", Event::Scroll { x: 0., y, w: 300., h: 240., inner_w: 300., inner_h: 24_000. });
        scroll(&mut m, 0.);
        let rev = m.ui.rev();
        scroll(&mut m, 100.);
        assert_eq!(m.ui.rev(), rev, "a little way draws nothing again");
        scroll(&mut m, 12_000.);
        let now = drawn(&mut m);
        assert!(now.contains(&"n1/500/n1".to_string()) && now.contains(&"n1/510/n1".to_string()) && now.len() < 70, "{}", now.len());
        assert!(!now.contains(&"n1/0/n1".to_string()));
        m.send("n1/500/n1", Event::Focus { on: true });
        assert_eq!(focused(&m.key("n1/500/n1", "PageDown")), Some("n1/509/n1"));
        assert_eq!(focused(&m.key("n1/509/n1", "End")), Some("n1/999/n1"));
        assert!(drawn(&mut m).contains(&"n1/999/n1".to_string()), "drawn for the keyboard to go to");
        assert_eq!((m.at("n1").style.h, m.at("n1").kids[0].id.clone()), (Some(Len::Pt(264.)), "n1.head".into()), "its header stays");
        assert_eq!(says(&m.at("n1.foot")), "1,000 rows");
    }

    #[test]
    fn many_rows_take_a_height_of_their_own() {
        let rows: Vec<Value> = (0..201).map(|n| row_of(n, "Oak")).collect();
        let mut m = Made::with("table @rows\n  column \"Name\" ^name\n    col\n      text ^name\n      text ^at\n", json!({ "rows": rows }));
        assert_eq!(m.at("n1").style.h, Some(Len::Pt(420.)));
        assert_eq!(m.at("n1/0/n1").style.h, Some(Len::Pt(40.)), "every line as tall as its two lines of words");
        let mut m = Made::with("table @rows maxh:[200px]\n", json!({ "rows": rows[..9] }));
        assert_eq!((m.at("n1.rows").style.max_h, m.at("n1.rows").style.grow), (Some(Len::Pt(176.)), 0.), "as short as its rows until then");
    }

    #[test]
    fn a_rows_own_list_is_a_table_too() {
        let mut m = Made::with("col @teams\n  table ^people select\n    column \"Name\" ^name\n", json!({ "teams": [{ "id": "t", "people": [{ "id": "a", "name": "Ana" }] }] }));
        assert_eq!(first(&mut m, "n1/t/n2"), ["Ana"]);
        m.press("n1/t/n2/a/n2");
        assert_eq!(m.at("n1/t/n2/a/n2").said.picked, Some(true), "held here, with nowhere to write it");
        assert_eq!(m.get("teams")[0]["people"][0], json!({ "id": "a", "name": "Ana" }));
    }
}
