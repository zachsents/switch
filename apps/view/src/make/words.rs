//! Words and pictures: text and headings, badges and glyphs, pictures and faces, links, pairs, a figure to
//! read, documents, and what an empty place says.

use jot_runtime::value::{text};

use super::*;
use crate::color;

/// A picture's address, rather than an emoji or a name.
fn address(s: &str) -> bool {
    ["https://", "http://", "data:", "/", "blob:"].iter().any(|p| s.starts_with(p))
}

/// Two letters for a name; an emoji or a letter or two as they are.
fn initials(s: &str) -> String {
    if s.chars().count() <= 2 {
        return s.into();
    }
    s.split_whitespace().filter_map(|w| w.chars().next()).take(2).flat_map(char::to_uppercase).collect()
}

/// A unit after a figure: a word stands off it ("40 mm"), a sign doesn't ("40%", "20°C").
pub(crate) fn spaced(unit: &str) -> String {
    if unit.starts_with(char::is_alphabetic) { format!(" {unit}") } else { unit.into() }
}

/// How much a diff's rows add and take away: words in prose, else lines. None when there are no rows.
fn changed(rows: &Value, prose: bool) -> (Option<f64>, Option<f64>) {
    let Some(rows) = rows.as_array().filter(|r| !r.is_empty()) else { return (None, None) };
    let words = |v: Option<&Value>| v.map_or(0, |v| text(v).split_whitespace().filter(|w| w.contains(char::is_alphanumeric)).count());
    let (mut added, mut removed) = (0, 0);
    for r in rows {
        let said = |k: &str| if prose { words(r.get(k)) } else { 1 };
        match r.get("k").and_then(Value::as_str) {
            Some("+") => added += said("t"),
            Some("-") => removed += said("t"),
            Some("~") if prose => {
                for run in r.get("p").and_then(Value::as_array).into_iter().flatten() {
                    match run.get(1).and_then(Value::as_f64) {
                        Some(by) if by > 0. => added += words(run.get(0)),
                        Some(by) if by < 0. => removed += words(run.get(0)),
                        _ => {}
                    }
                }
            }
            Some("~") => (added, removed) = (added + 1, removed + 1),
            _ => {}
        }
    }
    (Some(added as f64), Some(removed as f64))
}

impl Cx<'_> {
    /// What a node says, run by run: its string, else its value, else its `#id`'s, in its formats.
    pub fn runs(&self, n: &Node, i: &In, lists: bool) -> (Option<String>, Vec<Run>) {
        let Some(e) = n.text.as_ref().or(n.value.as_ref()) else {
            let v = self.shows(n, i);
            let or = self.said(n, "or", i);
            let words = if blank(&v) && !or.is_empty() { or } else { self.ui.store.shown(&v, &self.said(n, "fmt", i)) };
            return (None, vec![Run { t: words, ..Run::default() }]);
        };
        let line = self.ui.store.line(n, e, &i.at, lists);
        let runs = line.spans.into_iter().map(|s| Run { t: s.words, bold: s.mark.strong, italic: s.mark.em, strike: s.mark.gone, mark: s.mark.lit, code: s.mark.code, href: s.mark.href, ..Run::default() });
        (line.marker, runs.filter(|r| !r.t.is_empty()).collect())
    }

    /// Words in their own type, colors and side, as its style asks.
    pub fn lettered(&self, id: String, mut runs: Vec<Run>, t: &Tokens, base: Type, ink: Option<String>) -> View {
        let s = self.sizes();
        let kind = t.size(s).map_or(base, |z| z.weight(base.weight)).weight(t.weight().unwrap_or(base.weight));
        if t.has("strike") {
            runs.iter_mut().for_each(|r| r.strike = true);
        }
        let align = match t.said("align").as_str() {
            "center" => TextAlign::Center,
            "end" | "right" => TextAlign::End,
            _ if t.has("center") => TextAlign::Center,
            _ => TextAlign::Start,
        };
        let mut v = View::new(id, Part::Text(Text {
            runs,
            size: kind.size,
            line: kind.line,
            weight: kind.weight,
            ink: self.toned(t).or(ink),
            face: if t.has("mono") { Face::Mono } else { Face::Sans },
            align,
            lines: u16::from(t.has("truncate")),
            select: false,
        }));
        // Its ink is its words' own; `finish` paints the box.
        if t.has("fg") {
            v.style.paint.fg = None;
        }
        v
    }

    pub fn text(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let (marker, runs) = self.runs(n, i, true);
        if runs.is_empty() || runs.iter().all(|r| r.t.trim().is_empty()) {
            return None;
        }
        let id = self.id(n, i);
        let s = self.sizes();
        let kind = t.size(s).unwrap_or(s.body);
        let mut v = match marker {
            Some(m) => {
                let mut mark = self.words(format!("{id}.m"), m, kind, Some(&self.look.ink2)).style(|s| s.keep = true);
                mark.said.hidden = true;
                let words = self.lettered(format!("{id}.t"), runs, t, s.body, None).style(|s| s.grow = 1.);
                let mut line = View::across(id, 6., vec![mark, words]);
                if let Part::Flow { align, .. } = &mut line.part {
                    *align = Align::Start;
                }
                line
            }
            None => self.lettered(id, runs, t, s.body, None),
        };
        if i.alone()
            && !self.acts(n, i)
            && let Part::Text(t) = &mut v.part
        {
            t.select = true;
        }
        let mut v = self.inset(i, v, self.read_room(n, i, kind.line));
        self.pressable(n, i, &mut v);
        Some(v)
    }

    /// The room over and under words on a line of their own: what makes a line of them, or on a phone, when they're only
    /// read, a paragraph's.
    fn read_room(&self, n: &Node, i: &In, line: f32) -> f32 {
        if self.phone() && !self.acts(n, i) { 8. } else { self.room(line) }
    }

    /// What a card, or the widget, is about.
    pub fn title(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let (_, runs) = self.runs(n, i, false);
        if runs.iter().all(|r| r.t.trim().is_empty()) {
            return None;
        }
        let v = self.lettered(self.id(n, i), runs, t, self.sizes().title, None).said(|s| {
            s.role = Some(Role::Heading);
            s.level = Some(2);
        });
        let v = self.about(n, i, v);
        let mut v = self.inset(i, v, self.sizes().inset.min(12.));
        self.pressable(n, i, &mut v);
        Some(v)
    }

    /// The line about a title, under it.
    fn about(&self, n: &Node, i: &In, mut v: View) -> View {
        let sub = self.second(n, i);
        if sub.is_empty() {
            return v;
        }
        let id = std::mem::replace(&mut v.id, format!("{}.t", self.id(n, i)));
        let sub = self.words(format!("{id}.s"), sub, self.sizes().small, Some(&self.look.ink2));
        View::down(id, 0., vec![v, sub])
    }

    pub fn heading(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let (_, runs) = self.runs(n, i, false);
        if runs.iter().all(|r| r.t.trim().is_empty()) {
            return None;
        }
        let kind = self.sizes().heading;
        let v = self.lettered(self.id(n, i), runs, t, kind, None).said(|s| {
            s.role = Some(Role::Heading);
            s.level = Some(3);
        });
        let v = self.about(n, i, v);
        let mut v = self.inset(i, v, self.room(kind.line));
        self.pressable(n, i, &mut v);
        Some(v)
    }

    /// Supporting words: figures at a line's end or a time at its start; under a name, a size up; on a line of
    /// its own, what an empty place says.
    pub fn caption(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let (_, runs) = self.runs(n, i, false);
        if runs.iter().all(|r| r.t.trim().is_empty()) {
            return None;
        }
        let (s, l) = (self.sizes(), self.look());
        let (kind, ink) = match (i.alone(), i.lay) {
            (true, _) => (s.body, &l.ink3),
            (_, Lay::Line) => (s.figure, &l.ink2),
            _ => (s.small, &l.ink2),
        };
        let mut v = self.lettered(self.id(n, i), runs, t, kind, Some(ink.clone()));
        if i.lay == Lay::Line && !t.has("truncate") && !t.has("grow") {
            // A figure on a line is never cut: the words beside it are.
            v.style.keep = true;
            if let Part::Text(t) = &mut v.part {
                t.lines = 1;
            }
        }
        let mut v = self.inset(i, v, self.read_room(n, i, kind.line));
        self.pressable(n, i, &mut v);
        Some(v)
    }

    pub fn code(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let words = self.plain(n, i);
        if words.is_empty() {
            return None;
        }
        let mut v = self.lettered(self.id(n, i), vec![Run { t: words, code: true, ..Run::default() }], t, self.sizes().body, None);
        if let Part::Text(t) = &mut v.part {
            t.select = true;
        }
        Some(self.inset(i, v, self.room(self.sizes().body.line)))
    }

    /// A node's words with no marks read in them.
    pub fn plain(&self, n: &Node, i: &In) -> String {
        match n.text.as_ref().or(n.value.as_ref()) {
            Some(e) => self.ui.store.shown(&self.ui.store.eval(e, &i.at), &self.said(n, "fmt", i)),
            None if !n.options.is_empty() => n.options.join(" "),
            None => self.ui.store.shown(&self.shows(n, i), ""),
        }
    }

    pub fn kbd(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let words = self.plain(n, i);
        if words.is_empty() {
            return None;
        }
        let (s, l) = (self.sizes(), self.look());
        let id = self.id(n, i);
        let cap = View::down(id.clone(), 0., vec![self.words(format!("{id}.t"), words, s.figure, Some(&l.ink2))]).style(|s| {
            s.pad = [1., 5., 1., 5.];
            s.radius = 3.;
            s.keep = true;
            s.paint.lines = std::array::from_fn(|_| Some(Edge { weight: Weight::Section, ink: None }));
        });
        Some(self.placed(i, cap))
    }

    /// Something no wider than itself: at its line's start when it's down a column.
    pub fn placed(&self, i: &In, v: View) -> View {
        let s = self.sizes();
        v.style(|st| {
            if i.lay == Lay::Down && !i.set {
                st.align = Some(Align::Start);
            }
            if i.alone() {
                st.margin = [s.gap / 2., s.inset, s.gap / 2., s.inset];
            }
        })
    }

    /// A name on a plate, as the house marks its machines: white on black, or on its tone's lamp.
    pub fn badge(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let words = self.plain(n, i);
        let glyph = self.said(n, "icon", i);
        if words.is_empty() && glyph.is_empty() {
            return None;
        }
        let l = self.look();
        let tone = t.tone().filter(|t| *t != Tone::Neutral);
        let ground = tone.map_or_else(|| "#000000".to_string(), |t| t.lamp(&l));
        let ink = color::on(&ground);
        // Over gauges its letters are as large as their names are.
        let k = self.gauges.map_or(1., |k| k * 11.6 / 12.);
        let kind = Type { size: 12. * k, line: 12. * k, weight: 700 };
        let id = self.id(n, i);
        let mut kids = vec![];
        if !glyph.is_empty() {
            kids.push(self.glyph_at(format!("{id}.i"), &glyph, 11. * k, Some(&ink)));
        }
        if !words.is_empty() {
            let mut v = self.words(format!("{id}.t"), words.to_uppercase(), kind, Some(&ink)).said(|s| s.label = words);
            if let Part::Text(t) = &mut v.part {
                (t.face, t.lines) = (Face::Sign, 1);
            }
            kids.push(v);
        }
        let mut v = View::across(id, 4., kids).style(|s| {
            s.pad = [4. * k, 5. * k, 2. * k, 5. * k];
            s.paint.bg = Some(ground);
            s.keep = true;
        });
        self.pressable(n, i, &mut v);
        Some(self.placed(i, v))
    }

    pub fn icon(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let name = match n.value.as_ref().or(n.text.as_ref()) {
            Some(e) => text(&self.ui.store.eval(e, &i.at)).trim().to_string(),
            None => n.options.first().cloned().unwrap_or_else(|| ["name", "icon"].iter().map(|k| self.said(n, k, i)).find(|s| !s.is_empty()).unwrap_or_else(|| "sparkle".into())),
        };
        if name.is_empty() {
            return None;
        }
        let size = t.size(self.sizes()).map_or(self.sizes().glyph, |z| z.size + 1.);
        let id = self.id(n, i);
        let label = self.said(n, "label", i);
        // An emoji is its own glyph.
        let mut v = if name.is_ascii() {
            self.glyph_at(id, &name, size, self.toned(t).as_deref())
        } else {
            self.words(id, name, Type { size, line: size * 1.2, weight: 400 }, None).style(|s| s.keep = true).said(|s| s.hidden = true)
        };
        if !label.is_empty() {
            v.said = Said { role: Some(Role::Image), label, ..Said::default() };
        }
        self.pressable(n, i, &mut v);
        let y = self.room(size);
        Some(if i.alone() { self.placed(i, v).style(|s| (s.margin[0], s.margin[2]) = (y, y)) } else { self.placed(i, v) })
    }

    // ---------------------------------------------------------------- pictures

    pub fn picture(&self, id: String, src: String, fit: &str, alt: String) -> View {
        let fit = match fit {
            "contain" | "scale-down" => Fit::Contain,
            "fill" => Fit::Fill,
            _ => Fit::Cover,
        };
        View::new(id, Part::Image { src, fit, alt, turn: Turn::default() }).said(|s| s.role = Some(Role::Image))
    }

    pub fn image(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let src = ["src", "url"].iter().map(|k| self.said(n, k, i)).find(|s| !s.is_empty()).unwrap_or_else(|| n.value.as_ref().map(|e| text(&self.ui.store.eval(e, &i.at)).into_owned()).unwrap_or_default());
        if src.trim().is_empty() {
            if ["src", "url"].iter().all(|k| n.prop(k).is_none_or(|e| matches!(e, Expr::Lit(_)))) && n.value.is_none() {
                self.fault(n, "the image has no src: give it src:\"https://.../photo.jpg\"");
            }
            return None;
        }
        let alt = Some(self.said(n, "alt", i)).filter(|a| !a.is_empty()).unwrap_or_else(|| self.label(n, i));
        let fit = self.said(n, "fit", i);
        let mut v = self.picture(self.id(n, i), src, &fit, alt);
        if let Some(Len::Pt(h)) = t.len("h").filter(|_| matches!(fit.as_str(), "" | "contain" | "scale-down") && !["w", "aspect", "grow"].iter().any(|k| t.has(k))) {
            return Some(self.as_wide_as_it_is(n, i, v, h));
        }
        if i.lay == Lay::Line && !["w", "h", "grow"].iter().any(|k| t.has(k)) {
            v.style.w = Some(Len::Pt(if self.phone() { 64. } else { 48. }));
            v.style.aspect = Some(1.);
            v.style.keep = true;
        }
        self.pressable(n, i, &mut v);
        Some(v)
    }

    /// A picture only its height is said of: the whole of it, as wide as its own shape makes it, where words start.
    fn as_wide_as_it_is(&mut self, n: &Rc<Node>, i: &In, mut pic: View, h: f32) -> View {
        let id = std::mem::take(&mut pic.id);
        pic.id = format!("{id}.pic");
        // Square until it's here and its shape is known.
        let shape = self.ui.held(&pic.id).size.map_or(1., |b| b[2] / b[3].max(1.));
        if let Part::Image { fit, .. } = &mut pic.part {
            *fit = Fit::Contain;
        }
        (pic.style.w, pic.style.h, pic.style.max_w) = (Some(Len::Pt((h * shape).round())), Some(Len::Pt(h)), Some(Len::Of { of: 1. }));
        pic.on.size = true;
        let held = pic.id.clone();
        self.hand(&held.clone(), move |ui, e| {
            if let Event::Loaded { w, h } = e
                && ui.held(&held).size.is_none_or(|b| b[2] != *w || b[3] != *h)
            {
                ui.hold(&held).size = Some([0., 0., *w, *h]);
            }
        });
        let mut v = View::across(id, 0., vec![pic]);
        if i.alone() {
            let (x, y) = (self.sizes().inset, self.room(self.sizes().body.line));
            (v.style.pad, v.style.margin) = ([0., x, 0., x], [y, 0., y, 0.]);
        }
        self.pressable(n, i, &mut v);
        v
    }

    /// Someone's picture in a round frame, or their initials.
    fn face(&self, id: String, who: &str, size: f32) -> View {
        let l = &self.look;
        let mut v = if address(who) {
            self.picture(id, who.into(), "cover", String::new())
        } else {
            let k = Type { size: (size * 0.42).round(), line: size, weight: 500 };
            let mut words = self.words(format!("{id}.t"), initials(who), k, Some(&l.ink2));
            if let Part::Text(t) = &mut words.part {
                (t.align, t.lines) = (TextAlign::Center, 1);
            }
            View::down(id, 0., vec![words]).style(|s| s.paint.bg = Some(l.hover.clone()))
        };
        v.said = Said { hidden: true, ..Said::default() };
        v.style(|s| {
            (s.w, s.h) = (Some(Len::Pt(size)), Some(Len::Pt(size)));
            s.radius = size / 2.;
            s.clip = true;
            s.keep = true;
        })
    }

    fn face_size(&self, t: &Tokens) -> f32 {
        match t.said("size").as_str() {
            "xs" => 16.,
            "sm" => 20.,
            "lg" => 32.,
            "xl" => 40.,
            "2xl" => 56.,
            "3xl" => 72.,
            "4xl" => 96.,
            _ if self.phone() => 32.,
            _ => 24.,
        }
    }

    pub fn avatar(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let who = Some(text(&self.shows(n, i)).into_owned()).filter(|s| !s.is_empty()).or_else(|| Some(self.said(n, "src", i)).filter(|s| !s.is_empty())).or_else(|| n.options.first().cloned())?;
        let label = self.said(n, "label", i);
        let mut v = self.face(self.id(n, i), &who, self.face_size(t));
        if !label.is_empty() {
            v.said = Said { role: Some(Role::Image), label, ..Said::default() };
        }
        self.pressable(n, i, &mut v);
        Some(self.placed(i, v))
    }

    pub fn avatars(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let size = self.face_size(t);
        let who = |row: &Value| ["avatar", "photo", "image", "src", "name", "label", "title", "value"].iter().filter_map(|k| row.get(*k)).map(|v| text(v).into_owned()).find(|s| !s.is_empty()).unwrap_or_else(|| text(row).into_owned());
        let rows: Vec<Value> = match self.repeats(n, i) {
            Some(items) => items.iter().map(|it| self.ui.store.row(&it.at).clone()).collect(),
            None => self.value(n, i).as_array().cloned().unwrap_or_default(),
        };
        if rows.is_empty() {
            return None;
        }
        // Five at most unless it says, the last of them how many more there are.
        let most = self.num(n, "max", i).map_or(5, |m| (m as usize).max(1));
        let shown = if rows.len() > most { most - 1 } else { rows.len() };
        let names: Vec<String> = rows.iter().filter_map(|r| ["name", "label", "title"].iter().filter_map(|k| r.get(*k)).map(|v| text(v).into_owned()).next()).collect();
        let mut kids: Vec<View> = rows.iter().take(shown).enumerate().map(|(k, r)| self.face(format!("{id}.{k}"), &who(r), size)).collect();
        if rows.len() > shown {
            kids.push(self.face(format!("{id}.more"), &format!("+{}", rows.len() - shown), size));
        }
        // Each over the one before it, short of its letters.
        for v in kids.iter_mut().skip(1) {
            v.style.margin[3] = -size * 0.18;
        }
        let v = View::across(id, 0., kids).said(|s| {
            s.role = Some(Role::Group);
            s.label = names.join(", ");
        });
        Some(self.placed(i, v))
    }

    // ---------------------------------------------------------------- figures and lines

    /// A value as its element shows it: in its `fmt:`, between its `prefix:` and `suffix:` (or `unit:`).
    pub fn figured(&self, n: &Node, v: &Value, i: &In) -> String {
        if blank(v) {
            return self.said(n, "or", i);
        }
        let words = self.ui.store.shown(v, &self.said(n, "fmt", i));
        let unit = Some(self.said(n, "suffix", i)).filter(|s| !s.is_empty()).unwrap_or_else(|| spaced(&self.said(n, "unit", i)));
        format!("{}{words}{unit}", self.said(n, "prefix", i))
    }

    /// What it's written to show, the same way: each value in a string of them is in its `fmt:`.
    pub fn figure_of(&self, n: &Node, e: &Expr, i: &In) -> String {
        match self.ui.store.filled(n, e, &i.at) {
            Some(words) => format!("{}{words}{}", self.said(n, "prefix", i), self.said(n, "suffix", i)),
            None => self.figured(n, &self.ui.store.eval(e, &i.at), i),
        }
    }

    /// A name over a figure to read across a room.
    pub fn stat(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let (s, l) = (self.sizes(), self.look());
        let id = self.id(n, i);
        let label = self.label(n, i);
        let figure = n.sub().or(n.value.as_ref()).map(|e| self.figure_of(n, e, i)).unwrap_or_else(|| self.figured(n, &self.shows(&Node { text: None, ..Node::clone(n) }, i), i));
        let mut kids = vec![];
        if !label.is_empty() {
            kids.push(self.words(format!("{id}.l"), label, s.small, Some(&l.ink2)));
        }
        let mut line = vec![self.lettered(format!("{id}.v"), vec![Run { t: figure, ..Run::default() }], t, s.readout, None)];
        let delta = self.prop(n, "delta", i);
        if !blank(&delta) {
            let by = number(&delta).filter(|_| delta.is_number());
            let words = match by {
                Some(d) => format!("{}{}", if d > 0. { "+" } else { "" }, self.ui.store.shown(&delta, "")),
                None => text(&delta).into_owned(),
            };
            let tone = match by {
                Some(d) if d > 0. => Tone::Positive,
                Some(d) if d < 0. => Tone::Danger,
                Some(_) => Tone::Muted,
                None if words.starts_with(['-', '−']) => Tone::Danger,
                None => Tone::Positive,
            };
            line.push(self.words(format!("{id}.d"), words, s.small, Some(&tone.ink(&l))));
        }
        let mut figures = View::across(format!("{id}.f"), 6., line);
        if let Part::Flow { align, .. } = &mut figures.part {
            *align = Align::Baseline;
        }
        kids.push(figures);
        let mut v = self.inset(i, View::down(id, 2., kids), s.gap - 2.);
        self.pressable(n, i, &mut v);
        Some(v)
    }

    /// Words that open something, or whatever it holds, pressed as one.
    pub fn link(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let target = ["href", "url"].iter().map(|k| self.said(n, k, i)).find(|s| !s.is_empty()).or_else(|| n.value.as_ref().map(|e| text(&self.ui.store.eval(e, &i.at)).into_owned())).unwrap_or_default();
        let id = self.id(n, i);
        let opens = n.prop("open").is_some() || !n.events.is_empty();
        let mut v = if n.kids.is_empty() {
            let label = self.label(n, i);
            let words = if label.is_empty() { target.clone() } else { label };
            if words.is_empty() {
                return None;
            }
            let sub = self.second(n, i);
            // What only goes to a page is the client's to open (its address in the status bar, a middle click).
            let href = (!opens).then(|| jot_runtime::inline::safe(&target)).flatten();
            let plain = href.is_some();
            let kind = self.sizes().body;
            let mut v = self.lettered(if sub.is_empty() { id.clone() } else { format!("{id}.t") }, vec![Run { t: words, href, ..Run::default() }], t, kind, None);
            if !sub.is_empty() {
                let sub = self.words(format!("{id}.s"), sub, self.sizes().small, Some(&self.look.ink2));
                v = View::down(id.clone(), 0., vec![v, sub]);
            }
            let v = self.inset(i, v, self.room(kind.line));
            if plain {
                return Some(v);
            }
            v
        } else {
            let held = In { held: true, ..i.clone() };
            let kids = self.kids(n, &held);
            if kids.is_empty() {
                return None;
            }
            let label = self.label(n, i);
            View::down(id.clone(), t.space("gap").unwrap_or(0.), kids).said(|s| s.label = label)
        };
        v.on.press = !self.off(n, i);
        v.said.role = Some(Role::Link);
        let (n, at) = (n.clone(), i.at.clone());
        self.on_press(&id, move |ui| {
            if opens || n.prop("href").is_some() {
                press(ui, &n, &at);
            } else {
                ui.open(&target);
            }
        });
        Some(v)
    }

    /// A line: its glyph, its name, what's said of it, and what it holds at its end.
    pub fn item(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let (s, l) = (self.sizes(), self.look());
        let id = self.id(n, i);
        let (_, runs) = self.runs(n, i, false);
        let sub = n.sub().map(|e| self.figure_of(n, e, i)).unwrap_or_default();
        let glyph = self.said(n, "icon", i);
        let mut kids = vec![];
        if !glyph.is_empty() {
            kids.push(self.glyph(format!("{id}.i"), &glyph, Some(&l.ink2)));
        }
        let mut words = self.lettered(format!("{id}.t"), runs, t, s.body, None);
        if let Part::Text(t) = &mut words.part {
            t.lines = 1;
        }
        kids.push(if sub.is_empty() { words.style(|s| s.grow = 1.) } else { words });
        if !sub.is_empty() {
            let mut sub = self.words(format!("{id}.s"), sub, s.small, Some(&l.ink2)).style(|s| s.grow = 1.);
            if let Part::Text(t) = &mut sub.part {
                t.lines = 1;
            }
            kids.push(sub);
        }
        kids.extend(self.kids(n, &i.line()));
        let mut v = View::across(id, 8., kids).style(|st| {
            st.min_h = Some(Len::Pt(s.row));
            if i.alone() {
                st.pad = [0., s.inset, 0., s.inset];
            }
        });
        v.said.role = Some(Role::ListItem);
        self.pressable(n, i, &mut v);
        Some(v)
    }

    /// Names and their values, a line each.
    pub fn kv(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let rows: Vec<(Rc<Node>, In)> = match self.repeats(n, i) {
            Some(items) => items.iter().flat_map(|it| n.kids.iter().map(|k| (k.clone(), i.at(&it.at))).collect::<Vec<_>>()).collect(),
            None => n.kids.iter().map(|k| (k.clone(), i.clone())).collect(),
        };
        let mut kids = vec![];
        for (k, at) in &rows {
            if self.there(k, at) {
                kids.extend(if k.kind == "item" { self.pair(n, k, at) } else { self.node(k, at) });
            }
        }
        if kids.is_empty() {
            return None;
        }
        let v = View::down(self.id(n, i), 0., kids);
        Some(self.housed(i, v))
    }

    fn pair(&mut self, kv: &Rc<Node>, n: &Rc<Node>, i: &In) -> Option<View> {
        let id = self.id(n, i);
        let label = self.label(n, i);
        let alert = self.on(n, "alert", i);
        let given = n.sub().or(n.value.as_ref().filter(|_| n.text.is_some())).cloned().or_else(|| n.id.clone().map(Expr::Data));
        // Its formats are its own, else its table's.
        let own = |k: &str| if n.prop(k).is_some() { n.clone() } else { kv.clone() };
        let value = given.map(|e| {
            let v = self.ui.store.eval(&e, &i.at).into_owned();
            if blank(&v) {
                return self.said(&own("or"), "or", i);
            }
            let said = self.ui.store.filled(&own("fmt"), &e, &i.at).unwrap_or_else(|| self.ui.store.shown(&v, &self.said(&own("fmt"), "fmt", i)));
            format!("{}{said}{}", self.said(&own("prefix"), "prefix", i), self.said(&own("suffix"), "suffix", i))
        });
        let mut v = if n.kids.is_empty() {
            View::new(id, Part::Pair { label, value: value.unwrap_or_default(), alert })
        } else {
            // What it holds is its value.
            let s = self.sizes();
            let mut line = vec![];
            if alert {
                line.push(View::new(format!("{id}.a"), Part::Mark { mark: Mark::Warn, size: s.mark }));
            }
            line.push(self.words(format!("{id}.l"), label, s.body, None).style(|s| s.grow = 1.));
            line.extend(value.filter(|v| !v.is_empty()).map(|v| self.words(format!("{id}.v"), v, s.figure, Some(&self.look.ink3))));
            line.extend(self.kids(n, &i.line()));
            View::across(id, s.gap, line).style(|st| {
                st.min_h = Some(Len::Pt(s.row));
                st.pad = [2., s.inset, 2., s.inset];
            })
        };
        let t = self.tokens(n, i);
        self.pressable(n, i, &mut v);
        self.finish(n, i, &t, &mut v);
        Some(v)
    }

    /// One of the house's lines, which keeps its own room from the cell's edges: where it isn't against them,
    /// it reaches out so its words line up with the rest.
    pub fn housed(&self, i: &In, v: View) -> View {
        if i.flush {
            return v;
        }
        let x = self.sizes().inset;
        v.style(|s| (s.margin[1], s.margin[3]) = (s.margin[1] - x, s.margin[3] - x))
    }

    // ---------------------------------------------------------------- documents

    pub fn markdown(&mut self, n: &Rc<Node>, i: &In) -> Option<View> {
        let md = match &n.fence {
            Some(f) => f.source.clone(),
            None => text(&self.shows(n, i)).into_owned(),
        };
        let md = md.trim().to_string();
        if md.is_empty() {
            return None;
        }
        let page = self.ui.env.spot == Spot::Window && self.ui.meta().fills;
        let v = View::new(self.id(n, i), Part::Markdown { md });
        // As much room over it and under it as words of their own have.
        Some(if page { v.style(|s| s.pad = [16., 20., 16., 20.]) } else { self.inset(i, v, if self.phone() { 8. } else { 4. }) })
    }

    pub fn diff(&mut self, n: &Rc<Node>, i: &In) -> Option<View> {
        let rows = match (&n.bind, n.prop("rows").or(n.value.as_ref())) {
            (_, Some(e)) => self.ui.store.eval(e, &i.at).into_owned(),
            (Some(name), None) => self.ui.store.read(name).into_owned(),
            _ => Value::Null,
        };
        let rows = jot_runtime::store::clean(&rows);
        let prose = self.on(n, "prose", i);
        let (added, removed) = changed(&rows, prose);
        // "–" is a title that isn't there.
        let title = Some(self.label(n, i)).filter(|t| !t.is_empty() && t != "–").unwrap_or_else(|| self.said(n, "title", i));
        // What it's of is said before its lines come.
        if rows.as_array().is_none_or(Vec::is_empty) && title.is_empty() {
            return None;
        }
        Some(View::new(self.id(n, i), Part::Diff {
            title,
            before: self.said(n, "before", i),
            after: self.said(n, "after", i),
            added: self.num(n, "added", i).or(added),
            removed: self.num(n, "removed", i).or(removed),
            prose,
            rows,
        }))
    }

    /// What a place says while there's nothing in it.
    pub fn nothing(&mut self, n: &Rc<Node>, i: &In, _: &Tokens) -> Option<View> {
        let (s, l) = (self.sizes(), self.look());
        let id = self.id(n, i);
        let (title, sub, glyph) = (self.label(n, i), self.second(n, i), self.said(n, "icon", i));
        let mut words = vec![];
        if !title.is_empty() {
            words.push(self.words(format!("{id}.t"), title, s.body, Some(&l.ink3)));
        }
        if !sub.is_empty() {
            words.push(self.words(format!("{id}.s"), sub, s.small, Some(&l.ink3)));
        }
        let keys = self.kids(n, &i.line());
        if words.is_empty() && keys.is_empty() {
            return None;
        }
        let words = View::down(format!("{id}.w"), 2., words).style(|s| s.grow = 1.);
        let mut line = vec![];
        if !glyph.is_empty() {
            line.push(self.glyph(format!("{id}.i"), &glyph, Some(&l.ink3)));
        }
        line.push(words);
        line.extend(keys);
        Some(self.inset(i, View::across(id, s.gap, line), self.room(s.body.line)))
    }

    /// A part this engine doesn't know: what it says, and what it holds.
    pub fn unknown(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.fault(n, format!("there's no component called \"{}\"", n.kind));
        if n.kids.is_empty() { self.text(n, i, t) } else { self.col(n, i, t) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::env::Env;
    use crate::made::Made;

    #[test]
    fn a_picture_told_its_height_is_as_wide_as_it_is() {
        let mut m = Made::of("col\n  image src:\"https://example.com/a.png\" h:[80px] alt:\"A\"\n  image src:\"https://example.com/b.png\" h:[80px] fit:cover\n  row\n    image src:\"https://example.com/c.png\" h:[32px]\n");
        let wide = |m: &mut Made, id: &str| m.at(id).style.w;
        assert_eq!(wide(&mut m, "n2.pic"), Some(Len::Pt(80.)), "square until its shape is known");
        m.send("n2.pic", Event::Loaded { w: 300., h: 200. });
        assert_eq!(wide(&mut m, "n2.pic"), Some(Len::Pt(120.)));
        assert!(matches!(m.at("n2.pic").part, Part::Image { fit: Fit::Contain, .. }), "all of it");
        assert!(matches!(m.at("n3").part, Part::Image { fit: Fit::Cover, .. }) && wide(&mut m, "n3").is_none(), "cut to the widget's width when it's told to cover");
        m.send("n5.pic", Event::Loaded { w: 64., h: 32. });
        assert_eq!(wide(&mut m, "n5.pic"), Some(Len::Pt(64.)));
    }

    #[test]
    fn units_and_faces() {
        assert_eq!(spaced("mm"), " mm");
        assert_eq!(spaced("%"), "%");
        assert_eq!(spaced("°C"), "°C");
        assert_eq!(initials("Ada Lovelace King"), "AL");
        assert_eq!(initials("🎉"), "🎉");
        assert!(address("/blobs/x") && !address("Ada"));
    }

    #[test]
    fn a_few_faces_and_how_many_more() {
        let faces = |source: &str, count: usize| {
            let who: Vec<Value> = (0..count).map(|k| serde_json::json!({ "name": format!("{k}") })).collect();
            Made::with(source, serde_json::json!({ "who": who })).words().replace('\n', " ")
        };
        assert_eq!(faces("avatars @who\n", 5), "0 1 2 3 4");
        assert_eq!(faces("avatars @who\n", 7), "0 1 2 3 +3");
        assert_eq!(faces("avatars @who max:3\n", 7), "0 1 +5");
    }

    #[test]
    fn a_line_with_an_id_and_no_value_shows_what_the_id_holds() {
        let mut m = Made::with("kv\n  item \"Borrowed\" #loan fmt:usd\n  item \"Rate\" \"6%\" #rate\n", serde_json::json!({ "loan": 512000 }));
        let values: Vec<String> = m.view().kids.iter().filter_map(|k| if let Part::Pair { value, .. } = &k.part { Some(value.clone()) } else { None }).collect();
        assert_eq!(values, ["$512,000", "6%"]);
    }

    #[test]
    fn a_badge_grows_only_with_a_panels_gauges() {
        let size = |source: &str, id: &str, width: f32| {
            let mut m = Made::on(Env { width: Some(width), ..Env::default() }, source, serde_json::json!({ "cpu": 7 }));
            let Part::Text(t) = m.at(id).part.clone() else { panic!("no words\n{}", m.outline()) };
            t.size
        };
        let plain = "row\n  heading \"Order spools\" grow\n  badge \"2 picked\" tone:accent\n";
        assert_eq!([260., 700.].map(|w| size(plain, "n3.t", w)), [12., 12.]);
        let panel = "grid 2\n  col\n    badge \"Box\"\n    meter @cpu max:100 \"CPU\" segments:20 fmt:int suffix:%\n  text \"Beside\"\n";
        assert!(size(panel, "n3.t", 700.) > size(panel, "n3.t", 400.), "a machine's plate grows with its gauges");
        // So does the room round them and between them, and only there.
        let room = |source: &str, width: f32| {
            let mut m = Made::on(Env { width: Some(width), ..Env::default() }, source, serde_json::json!({ "cpu": 7 }));
            let gap = |v: &View| if let Part::Flow { gap, .. } = v.part { gap } else { panic!("{:?}", v.part) };
            (m.at("n1").style.pad, gap(&m.at("n2")))
        };
        let gauged = "grid cols:2 gap:0\n  col gap:2.5\n    meter @cpu max:100 \"CPU\" segments:20 fmt:int suffix:%\n    text \"Under\"\n  text \"Beside\"\n";
        assert_eq!(room(gauged, 400.), ([10.4, 12., 10.4, 12.], 10.));
        assert_eq!(room(gauged, 500.), ([13., 15., 13., 15.], 12.5));
        let counted = gauged.replace(" segments:20", "");
        assert_eq!(room(&counted, 400.), room(&counted, 500.));
        let mut m = Made::with(gauged, serde_json::json!({ "cpu": 7 }));
        let Part::Text(figure) = m.at("n3.f").part.clone() else { panic!("no figure\n{}", m.outline()) };
        assert_eq!(figure.runs.iter().map(|r| r.t.as_str()).collect::<String>(), "7\u{2009}%", "every unit stands a little off its figure");
    }

    #[test]
    fn a_diff_counts_what_it_changes() {
        let count = |source: &str, rows: Value| {
            let mut m = Made::with(source, serde_json::json!({ "rows": rows }));
            let v = m.view();
            let found = crate::made::find(&v, &|v| matches!(v.part, Part::Diff { .. })).map(|v| v.part.clone());
            let Some(Part::Diff { added, removed, .. }) = found else { panic!("no diff\n{}", m.outline()) };
            (added, removed)
        };
        let lines = serde_json::json!([{ "k": "=", "t": "one" }, { "k": "-", "t": "two words" }, { "k": "+", "t": "three" }, { "k": "+", "t": "four" }, { "k": "~", "p": [["a", 0], ["b", 1]] }]);
        assert_eq!(count("diff @rows \"a.rs\"\n", lines.clone()), (Some(3.), Some(2.)));
        assert_eq!(count("diff @rows \"a.rs\" added:9\n", lines), (Some(9.), Some(2.)), "said, it's as it's said");
        // Prose is counted by its words, and marks aren't any.
        let prose = serde_json::json!([{ "k": "-", "t": "gone for good" }, { "k": "~", "p": [["It was ", 0], ["very fine", -1], ["good –", 1], [".", 0]] }]);
        assert_eq!(count("diff @rows \"Letter\" prose\n", prose), (Some(1.), Some(5.)));
    }
}
