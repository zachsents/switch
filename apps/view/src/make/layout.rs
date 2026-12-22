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
            let head = self.words(format!("{}.label", self.id(n, i)), label, self.sizes().heading, None);
            kids.insert(0, self.inset(&inner, head, self.room(self.sizes().heading.line)));
        }
        // Words stacked on a line sit close; down the widget they're lines, and need no more room.
        let gap = t.space("gap").unwrap_or(if i.lay == Lay::Line { 4. } else { 0. });
        let align = t.align().or(t.has("center").then_some(Align::Center)).unwrap_or_default();
        let mut v = View::new(self.id(n, i), Part::Flow { dir: Dir::Down, gap, line_gap: 0., align, justify: t.justify().unwrap_or_default(), wrap: false });
        v.kids = kids;
        if n.kind == "list" {
            v.said.role = Some(Role::List);
            v.said.label = self.said(n, "label", i);
        }
        self.pressable(n, i, &mut v);
        Some(v)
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
        let mut v = View::new(self.id(n, i), Part::Flow { dir: Dir::Across, gap: 0., line_gap: 0., align: across(t), justify: along(t), wrap: t.has("wrap") });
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
        let gap = t.space("gap").unwrap_or(if led { s.inset } else { s.gap });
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
        let taller = v.kids.iter().any(tall);
        let y = if led || !taller { 0. } else { s.gap / 2. };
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
        let gap = t.space("gap").unwrap_or(if i.over { if self.phone() { 4. } else { 0. } } else { 6. });
        if i.over {
            // A picture's band: cells at their own width, none too narrow to press.
            for k in &mut kids {
                k.style.min_w = k.style.min_w.or(Some(Len::Pt(if self.phone() { 72. } else { 46. })));
                k.style.keep = true;
            }
        }
        let mut v = View::new(self.id(n, i), Part::Flow { dir: Dir::Across, gap, line_gap: if i.over { 0. } else { gap }, align: across(t), justify: along(t), wrap: true });
        v.kids = kids;
        if i.over {
            let x = if self.phone() { 4. } else { 6. };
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
        let gap = if ruled { 0. } else { t.space("gap").unwrap_or(0.) };
        let inner = In { lay: Lay::Down, flush: i.alone() && ruled && !boxed(t), ..i.clone() };
        let kids = self.kids(n, &inner);
        if kids.is_empty() && !sized(t) {
            return None;
        }
        let id = self.id(n, i);
        let least = self.num(n, "min", i).filter(|m| *m > 0.);
        let cols = t.get("cols").map(|v| tracks(&text(v))).filter(|t| !t.is_empty());
        let fits = least.is_some() || self.on(n, "divided", i);
        let mut v = if fits {
            let most = cols.map_or(6, |c| c.len());
            let mut v = View::new(id, Part::Grid { most: most as u32, least: least.unwrap_or(200.) as f32, gap, ruled });
            v.kids = kids;
            v
        } else {
            let mut cols = cols.unwrap_or_else(|| vec![Track::Share(1.); 2]);
            // No more columns than cells, when the columns are only counted.
            if cols.iter().all(|c| *c == Track::Share(1.)) {
                cols.truncate(kids.len().max(1));
            }
            self.table_of(&id, kids, &cols, gap, ruled)
        };
        if i.alone() && !ruled {
            let s = self.sizes();
            v.style.pad = [s.gap - 2., s.inset, s.gap - 2., s.inset];
        }
        self.pressable(n, i, &mut v);
        Some(v)
    }

    /// Cells in columns as written, row after row; the last row keeps its columns.
    fn table_of(&self, id: &str, kids: Vec<View>, cols: &[Track], gap: f32, ruled: bool) -> View {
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
                            cell.style.paint.lines[1] = Some(Edge { weight: Weight::Strong, ink: None });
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
            self.ruled(&mut lines, Weight::Strong);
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
        let (title, sub) = (self.label(n, i), n.sub().map(|e| text(&self.ui.store.eval(e, &i.at)).into_owned()).unwrap_or_default());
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
        let gap = t.space("gap").unwrap_or(if inner.flush { 0. } else { s.gap - 2. });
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
        Some(View::down(id, t.space("gap").unwrap_or(0.), kids).said(|s| s.role = Some(Role::Group)))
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
        let kids = self.kids(n, &inner);
        if kids.is_empty() && !sized(t) {
            return None;
        }
        let id = self.id(n, i);
        let gap = t.space("gap").unwrap_or(0.);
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
        let mut kids = vec![];
        for (k, p) in panes.iter().enumerate() {
            let inner = i.boxed();
            let mut pane = self.node(p, &inner).unwrap_or_else(|| View::down(self.id(p, i), 0., vec![]));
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
        v.on.size = true;
        self.hand(&id.clone(), move |ui, e| {
            if let Event::Size { x, y, w, h } = e {
                ui.boxed(&id, [*x, *y, *w, *h]);
            }
        });
        Some(v)
    }

    fn split_sizes(&self, n: &Node, i: &In, panes: &[Rc<Node>]) -> Vec<f64> {
        let held: Vec<f64> = self.value(n, i).as_array().into_iter().flatten().filter_map(number).collect();
        if held.len() == panes.len() {
            return held;
        }
        let said: Vec<Option<f64>> = panes.iter().map(|p| self.num(p, "size", i)).collect();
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

/// What of a view is on the line: a popup's and a menu's is what opens it.
fn shown(v: &View) -> &View {
    match v.part {
        Part::Popup { .. } | Part::Menu { .. } => v.kids.first().unwrap_or(v),
        _ => v,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn columns_as_written() {
        assert_eq!(tracks("3"), vec![Track::Share(1.); 3]);
        assert_eq!(tracks("[28fr_44fr_28fr]"), vec![Track::Share(28.), Track::Share(44.), Track::Share(28.)]);
        assert_eq!(tracks("[120px_1fr_auto]"), vec![Track::Wide(Len::Pt(120.)), Track::Share(1.), Track::Own]);
        assert_eq!(tracks("[repeat(7, 1fr)]").len(), 7);
    }
}
