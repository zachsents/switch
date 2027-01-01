//! What holds other parts: columns, lines, grids, cards, scrolling and split panes.

use jot_runtime::value::{num, text};

use super::*;
use crate::look::length;

/// Whether a box is drawn or kept round it, so what's in it no longer runs to the widget's edges.
pub(super) fn boxed(t: &Tokens) -> bool {
    ["pad", "padx", "pady", "bg", "border", "radius"].iter().any(|k| t.has(k))
}

/// Whether it takes room with nothing in it.
fn sized(t: &Tokens) -> bool {
    ["h", "minh", "bg", "border", "aspect"].iter().any(|k| t.has(k))
}

/// Along a line: `justify:`, or an `align:` that says where on it.
fn along(t: &Tokens) -> Justify {
    t.justify().unwrap_or(match t.said("align").as_str() {
        "center" => Justify::Center,
        "end" | "right" => Justify::End,
        _ if t.has("center") => Justify::Center,
        _ => Justify::Start,
    })
}

/// Across a line.
fn across(t: &Tokens) -> Align {
    match t.said("align").as_str() {
        "top" => Align::Start,
        "bottom" => Align::End,
        "stretch" => Align::Stretch,
        "baseline" => Align::Baseline,
        _ => Align::Center,
    }
}

/// A grid's column: a share of what's left, a width, or its own.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Track {
    Share(f32),
    Wide(Len),
    Own,
}

/// `cols:3`, `cols:[2fr_1fr]`, `cols:[120px_1fr]`, `cols:[repeat(7,1fr)]`.
fn tracks(s: &str) -> Vec<Track> {
    let s = s.trim().trim_start_matches('[').trim_end_matches(']').trim();
    if let Ok(n) = s.parse::<f32>() {
        return vec![Track::Share(1.); (n as usize).clamp(1, 24)];
    }
    if let Some((n, of)) = s.strip_prefix("repeat(").and_then(|r| r.strip_suffix(')')).and_then(|r| r.split_once(',')) {
        let one = tracks(&format!("[{}]", of.trim()));
        return std::iter::repeat_n(one, n.trim().parse::<usize>().unwrap_or(1).clamp(1, 24)).flatten().collect();
    }
    s.split(['_', ' '])
        .filter(|w| !w.is_empty())
        .map(|w| match w.strip_suffix("fr").and_then(|n| n.parse::<f32>().ok()) {
            Some(n) => Track::Share(n.max(0.01)),
            None => length(&format!("[{w}]")).map_or(Track::Own, Track::Wide),
        })
        .collect()
}

impl Cx<'_> {
    pub fn col(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let inner = In { lay: Lay::Down, flush: i.alone() && !boxed(t), set: t.has("align") || t.has("center"), ..i.clone() };
        let mut kids = self.kids(n, &inner);
        // A tab's, a pane's and a step's words are said where they're chosen.
        let label = if matches!(n.kind.as_str(), "tab" | "pane" | "step") { String::new() } else { self.label(n, i) };
        if kids.is_empty() && !sized(t) && label.is_empty() {
            return None;
        }
        if n.kind == "list" {
            self.ruled(&mut kids, Weight::Hair);
        }
        self.regions(&mut kids, false);
        if !label.is_empty() {
            let head = self.words(format!("{}.label", self.id(n, i)), label, self.sizes().heading, None).said(|s| (s.role, s.level) = (Some(Role::Heading), Some(3)));
            kids.insert(0, self.inset(&inner, head, self.room(self.sizes().heading.line)));
        }
        // Words stacked on a line sit close; down the widget they're lines, and need no more room.
        let or = if i.lay != Lay::Line { 0. } else if self.phone() { 2. } else { 4. };
        let gap = self.stacked(&mut kids, self.gap(t), or, inner.flush);
        let align = t.align().or(t.has("center").then_some(Align::Center)).unwrap_or_default();
        let mut v = View::new(self.id(n, i), Part::Flow { dir: Dir::Down, gap, line_gap: 0., align, justify: t.justify().unwrap_or_default(), wrap: false });
        v.kids = kids;
        if n.kind == "list" {
            v.said.role = Some(Role::List);
            v.said.label = self.said(n, "label", i);
        }
        // A tab and a step are pressed where they're chosen, not in what they hold.
        if !matches!(n.kind.as_str(), "tab" | "step") {
            self.pressable(n, i, &mut v);
        }
        Some(v)
    }

    /// What a phone's list has an item for is a line each: as tall as one, a hairline between every two.
    pub fn lines_of(&self, kids: &mut [View]) {
        for v in kids.iter_mut() {
            if let Part::Text(t) = &v.part {
                let y = self.room(t.line);
                (v.style.pad[0], v.style.pad[2]) = (v.style.pad[0].max(y), v.style.pad[2].max(y));
            }
        }
        for k in 1..kids.len() {
            let (over, under) = kids.split_at_mut(k);
            let (a, b) = (&mut over[k - 1], &under[0]);
            let regions = [&a.id, &b.id].iter().any(|id| self.regions.contains_key(*id));
            if !regions && !edged(a, 2) && !edged(b, 0) && is_line(a) && is_line(b) {
                a.style.paint.lines[2] = Some(Edge { weight: Weight::Hair, ink: None });
            }
        }
    }

    /// Sets what's down a column as far apart as it says, else as the house does (`or`), words close to what they go with.
    /// Answers the gap they all have.
    pub fn stacked(&self, kids: &mut [View], said: Option<f32>, or: f32, flush: bool) -> f32 {
        let words = |v: &View| matches!(v.part, Part::Text(_));
        match said {
            // Less than a step between them (`gap:0`) says they're one thing's, and they're as close as a paragraph's.
            Some(gap) if gap < 4. => self.close(kids, if self.phone() { 4. } else { gap + 4. }, flush, |a, b| (words(a), words(b))),
            // Words only read have a paragraph's room of their own on a phone, more than a step: it's theirs to give.
            Some(gap) if self.phone() && gap < 8. => self.close(kids, 4., flush, |a, b| (is_read(a), is_read(b))),
            _ if self.phone() => self.close(kids, said.unwrap_or(8.), flush, |a, b| [is_read(a) && is_read(b); 2].into()),
            _ => {}
        }
        self.apart(kids, said.unwrap_or(or), flush)
    }

    /// Brings each two as close as `gap`: words that are to (`who`) give up the room their own line keeps on that side.
    fn close(&self, kids: &mut [View], gap: f32, flush: bool, who: impl Fn(&View, &View) -> (bool, bool)) {
        for k in 1..kids.len() {
            let (over, under) = kids.split_at_mut(k);
            let (a, b) = (&mut over[k - 1], &mut under[0]);
            if edged(a, 2) || edged(b, 0) {
                continue;
            }
            let (kept, gives) = (self.keeps(a, 2, flush) + self.keeps(b, 0, flush), who(a, b));
            let (up, down) = (if gives.0 { a.style.pad[2] } else { 0. }, if gives.1 { b.style.pad[0] } else { 0. });
            let much = (kept - gap).clamp(0., up + down);
            if much > 0. {
                a.style.pad[2] -= much * up / (up + down);
                b.style.pad[0] -= much * down / (up + down);
            }
        }
    }

    /// Sets what's down a column `gap` apart, counting the room each part keeps of its own: the words on two
    /// of the house's lines are already some way from each other. A line between two is all that sets them
    /// apart. Answers the gap they all have; what's more than that is over the ones that need it.
    pub fn apart(&self, kids: &mut [View], gap: f32, flush: bool) -> f32 {
        let more: Vec<f32> = kids
            .windows(2)
            .map(|two| {
                if edged(&two[0], 2) || edged(&two[1], 0) {
                    return 0.;
                }
                let kept = self.keeps(&two[0], 2, flush) + self.keeps(&two[1], 0, flush);
                // What's less than a step from it is there.
                if kept > 0. && gap - kept < 4. { 0. } else { gap - kept }
            })
            .collect();
        let every = more.iter().copied().reduce(f32::min).unwrap_or(0.);
        for (v, more) in kids.iter_mut().skip(1).zip(more) {
            v.style.margin[0] += more - every;
        }
        every
    }

    /// The room a part keeps over what's in it (`side` 0) or under it (2). What runs to the widget's edges is
    /// set apart by its own edge, as well as an inset would.
    fn keeps(&self, v: &View, side: usize, flush: bool) -> f32 {
        let (s, st) = (self.sizes(), &v.style);
        // A ground or a line is seen to its edge.
        if st.paint.bg.is_some() || st.paint.lines[side].is_some() {
            return st.margin[side];
        }
        let inside = match &v.part {
            Part::Pair { .. } => (s.row.max(28.) - s.body.line) / 2.,
            Part::Row(_) | Part::Tick { .. } | Part::Entry { .. } => self.room(s.body.line),
            Part::Flow { dir: Dir::Down, .. } => (if side == 0 { v.kids.first() } else { v.kids.last() }).map_or(0., |k| self.keeps(k, side, flush)),
            Part::Flow { dir: Dir::Across, .. } => match (st.min_h, v.kids.iter().map(|k| self.high(k)).collect::<Option<Vec<_>>>()) {
                (Some(Len::Pt(h)), Some(kids)) => ((h - st.pad[0] - st.pad[2] - kids.into_iter().fold(0., f32::max)) / 2.).max(0.),
                _ => 0.,
            },
            Part::Popup { .. } | Part::Menu { .. } | Part::Swipe { .. } => v.kids.first().map_or(0., |k| self.keeps(k, side, flush)),
            Part::Image { .. } | Part::Model(_) | Part::Video { .. } | Part::Feed(_) | Part::Gallery { .. } | Part::Widget { .. } | Part::Html { .. } if flush && st.w.is_none() => s.inset,
            _ => 0.,
        };
        st.margin[side] + st.pad[side] + inside
    }

    /// How tall a part on a line is, when that's known.
    fn high(&self, v: &View) -> Option<f32> {
        let s = self.sizes();
        if let Some(Len::Pt(h)) = v.style.h {
            return Some(h);
        }
        Some(match &v.part {
            Part::Text(t) => t.line,
            Part::Icon { size, .. } | Part::Mark { size, .. } | Part::Swatch { size, .. } => *size,
            Part::Key { .. } => s.key,
            Part::Popup { .. } | Part::Menu { .. } => return self.high(v.kids.first()?),
            Part::Flow { dir, gap, .. } => {
                let kids = v.kids.iter().map(|k| self.high(k)).collect::<Option<Vec<_>>>()?;
                let within = if *dir == Dir::Down { kids.iter().sum::<f32>() + gap * kids.len().saturating_sub(1) as f32 } else { kids.into_iter().fold(0., f32::max) };
                let least = if let Some(Len::Pt(h)) = v.style.min_h { h } else { 0. };
                (within + v.style.pad[0] + v.style.pad[2]).max(least)
            }
            _ => return None,
        })
    }

    /// The lines between regions: after a card, before a section.
    pub fn regions(&self, kids: &mut [View], line: bool) {
        for k in 1..kids.len() {
            let (before, after) = (self.regions.get(&kids[k - 1].id), self.regions.get(&kids[k].id));
            let weight = match (before, after) {
                (Some(Region::Card), _) => Weight::Strong,
                (_, Some(_)) => Weight::Section,
                _ => continue,
            };
            kids[k - 1].style.paint.lines[if line { 1 } else { 2 }] = Some(Edge { weight, ink: None });
        }
    }

    pub fn row(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let mut kids = self.kids(n, &i.line());
        let label = self.label(n, i);
        if !label.is_empty() {
            kids.insert(0, self.words(format!("{}.label", self.id(n, i)), label, self.sizes().body, None));
        }
        if kids.is_empty() && !sized(t) {
            return None;
        }
        self.regions(&mut kids, true);
        // Controls with their labels are each whole, and so are keys that say what's picked: one there's no room for goes
        // under the one before it.
        let wrap = t.has("wrap") || kids.iter().filter(|k| is_labelled(k)).count() > 1 || kids.iter().filter(|k| matches!(k.part, Part::Pick(_))).count() > 1;
        let mut v = View::new(self.id(n, i), Part::Flow { dir: Dir::Across, gap: 0., line_gap: 0., align: across(t), justify: along(t), wrap });
        v.kids = kids;
        self.lined(i, t, &mut v);
        self.pressable(n, i, &mut v);
        Some(v)
    }

    /// Lays a row as the house's line: its parts a little apart, and on a line of its own as tall as one,
    /// in from the cell's edges. A picture at its start runs to them, and so does a key at its end.
    fn lined(&self, i: &In, t: &Tokens, v: &mut View) {
        let s = self.sizes();
        let led = matches!(v.kids.first().map(|k| &k.part), Some(Part::Image { .. } | Part::Model(_) | Part::Video { .. }));
        let gap = self.gap(t).unwrap_or(if led { s.inset } else { s.gap });
        // Flat keys side by side are their own room.
        for k in 1..v.kids.len() {
            if flat(&v.kids[k]) && flat(&v.kids[k - 1]) && !t.has("gap") {
                v.kids[k].style.margin[3] = -gap;
            }
        }
        if let Part::Flow { gap: g, line_gap, .. } = &mut v.part {
            (*g, *line_gap) = (gap, gap);
        }
        if !i.alone() {
            return;
        }
        // A phone's lines are taller, and so is a picture that runs to their edges.
        if led && s.picture > 1. && let Some(style) = v.kids.first_mut().map(|k| &mut k.style) {
            for size in [&mut style.w, &mut style.h].into_iter().flatten() {
                if let Len::Pt(p) = size {
                    *p = (*p * s.picture).round();
                }
            }
        }
        let titled = v.kids.iter().any(|k| k.said.level == Some(2));
        let y = match () {
            // As tall as a title is alone.
            () if titled => s.inset.min(12.),
            () if led => 0.,
            () if self.phone() => 6.,
            () if v.kids.iter().any(tall) => s.gap / 2.,
            () => 0.,
        };
        let end = if v.kids.last().is_some_and(flat) { if self.phone() { 0. } else { 4. } } else { s.inset };
        v.style.pad = [y, end, y, if led { 0. } else { s.inset }];
        v.style.min_h = Some(Len::Pt(s.row));
    }

    pub fn wrap(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let mut kids = self.kids(n, &i.line());
        if kids.is_empty() && !sized(t) {
            return None;
        }
        let s = self.sizes();
        // Cells that say what's picked pack as close off a picture as along one's foot: each has its own room.
        let cells = kids.iter().all(|k| matches!(k.part, Part::Pick(_)));
        let close = i.over || cells;
        let gap = self.gap(t).unwrap_or(if close { if self.phone() { 4. } else { 0. } } else { 6. });
        if close {
            // At their own width.
            kids.iter_mut().for_each(|k| k.style.keep = true);
        }
        for k in &mut kids {
            if let Part::Pick(k) = &mut k.part {
                k.packed = true;
            }
        }
        let mut v = View::new(self.id(n, i), Part::Flow { dir: Dir::Across, gap, line_gap: if close && !t.has("gap") { 0. } else { gap }, align: across(t), justify: along(t), wrap: true });
        v.kids = kids;
        if i.over {
            let x = if self.phone() { 4. } else { 6. };
            v.style.pad = [0., x, 0., x];
        } else if i.alone() && cells {
            // The first one's words start where a line's do: a packed cell has this much at its edges itself.
            let x = s.inset - if self.phone() { 6. } else { 8. };
            v.style.pad = [0., x, 0., x];
        } else if i.alone() {
            v.style.pad = [s.gap / 2., s.inset, s.gap / 2., s.inset];
        }
        self.pressable(n, i, &mut v);
        Some(v)
    }

    /// Cells side by side. What `gap:` doesn't set apart, a line does.
    pub fn grid(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let ruled = self.on(n, "divided", i) || !t.has("gap");
        let gap = if ruled { 0. } else { self.gap(t).unwrap_or(0.) };
        let inner = In { lay: Lay::Down, flush: i.alone() && ruled && !boxed(t), ..i.clone() };
        let mut kids = self.kids(n, &inner);
        if kids.is_empty() && !sized(t) {
            return None;
        }
        let id = self.id(n, i);
        let least = self.num(n, "min", i).filter(|m| *m > 0.);
        let cols = t.get("cols").map(|v| tracks(&text(v))).filter(|t| !t.is_empty());
        let fits = least.is_some() || self.on(n, "divided", i);
        let counted = cols.as_ref().is_none_or(|c| c.iter().all(|c| *c == Track::Share(1.)));
        // A phone has as many of its columns as there's room to read what's in them.
        let mut v = if fits || self.phone() && ruled && counted {
            let most = cols.map_or(if fits { 6 } else { 2 }, |c| c.len());
            let own = if self.phone() && !kids.iter().any(has_line) { 96. } else { 200. };
            let mut v = View::new(id, Part::Grid { most: most as u32, least: least.unwrap_or(own) as f32, gap, ruled });
            v.kids = kids;
            v
        } else {
            let mut cols = cols.unwrap_or_else(|| vec![Track::Share(1.); 2]);
            // No more columns than cells, when the columns are only counted.
            if counted {
                cols.truncate(kids.len().max(1));
            }
            if let (Some(k), Some(wide)) = (self.gauges, self.ui.env.width) {
                let room = wide - 24. * k - gap * (cols.len() - 1) as f32;
                let of = |c: &Track| if let Track::Share(f) = c { *f } else { 0. };
                let all = cols.iter().map(of).sum::<f32>().max(1.);
                for (cell, c) in kids.iter_mut().zip(cols.iter().cycle()).filter(|(_, c)| of(c) > 0.) {
                    plated(cell, room * of(c) / all);
                }
            }
            self.table_of(&id, kids, &cols, gap, ruled)
        };
        if i.alone() && !ruled {
            let s = self.sizes();
            let (y, x) = self.gauges.map_or((s.gap - 2., s.inset), |k| (10.4 * k, 12. * k));
            v.style.pad = [y, x, y, x];
        }
        self.pressable(n, i, &mut v);
        Some(v)
    }

    /// Cells in columns as written, row after row; the last row keeps its columns.
    fn table_of(&self, id: &str, kids: Vec<View>, cols: &[Track], gap: f32, ruled: bool) -> View {
        // As a grid's that's drawn by its client.
        let weight = if self.phone() { Weight::Section } else { Weight::Strong };
        let count = kids.len();
        let rows = count.div_ceil(cols.len());
        let mut kids = kids.into_iter();
        let mut lines: Vec<View> = (0..rows)
            .map(|r| {
                let cells = cols
                    .iter()
                    .enumerate()
                    .map(|(c, track)| {
                        let mut cell = kids.next().unwrap_or_else(|| View::down(format!("{id}.{r}.{c}"), 0., vec![]));
                        match track {
                            Track::Share(f) => cell.style.grow = *f,
                            Track::Wide(w) => {
                                cell.style.w = Some(*w);
                                cell.style.keep = true;
                            }
                            Track::Own => {}
                        }
                        if ruled && c + 1 < cols.len() {
                            cell.style.paint.lines[1] = Some(Edge { weight, ink: None });
                        }
                        cell
                    })
                    .collect();
                let mut row = View::across(format!("{id}.{r}"), gap, cells);
                if let Part::Flow { align, .. } = &mut row.part {
                    *align = Align::Stretch;
                }
                row
            })
            .collect();
        if ruled {
            self.ruled(&mut lines, weight);
        }
        if lines.len() == 1 {
            let mut one = lines.remove(0);
            one.id = id.into();
            return one;
        }
        View::down(id, gap, lines)
    }

    pub fn stack(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let kids = self.kids(n, &i.boxed());
        if kids.is_empty() && !sized(t) {
            return None;
        }
        let mut v = View::new(self.id(n, i), Part::Over);
        v.kids = kids;
        self.pressable(n, i, &mut v);
        Some(v)
    }

    /// A region of its own: what it's about, then what's in it, a line after it.
    pub fn card(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let box_ = boxed(t) || !i.alone();
        let inner = In { lay: Lay::Down, flush: !box_, ..i.clone() };
        let id = self.id(n, i);
        let mut kids = vec![];
        let s = self.sizes();
        let (title, sub) = (self.label(n, i), self.second(n, i));
        if !title.is_empty() {
            let mut head = vec![self.words(format!("{id}.title"), title, s.title, None).said(|s| {
                s.role = Some(Role::Heading);
                s.level = Some(2);
            })];
            if !sub.is_empty() {
                head.push(self.words(format!("{id}.sub"), sub, s.small, Some(&self.look.ink2)));
            }
            let mut head = View::down(format!("{id}.head"), 2., head);
            if inner.flush {
                head.style.pad = [8., s.inset, 6., s.inset];
            } else {
                head.style.pad = [0., 0., 4., 0.];
            }
            kids.push(head);
            self.out.shows = true;
        }
        let mut body = self.kids(n, &inner);
        self.regions(&mut body, false);
        let gap = self.stacked(&mut body, self.gap(t), if inner.flush { 0. } else { s.gap - 2. }, inner.flush);
        if gap > 0. && !body.is_empty() && !kids.is_empty() {
            kids.push(View::down(format!("{id}.body"), gap, body));
        } else {
            kids.append(&mut body);
        }
        if kids.is_empty() && !sized(t) {
            return None;
        }
        let mut v = View::down(id.clone(), if kids.len() == 2 && kids[1].id.ends_with(".body") { 0. } else { gap }, kids);
        v.said.role = Some(Role::Group);
        self.regions.insert(id, Region::Card);
        self.pressable(n, i, &mut v);
        Some(v)
    }

    pub fn section(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let inner = In { lay: Lay::Down, flush: i.alone() && !boxed(t), ..i.clone() };
        let id = self.id(n, i);
        let mut kids = self.kids(n, &inner);
        self.regions(&mut kids, false);
        let label = self.label(n, i);
        if kids.is_empty() && label.is_empty() {
            return None;
        }
        if !label.is_empty() {
            let s = self.sizes();
            let head = self.words(format!("{id}.label"), label, s.heading, self.toned(t).as_deref()).said(|s| {
                s.role = Some(Role::Heading);
                s.level = Some(3);
            });
            kids.insert(0, self.inset(&inner, head, self.room(s.heading.line)));
        }
        self.regions.insert(id.clone(), Region::Section);
        let gap = self.stacked(&mut kids, self.gap(t), 0., inner.flush);
        Some(View::down(id, gap, kids).said(|s| s.role = Some(Role::Group)))
    }

    pub fn divider(&self, n: &Node, i: &In) -> View {
        let down = self.on(n, "vertical", i) || self.said(n, "axis", i) == "vertical" || (i.lay == Lay::Line && !self.on(n, "horizontal", i));
        View::new(self.id(n, i), Part::Rule { weight: Weight::Hair, down }).style(|s| {
            if down {
                s.align = Some(Align::Stretch);
            }
        })
    }

    pub fn scroll(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let across = self.on(n, "horizontal", i);
        let inner = In { lay: if across { Lay::Line } else { Lay::Down }, flush: i.alone() && !across && !boxed(t), ..i.clone() };
        let mut kids = self.kids(n, &inner);
        if kids.is_empty() && !sized(t) {
            return None;
        }
        let id = self.id(n, i);
        let gap = if across { self.gap(t).unwrap_or(0.) } else { self.stacked(&mut kids, self.gap(t), 0., inner.flush) };
        let inside = if across { View::across(format!("{id}.in"), gap, kids) } else { View::down(format!("{id}.in"), gap, kids) };
        Some(self.scrolled(&id, inside, if across { Axis::Across } else { Axis::Down }, self.on(n, "stick", i)))
    }

    pub fn scrolled(&self, id: &str, inside: View, axis: Axis, stick: bool) -> View {
        let mut v = View::new(id, Part::Scroll { axis, stick });
        v.kids = vec![inside];
        v
    }

    /// Panes with a handle between each two: dragged, or moved by its keys, it takes from one side and
    /// gives to the other. Their sizes are the split's value, in percent.
    pub fn split(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let panes: Vec<Rc<Node>> = n.kids.iter().filter(|k| k.kind == "pane" || !k.kids.is_empty()).cloned().collect();
        if panes.is_empty() {
            return None;
        }
        let id = self.id(n, i);
        let down = self.on(n, "vertical", i);
        let sizes = self.split_sizes(n, i, &panes);
        let least: Vec<f64> = panes.iter().map(|p| self.num(p, "min", i).unwrap_or(10.)).collect();
        let folds: Vec<bool> = panes.iter().map(|p| self.on(p, "collapse", i)).collect();
        let tall = down || ["h", "maxh"].iter().any(|k| t.has(k));
        let mut kids = vec![];
        for (k, p) in panes.iter().enumerate() {
            let mut pane = self.pane(p, i, tall);
            pane.style.grow = sizes[k].max(0.) as f32 + 0.001;
            pane.style.clip = true;
            kids.push(pane);
            if k + 1 < panes.len() {
                let name = format!("{id}.{k}");
                let mut handle = View::new(name.clone(), Part::Rule { weight: Weight::Section, down: !down }).style(|s| {
                    s.keep = true;
                    s.align = Some(Align::Stretch);
                });
                handle.on.drag = Some(if down { Axis::Down } else { Axis::Across });
                handle.on.keys = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].map(str::to_string).into();
                handle.on.focus = Some(Focus::Tab);
                handle.said.role = Some(Role::Slider);
                handle.said.label = "Resize".into();
                handle.said.value = format!("{}%", sizes[k].round());
                self.split_hand(n, i, &name, k, down, (sizes.clone(), least.clone(), folds.clone()));
                kids.push(handle);
            }
        }
        let mut v = View::new(id.clone(), Part::Flow { dir: if down { Dir::Down } else { Dir::Across }, gap: 0., line_gap: 0., align: Align::Stretch, justify: Justify::Start, wrap: false });
        v.kids = kids;
        if !t.has("h") && down {
            v.style.h = Some(Len::Pt(280.));
        }
        // The handles run from line to line.
        for side in [0, 2] {
            v.style.paint.lines[side] = Some(Edge { weight: Weight::Section, ink: None });
        }
        v.on.size = true;
        self.hand(&id.clone(), move |ui, e| {
            if let Event::Size { x, y, w, h } = e {
                ui.boxed(&id, [*x, *y, *w, *h]);
            }
        });
        Some(v)
    }

    /// One pane: its name on a line over what's in it, which scrolls where the split is only so `tall`.
    fn pane(&mut self, p: &Rc<Node>, i: &In, tall: bool) -> View {
        let s = self.sizes();
        let id = self.id(p, i);
        // A line on either side of it, so what's in it keeps its own room.
        let inside = self.node(p, &In { lay: Lay::Down, flush: true, set: false, ..i.clone() });
        let label = if p.kind == "pane" { self.label(p, i) } else { String::new() };
        let mut kids = vec![];
        if !label.is_empty() {
            let y = self.room(s.heading.line);
            kids.push(self.words(format!("{id}.label"), label, s.heading, None).style(|st| (st.pad, st.keep) = ([y, s.inset, y, s.inset], true)).edge(2, Weight::Hair));
        }
        kids.extend(inside.map(|v| if tall { self.scrolled(&format!("{id}.scroll"), v, Axis::Down, false).style(|st| st.grow = 1.) } else { v }));
        View::down(format!("{id}.pane"), 0., kids)
    }

    fn split_sizes(&self, n: &Node, i: &In, panes: &[Rc<Node>]) -> Vec<f64> {
        let held: Vec<f64> = self.value(n, i).as_array().into_iter().flatten().filter_map(number).collect();
        if held.len() == panes.len() {
            return held;
        }
        // `size:30` is written as a style is.
        let size = |p: &Node| text(self.tokens(p, i).get("size")?).trim_matches(['[', ']']).trim_end_matches('%').parse().ok();
        let said: Vec<Option<f64>> = panes.iter().map(|p| size(p)).collect();
        let left = (100. - said.iter().flatten().sum::<f64>()).max(0.);
        let rest = said.iter().filter(|s| s.is_none()).count().max(1) as f64;
        said.into_iter().map(|s| s.unwrap_or(left / rest)).collect()
    }

    fn split_hand(&mut self, n: &Rc<Node>, i: &In, name: &str, k: usize, down: bool, (sizes, least, folds): (Vec<f64>, Vec<f64>, Vec<bool>)) {
        let (n, at, whole, name) = (n.clone(), i.at.clone(), self.id(n, i), name.to_string());
        let moved = {
            let (n, at) = (n.clone(), at.clone());
            move |ui: &mut Ui, from: &[f64], by: f64| {
                let both = from[k] + from[k + 1];
                let mut a = (from[k] + by).clamp(least[k].min(both), (both - least[k + 1]).max(least[k].min(both)));
                if folds[k] && from[k] + by < least[k] / 2. {
                    a = 0.;
                } else if folds[k + 1] && both - (from[k] + by) < least[k + 1] / 2. {
                    a = both;
                }
                let mut out = from.to_vec();
                (out[k], out[k + 1]) = (a, both - a);
                ui.put(&n, &at, Value::Array(out.iter().map(|v| num((v * 100.).round() / 100.)).collect()));
            }
        };
        self.hand(&name.clone(), move |ui, e| match e {
            Event::Drag { phase, dx, dy, .. } => {
                if *phase == Phase::Start {
                    ui.hold(&name).value = Value::Array(sizes.iter().map(|v| num(*v)).collect());
                }
                let from: Vec<f64> = ui.held(&name).value.as_array().into_iter().flatten().filter_map(number).collect();
                let whole = ui.held(&whole).size.map_or(300., |b| if down { b[3] } else { b[2] });
                if from.len() == sizes.len() && whole > 0. {
                    moved(ui, &from, f64::from(if down { *dy } else { *dx }) * 100. / f64::from(whole));
                }
                if *phase == Phase::End {
                    let value = ui.value(&n, &at).into_owned();
                    ui.fire(&n, &at, Press { value, ..Press::default() });
                }
            }
            Event::Key { key } => {
                let by = match key.as_str() {
                    "ArrowLeft" | "ArrowUp" => -5.,
                    "ArrowRight" | "ArrowDown" => 5.,
                    "Home" => -100.,
                    "End" => 100.,
                    _ => return,
                };
                moved(ui, &sizes, by);
            }
            _ => {}
        });
    }
}

/// Words that are only read: no name of what's under them, and nothing to press.
fn is_read(v: &View) -> bool {
    matches!(v.part, Part::Text(_)) && v.said.level.is_none() && !v.on.press
}

/// Whether it reads as a line of a list: words, what's along a line, or a few of those one under another.
fn is_line(v: &View) -> bool {
    match &v.part {
        Part::Text(_) => true,
        Part::Flow { dir, .. } => *dir == Dir::Across || v.kids.iter().all(is_line),
        Part::Swipe { .. } => v.kids.first().is_some_and(is_line),
        _ => false,
    }
}

/// Whether there's one of the house's lines down it, which wants a line's room across.
fn has_line(v: &View) -> bool {
    match &v.part {
        Part::Row(_) | Part::Pair { .. } | Part::Tick { .. } | Part::Entry { .. } => true,
        Part::Flow { dir: Dir::Across, .. } => v.style.min_h.is_some(),
        Part::Flow { dir: Dir::Down, .. } => v.kids.iter().any(has_line),
        _ => false,
    }
}

/// What of a view is on the line: a popup's and a menu's is what opens it.
fn shown(v: &View) -> &View {
    match v.part {
        Part::Popup { .. } | Part::Menu { .. } => v.kids.first().unwrap_or(v),
        _ => v,
    }
}

/// Whether there's a line along its top (`side` 0) or its foot (2): its own, or that of what it holds there.
fn edged(v: &View, side: usize) -> bool {
    let kid = if side == 0 { v.kids.first() } else { v.kids.last() };
    v.style.paint.lines[side].is_some() || matches!(v.part, Part::Flow { dir: Dir::Down, .. }) && v.style.pad[side] == 0. && kid.is_some_and(|k| edged(k, side))
}

/// A control after its label (`Cx::labelled`), whatever is said under both.
fn is_labelled(v: &View) -> bool {
    match v.kids.as_slice() {
        [label, _] if v.id.ends_with(".line") => label.id.ends_with(".label"),
        [line, ..] if v.id.ends_with(".told") => is_labelled(line),
        _ => false,
    }
}

/// A key of a glyph alone, flat: it's its own room.
fn flat(v: &View) -> bool {
    let v = shown(v);
    matches!(v.part, Part::Key { look: KeyLook::Flat, .. }) && matches!(v.kids.as_slice(), [one] if matches!(one.part, Part::Icon { .. }))
}

/// A part that's taller than a line's words, and wants room above and below on a line.
fn tall(v: &View) -> bool {
    matches!(shown(v).part, Part::Field(_) | Part::Select { .. } | Part::Segmented { .. } | Part::Slider { .. } | Part::When { .. } | Part::Wheel { .. } | Part::Flow { dir: Dir::Down, .. } | Part::Meter { .. } | Part::Chart(_))
}

/// A plate in a panel's column holds its whole name: one too long for the column has smaller letters.
fn plated(cell: &mut View, room: f32) {
    // Its capitals' widths, about, in shares of their size: sooner over than under.
    let of = |c: char| match c {
        'I' | ' ' | '.' | ',' | '\'' | '\u{2019}' => 0.21,
        'J' | 'T' | 'Z' => 0.35,
        'E' | 'F' | 'L' | '-' | '0'..='9' => 0.4,
        'M' | 'W' => 0.6,
        c if c < '\u{250}' => 0.45,
        _ => 1.,
    };
    for plate in &mut cell.kids {
        let room = room - plate.style.pad[1] - plate.style.pad[3];
        let [View { part: Part::Text(name), .. }] = plate.kids.as_mut_slice() else { continue };
        let wide = name.runs.iter().flat_map(|r| r.t.chars()).map(of).sum::<f32>() * name.size;
        if name.face == Face::Sign && wide > room && room > 0. {
            name.size *= room / wide;
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::made::Made;

    #[test]
    fn columns_as_written() {
        assert_eq!(tracks("3"), vec![Track::Share(1.); 3]);
        assert_eq!(tracks("[28fr_44fr_28fr]"), vec![Track::Share(28.), Track::Share(44.), Track::Share(28.)]);
        assert_eq!(tracks("[120px_1fr_auto]"), vec![Track::Wide(Len::Pt(120.)), Track::Share(1.), Track::Own]);
        assert_eq!(tracks("[repeat(7, 1fr)]").len(), 7);
    }

    fn gap(m: &mut Made, id: &str) -> f32 {
        match m.at(id).part {
            Part::Flow { gap, .. } => gap,
            p => panic!("not a column: {p:?}"),
        }
    }

    #[test]
    fn a_gap_counts_the_room_lines_have() {
        // Two lines' words are 8 apart already.
        let pads = |m: &mut Made| [m.at("n2"), m.at("n3")].map(|v| (v.style.pad[0], v.style.pad[2]));
        let mut m = Made::of("col gap:1\n  text \"a\"\n  text \"b\"\n");
        assert_eq!((gap(&mut m, "n1"), pads(&mut m)), (0., [(4., 4.), (4., 4.)]));
        // Under a step they're one thing's words: both give up as much, and only between them.
        let mut m = Made::of("col gap:0\n  text \"a\"\n  text \"b\"\n");
        assert_eq!((gap(&mut m, "n1"), pads(&mut m)), (0., [(4., 2.), (2., 4.)]));
        let mut m = Made::of("col gap:4\n  text \"a\"\n  text \"b\"\n");
        assert_eq!(gap(&mut m, "n1"), 8.);
        // A title over names and values: all there but a hair.
        let mut m = Made::of("col gap:4\n  title \"a\"\n  kv\n    item \"b\" \"c\"\n");
        assert_eq!(gap(&mut m, "n1"), 0.);
        // In a box of its own words have none, so it's all as written.
        let mut m = Made::of("col gap:1 pad:2\n  text \"a\"\n  text \"b\"\n");
        assert_eq!(gap(&mut m, "n1"), 4.);
        // A line between two is all that parts them, and a picture's edge is as good as an inset.
        let mut m = Made::of("col gap:3\n  card\n    text \"a\"\n  card\n    text \"b\"\n");
        assert_eq!(gap(&mut m, "n1"), 0.);
        let mut m = Made::of("col gap:3\n  image src:\"https://example.com/a.png\"\n  text \"b\"\n");
        assert_eq!(gap(&mut m, "n1"), 0.);
        // So it is when the line is of what a column holds.
        let mut m = Made::of("col gap:3\n  col\n    checkbox #a \"A\"\n  col\n    checkbox #b \"B\"\n");
        assert_eq!((gap(&mut m, "n1"), m.at("n4").style.margin[0]), (0., 0.));
    }

    #[test]
    fn a_phones_words_are_a_paragraphs_apart() {
        let pads = |jot: &str| {
            let mut m = Made::phone(jot, json!({}));
            (gap(&mut m, "n1"), [m.at("n2"), m.at("n3")].map(|v| (v.style.pad[0], v.style.pad[2])))
        };
        assert_eq!(pads("col\n  text \"a\"\n  text \"b\"\n"), (0., [(8., 4.), (4., 8.)]));
        assert_eq!(pads("col gap:0\n  text \"a\"\n  text \"b\"\n"), (0., [(8., 2.), (2., 8.)]));
        assert_eq!(pads("col gap:1\n  text \"a\"\n  text \"b\"\n"), (0., [(8., 2.), (2., 8.)]));
        assert_eq!(pads("col gap:3\n  text \"a\"\n  text \"b\"\n"), (0., [(8., 6.), (6., 8.)]));
        // A name of what's under it keeps its room, and so does what's pressed.
        assert_eq!(pads("col gap:1\n  title \"a\"\n  text \"b\"\n").1, [(12., 12.), (0., 8.)]);
        assert_eq!(pads("col\n  text \"a\" !go\n  text \"b\" !go\n").1, [(12., 12.), (12., 12.)]);
    }

    #[test]
    fn a_phones_list_is_a_line_each() {
        let people = json!({ "people": [{ "id": "a", "name": "Ada" }, { "id": "b", "name": "Bob" }] });
        let lined = |m: &mut Made| [m.at("n1/a/n2"), m.at("n1/b/n2")].map(|v| v.style.paint.lines[2].is_some());
        let row = "col @people\n  row\n    text ^name\n    text \"→\"\n";
        assert_eq!(lined(&mut Made::phone(row, people.clone())), [true, false], "a hairline between every two");
        assert_eq!(lined(&mut Made::with(row, people.clone())), [false, false]);
        let mut m = Made::phone("col @people\n  text ^name\n", people.clone());
        assert_eq!((lined(&mut m), m.at("n1/a/n2").style.pad[0]), ([true, false], 12.), "words alone are as tall as a line");
        let mut m = Made::phone("col @people gap:1\n  text ^name\n", people.clone());
        assert_eq!((lined(&mut m), gap(&mut m, "n1")), ([true, false], 0.), "close is what lines are");
        for set in ["gap:0", "gap:2"] {
            assert_eq!(lined(&mut Made::phone(&format!("col @people {set}\n  text ^name\n"), people.clone())), [false, false], "{set} says they're no lines");
        }
        // What has a line of its own, or stands as a region, gets none.
        assert_eq!(lined(&mut Made::phone("col @people\n  status ^name\n", people.clone())), [false, false]);
        assert_eq!(Made::phone("col @people\n  card ^name\n    text \"a\"\n", people).at("n1/a/n2").style.paint.lines[2].as_ref().map(|e| e.weight), Some(Weight::Strong));
    }

    #[test]
    fn a_phone_has_the_columns_theres_room_for() {
        let grid = |jot: &str| match Made::phone(jot, json!({})).at("n1").part {
            Part::Grid { most, least, ruled, .. } => (most, least, ruled),
            p => panic!("{p:?}"),
        };
        assert_eq!(grid("grid cols:3\n  stat \"a\" 1\n  stat \"b\" 2\n"), (3, 96., true));
        assert_eq!(grid("grid\n  col\n    status \"a\"\n  stat \"b\" 2\n"), (2, 200., true), "a line wants a line's room");
        assert!(matches!(Made::phone("grid cols:[2fr_1fr]\n  text \"a\"\n  text \"b\"\n", json!({})).at("n1").part, Part::Flow { .. }), "as written, they stay");
        assert!(matches!(Made::of("grid cols:3\n  stat \"a\" 1\n  stat \"b\" 2\n").at("n1").part, Part::Flow { .. }));
    }

    #[test]
    fn what_holds_it_all_is_as_wide_as_its_cell() {
        let wide = |m: &mut Made, id: &str| (m.at(id).style.w, m.at(id).style.max_w);
        assert_eq!(wide(&mut Made::of("card w:[380px]\n  text \"a\"\n"), "n1"), (None, None));
        assert_eq!(wide(&mut Made::of("data @a\n  ```json\n  [1]\n  ```\ncol w:[380px]\n  text \"a\"\n"), "n1"), (None, None));
        assert_eq!(wide(&mut Made::of("text \"b\"\ncol w:[380px]\n  text \"a\"\n"), "n2").0, Some(Len::Pt(380.)), "one of several is a part of it");
        let mut m = Made::of("col\n  section w:[380px]\n    text \"a\"\n  row maxw:[320px]\n    text \"b\"\n");
        assert_eq!((wide(&mut m, "n2"), wide(&mut m, "n4")), ((None, None), (None, Some(Len::Pt(320.)))));
        assert_eq!(wide(&mut Made::of("card w:[380px] #size +resizable\n  text \"a\"\n"), "n1").0, Some(Len::Pt(380.)), "a size that's the person's stays");
    }

    #[test]
    fn a_picture_that_isnt_as_wide_starts_where_words_do() {
        let left = |width: f32, jot: &str| Made::on(crate::env::Env { width: Some(width), ..Default::default() }, jot, json!({})).at("n2").style.margin[3];
        let jot = "col\n  image src:\"https://x/a.png\" w:[320px]\n";
        assert_eq!((left(400., jot), left(330., jot)), (8., 0.), "where there's room");
        assert_eq!(left(400., "col\n  image src:\"https://x/a.png\"\n"), 0.);
    }

    #[test]
    fn a_phones_column_of_words_is_as_wide_as_they_are_larger() {
        let jot = "row\n  caption \"9:00\" w:[66px]\n  text \"Call\" minw:[26px]\n  button \"Go\" w:[60px]\n";
        let of = |m: &mut Made| [m.at("n2").style.w, m.at("n3").style.min_w, m.at("n4").style.w];
        assert_eq!(of(&mut Made::of(jot)), [66., 26., 60.].map(|w| Some(Len::Pt(w))));
        assert_eq!(of(&mut Made::phone(jot, json!({}))), [72., 30., 60.].map(|w| Some(Len::Pt(w))));
    }

    #[test]
    fn where_gaps_differ_only_the_ones_that_need_it_get_more() {
        let mut m = Made::of("col gap:4\n  text \"a\"\n  text \"b\"\n  title \"c\"\n");
        assert_eq!(gap(&mut m, "n1"), 4.);
        let v = m.at("n1");
        assert_eq!(v.kids.iter().map(|k| k.style.margin[0]).collect::<Vec<_>>(), vec![0., 4., 0.]);
    }

    #[test]
    fn a_line_with_a_title_is_as_tall_as_one() {
        let mut m = Made::of("row\n  mark needs\n  title \"a\"\nrow\n  mark needs\n  text \"b\"\n");
        assert_eq!((m.at("n1").style.pad[0], m.at("n1").style.pad[2]), (8., 8.));
        assert_eq!(m.at("n4").style.pad[0], 0.);
    }

    #[test]
    fn a_line_is_never_less_than_one() {
        let mut m = Made::phone("row minh:8\n  text \"a\"\n", json!({}));
        assert_eq!(m.at("n1").style.min_h, Some(Len::Pt(44.)));
        let mut m = Made::of("row minh:8\n  text \"a\"\n");
        assert_eq!(m.at("n1").style.min_h, Some(Len::Pt(32.)));
    }

    #[test]
    fn a_width_is_never_wider_than_its_room() {
        let mut m = Made::of("col\n  col w:[420px]\n    text \"a\"\n  col w:[420px] maxw:[300px]\n    text \"b\"\n  col w:half\n    text \"c\"\n");
        let most = |m: &mut Made, id: &str| m.at(id).style.max_w;
        assert_eq!((m.at("n2").style.w, most(&mut m, "n2")), (Some(Len::Pt(420.)), Some(Len::Of { of: 1. })));
        assert_eq!(most(&mut m, "n4"), Some(Len::Pt(300.)));
        assert_eq!(most(&mut m, "n6"), None);
    }

    #[test]
    fn what_a_box_says_of_its_words_holds_in_it() {
        let mut m = Made::of("col mono tone:muted\n  text \"a\"\n  row\n    text \"b\"\n    button \"c\"\n");
        let v = m.at("n1");
        assert_eq!(v.style.paint.fg.as_deref(), Some(crate::env::Look::default().ink2.as_str()));
        let mut faces = vec![];
        crate::made::each(&v, &mut |v| {
            if let Part::Text(t) = &v.part {
                faces.push(t.face);
            }
        });
        assert_eq!(faces, [Face::Mono, Face::Mono, Face::Sans], "a key's words stay its own");
    }

    #[test]
    fn controls_with_labels_go_under_one_another_when_theres_no_room() {
        let wraps = |m: &mut Made| matches!(m.at("n1").part, Part::Flow { wrap: true, .. });
        assert!(wraps(&mut Made::of("row\n  select #a \"From\" x | y\n  select #b \"To\" x | y\n")));
        assert!(!wraps(&mut Made::of("row\n  select #a \"From\" x | y\n  button \"Go\"\n")));
        assert!(!wraps(&mut Made::of("row\n  text \"a\"\n  text \"b\"\n")));
        assert!(wraps(&mut Made::of("row\n  pick \"ASA\"\n  pick \"PLA\"\n")), "keys that say what's picked too");
    }

    #[test]
    fn a_split_names_its_panes_and_scrolls_them() {
        let mut m = Made::of("split h:[200px]\n  pane \"Files\" size:30\n    text \"a\"\n  pane\n    text \"b\"\n");
        let v = m.at("n1");
        assert!(v.style.paint.lines[0].is_some() && v.style.paint.lines[2].is_some());
        let shares: Vec<f32> = v.kids.iter().map(|k| k.style.grow).filter(|g| *g > 0.).collect();
        assert_eq!(shares.iter().map(|g| g.round()).collect::<Vec<_>>(), [30., 70.]);
        assert_eq!(crate::made::says(&m.at("n2.label")), "Files");
        assert!(m.there("n2.scroll") && m.there("n4.scroll") && !m.there("n4.label"));
        // As tall as what's in it, there's nothing to scroll.
        assert!(!Made::of("split\n  pane \"Files\"\n    text \"a\"\n  pane\n    text \"b\"\n").there("n2.scroll"));
    }

    #[test]
    fn a_panels_plate_holds_its_whole_name() {
        let size = |name: &str, width: f32| {
            let source = format!("grid cols:[28fr_44fr_28fr] gap:0\n  col\n    badge \"{name}\" w:[fit-content]\n    meter @cpu max:100 \"CPU\" segments:20\n  text \"Beside\"\n  text \"Far\"\n");
            let mut m = Made::on(crate::env::Env { width: Some(width), ..Default::default() }, &source, json!({ "cpu": 7 }));
            let Part::Text(t) = m.at("n3.t").part.clone() else { panic!("no name\n{}", m.outline()) };
            t.size
        };
        let near = |a: f32, b: f32| (a - b).abs() < 0.01;
        assert!(near(size("studio-macbook-air", 400.), 11.6) && near(size("studio-macbook-air", 260.), 11.6 * 0.65), "one that fits is as large as the names under it");
        let long = "a-build-machine-of-many-words-in-the-west";
        assert!(size(long, 400.) < 7. && size(long, 700.) > size(long, 400.), "{} {}", size(long, 400.), size(long, 700.));
    }
}
