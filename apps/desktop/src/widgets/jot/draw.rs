//! Drawing a view: its box (`lay`), what's in it by its part, then what it answers to (`on.rs`). Every
//! length is in points at the standard text size, so all are on the rem; the house's lines are pixels,
//! as they are everywhere in the app.

use std::rc::Rc;

use gpui::{AnyElement, App, Div, ElementId, FontStyle, FontWeight, Hsla, InteractiveElement, IntoElement, ObjectFit, ParentElement, SharedString, Stateful, StatefulInteractiveElement, Styled, StyledImage, StyledText, StrikethroughStyle, TextRun, UnderlineStyle, WeakEntity, Window, canvas, div, img, prelude::*, px, relative, svg};
use switch_ui::kit;
use switch_ui::look::{Look, MONO, SANS, SIGN, tabular, u};
use switch_ui::marks;
use switch_view::env::Spot;
use switch_view::event::Event;
use switch_view::view::*;

use super::holder::{Holder, Shared};
use super::{fields, html, on, opens, paint, parts, shader};
use crate::widgets::at::At;
use crate::widgets::host::Source;
use crate::widgets::media::{WebPictures, safe_url};

/// How deep widgets nest in widgets.
pub const DEEPEST: u8 = 4;

/// What a view is drawn with: the widget it's in, and what its parents say of it.
#[derive(Clone)]
pub struct Pen {
    pub me: WeakEntity<Holder>,
    pub shared: Rc<Shared>,
    /// Its zoom is how many pixels a point of the widget's is.
    pub look: Look,
    /// The text size chosen in the app, which its charts and galleries are drawn at.
    pub text: f32,
    /// The ink of words that have none of their own.
    pub ink: Hsla,
    pub key: SharedString,
    pub app: SharedString,
    pub source: Rc<Source>,
    pub spot: Spot,
    pub depth: u8,
    /// The widget's room across, px, once it's known.
    pub width: Option<f32>,
    /// The view that hears Escape and a press outside.
    pub top: Option<SharedString>,
    pub still: bool,
    /// Which way its parent lays it.
    pub dir: Dir,
    /// How far down it stands for its words to be on the line its neighbours' are on.
    pub sunk: f32,
    /// The list it's an item of, when that's sorted by hand or picked from with a rectangle.
    pub list: Option<(SharedString, Axis, SharedString)>,
    /// The list, when it's one sorted by hand.
    pub sorted: Option<SharedString>,
    /// A group whose pointer changes its glyphs' ink, and to what.
    pub lit: Option<(SharedString, Hsla)>,
    /// Said by what holds it: it says nothing itself.
    pub hushed: bool,
    /// A copy that follows the pointer: it answers to nothing.
    pub ghost: bool,
}

/// A color as the view writes it.
pub fn color(c: &str) -> Option<Hsla> {
    gpui::Rgba::try_from(c).ok().map(Hsla::from)
}

/// Its RRGGBB, as the house's swatches take one.
pub fn rrggbb(c: &str) -> String {
    c.trim_start_matches('#').chars().take(6).collect::<String>().to_uppercase()
}

impl Pen {
    pub fn bare(key: &str, l: Look) -> Pen {
        Pen {
            me: WeakEntity::new_invalid(),
            shared: Rc::default(),
            look: l,
            text: l.zoom,
            ink: l.ink,
            key: key.to_string().into(),
            app: "".into(),
            source: Rc::new(Source { app: String::new(), name: String::new(), input: None, placement: None }),
            spot: Spot::Chat,
            depth: 0,
            width: None,
            top: None,
            still: false,
            dir: Dir::Down,
            sunk: 0.,
            list: None,
            sorted: None,
            lit: None,
            hushed: false,
            ghost: false,
        }
    }

    /// Where a view's own drawing keeps what it keeps between frames.
    pub fn at(&self, id: &str) -> At {
        At::new(format!("jot:{}{}:{id}", self.key, if self.ghost { "~" } else { "" }), Look { ink: self.ink, zoom: self.text, ..self.look })
    }

    pub fn id(&self, id: &str, tag: &str) -> ElementId {
        self.at(id).id(tag)
    }

    pub fn ink_of(&self, c: &Option<String>) -> Option<Hsla> {
        c.as_deref().and_then(color)
    }

    /// Tells the widget something happened.
    pub fn send(&self, id: &str, e: Event, cx: &mut App) {
        if !self.ghost {
            self.me.update(cx, |h, cx| h.event(id, e, cx)).ok();
        }
    }
}

/// A length on the rem, or a share of the parent's.
pub fn len(l: Len) -> gpui::DefiniteLength {
    match l {
        Len::Pt(p) => u(p).into(),
        Len::Of { of } => relative(of),
    }
}

/// A house line's width and color.
pub fn weight(w: Weight, l: &Look) -> (f32, Hsla) {
    match w {
        Weight::Hair => (l.w2, l.line2),
        Weight::Section => (l.w_section, l.line_section),
        Weight::Strong => (l.w1, l.line1),
    }
}

fn aligned(a: Align) -> gpui::AlignItems {
    match a {
        Align::Stretch => gpui::AlignItems::Stretch,
        Align::Start => gpui::AlignItems::FlexStart,
        Align::Center => gpui::AlignItems::Center,
        Align::End => gpui::AlignItems::FlexEnd,
        Align::Baseline => gpui::AlignItems::Baseline,
    }
}

/// A view's size, place and paint, on its box.
pub fn lay<D: Styled + ParentElement + InteractiveElement>(mut d: D, v: &View, p: &Pen) -> D {
    let s = &v.style;
    let l = &p.look;
    // What's placed in it is by its own box; its own place, if it has one, is set over this.
    d = d.relative();
    if let Some(w) = s.w {
        d.style().size.width = Some(len(w).into());
    }
    if let Some(h) = s.h {
        d.style().size.height = Some(len(h).into());
    }
    if let Some(w) = s.min_w {
        d.style().min_size.width = Some(len(w).into());
    }
    if let Some(w) = s.max_w {
        d.style().max_size.width = Some(len(w).into());
    }
    if let Some(h) = s.min_h {
        d.style().min_size.height = Some(len(h).into());
    }
    if let Some(h) = s.max_h {
        d.style().max_size.height = Some(len(h).into());
    }
    if s.grow > 0. {
        d.style().flex_grow = Some(s.grow);
        d.style().flex_shrink = Some(1.);
        d.style().flex_basis = Some(relative(0.).into());
    } else if s.keep {
        d.style().flex_shrink = Some(0.);
    }
    // Across, what doesn't keep gives way: its words shorten or wrap. Down, a scroll or a clipped box
    // gives way by itself.
    if p.dir == Dir::Across && !s.keep && s.min_w.is_none() {
        d = d.min_w_0();
    }
    if let Some(a) = s.align {
        d.style().align_self = Some(aligned(a));
    }
    if let Some(a) = s.aspect {
        d.style().aspect_ratio = Some(a);
        // Its height follows the width it's held to, not the one it asked for.
        if let (Some(Len::Pt(w)), None) = (s.max_w, s.max_h) {
            d.style().max_size.height = Some(len(Len::Pt(w / a)).into());
        }
    }
    let [t, r, b, le] = s.pad;
    if t != 0. {
        d = d.pt(u(t));
    }
    if r != 0. {
        d = d.pr(u(r));
    }
    if b != 0. {
        d = d.pb(u(b));
    }
    if le != 0. {
        d = d.pl(u(le));
    }
    let [t, r, b, le] = s.margin;
    if t + p.sunk != 0. {
        d = d.mt(u(t + p.sunk));
    }
    if r != 0. {
        d = d.mr(u(r));
    }
    if b != 0. {
        d = d.mb(u(b));
    }
    if le != 0. {
        d = d.ml(u(le));
    }
    if let Some(at) = &s.place {
        d = placed(d, at);
    }
    if s.radius > 0. {
        d = d.rounded(u(s.radius));
    }
    if s.clip {
        d = d.overflow_hidden();
    }
    painted(d, &s.paint, l)
}

/// Over its parent's box, out of its line.
pub fn placed<D: Styled>(d: D, at: &Place) -> D {
    let mut d = d.absolute();
    let i = &mut d.style().inset;
    i.top = at.top.map(|x| len(x).into());
    i.right = at.right.map(|x| len(x).into());
    i.bottom = at.bottom.map(|x| len(x).into());
    i.left = at.left.map(|x| len(x).into());
    d
}

fn painted<D: Styled + ParentElement>(mut d: D, s: &Paint, l: &Look) -> D {
    if let Some(c) = s.bg.as_deref().and_then(color) {
        d = d.bg(c);
    }
    if let Some(c) = s.fg.as_deref().and_then(color) {
        d = d.text_color(c);
    }
    if let Some(o) = s.opacity {
        d = d.opacity(o);
    }
    let lines: Vec<Option<(f32, Hsla)>> = s.lines.iter().map(|e| e.as_ref().map(|e| { let (w, c) = weight(e.weight, l); (w, e.ink.as_deref().and_then(color).unwrap_or(c)) })).collect();
    let Some(first) = lines.iter().flatten().next().map(|(_, c)| *c) else { return d };
    let w = &mut d.style().border_widths;
    for (side, line) in [&mut w.top, &mut w.right, &mut w.bottom, &mut w.left].into_iter().zip(&lines) {
        if let Some((n, _)) = line {
            *side = Some(px(*n).into());
        }
    }
    d = d.border_color(first);
    // gpui paints a box's edges in one color: an edge in another is a strip over its own.
    for (i, line) in lines.iter().enumerate() {
        let Some((n, c)) = line.filter(|(_, c)| *c != first) else { continue };
        let strip = div().absolute().bg(c);
        d = d.child(match i {
            0 => strip.top(px(-n)).left_0().right_0().h(px(n)),
            1 => strip.right(px(-n)).top_0().bottom_0().w(px(n)),
            2 => strip.bottom(px(-n)).left_0().right_0().h(px(n)),
            _ => strip.left(px(-n)).top_0().bottom_0().w(px(n)),
        });
    }
    d
}

/// A paint that holds while something's so (under the pointer, held down, focused).
pub fn restyled(mut s: gpui::StyleRefinement, p: &Paint) -> gpui::StyleRefinement {
    if let Some(c) = p.bg.as_deref().and_then(color) {
        s = s.bg(c);
    }
    if let Some(c) = p.fg.as_deref().and_then(color) {
        s = s.text_color(c);
    }
    if let Some(o) = p.opacity {
        s = s.opacity(o);
    }
    if let Some(c) = p.lines.iter().flatten().find_map(|e| e.ink.as_deref().and_then(color)) {
        s = s.border_color(c);
    }
    s
}

/// A view, whole.
pub fn view(v: &View, p: &Pen, window: &mut Window, cx: &mut App) -> AnyElement {
    let mut inner = p.clone();
    if let Some(c) = p.ink_of(&v.style.paint.fg) {
        inner.ink = c;
    }
    inner.hushed |= v.said.hidden;
    inner.sunk = 0.;
    if let Some(c) = v.style.hover.as_ref().and_then(|h| h.fg.as_deref()).and_then(color) {
        inner.lit = Some((p.at(&v.id).tag("lit"), c));
    }
    inner.list = None;
    inner.sorted = v.on.sort.is_some().then(|| v.id.clone().into());
    if v.on.sort.is_some() || v.on.lasso {
        let (axis, group) = v.on.sort.as_ref().map(|s| (s.axis, s.group.clone())).unwrap_or((Axis::Both, String::new()));
        inner.list = Some((v.id.clone().into(), axis, group.into()));
    }
    let new = || div().id(p.id(&v.id, "box"));
    let d: Stateful<Div> = match &v.part {
        Part::Flow { dir, gap, line_gap, align, justify, wrap } => {
            inner.dir = *dir;
            let level = *dir == Dir::Across && *align == Align::Baseline;
            let kids = if level { leveled(&v.kids, &inner, window, cx) } else { kids(&v.kids, &inner, window, cx) };
            let mut d = lay(new(), v, p).flex();
            d.style().align_items = Some(if level { gpui::AlignItems::FlexStart } else { aligned(*align) });
            d = match dir {
                Dir::Down => d.flex_col().gap_y(u(*gap)).gap_x(u(*line_gap)),
                Dir::Across => d.flex_row().gap_x(u(*gap)).gap_y(u(*line_gap)),
            };
            d = match justify {
                Justify::Start => d.justify_start(),
                Justify::Center => d.justify_center(),
                Justify::End => d.justify_end(),
                Justify::Between => d.justify_between(),
                Justify::Around => d.justify_around(),
                Justify::Evenly => d.justify_evenly(),
            };
            d.when(*wrap, |d| d.flex_wrap()).children(kids)
        }
        Part::Grid { most, least, gap, ruled } => {
            inner.dir = Dir::Down;
            let (views, pen) = (&v.kids, &inner);
            let grid = crate::widgets::house::layout::Cells { n: views.len(), most: (*most).max(1) as usize, least: least * p.text, gap: gap * p.look.zoom, ruled: *ruled, known: p.width, one: p.spot == Spot::Column };
            let drawn = crate::widgets::house::layout::cells(grid, &p.at(&v.id), |i, room, window, cx| {
                let mut pen = pen.clone();
                pen.width = room.or(pen.width);
                view(&views[i], &pen, window, cx)
            }, window, cx);
            lay(new(), v, p).child(drawn)
        }
        Part::Over => {
            let sized = v.style.h.is_some() || v.style.aspect.is_some();
            // Without a size of its own it's as big as the biggest that fills it: all of those in the one cell.
            let one = v.kids.iter().filter(|k| k.style.place.is_none()).count() == 1;
            let d = lay(new(), v, p).when(!sized && !one, |d| d.grid().grid_cols(1));
            v.kids.iter().fold(d, |d, k| {
                let drawn = view(k, &inner, window, cx);
                let fills = || div().flex().flex_col().min_w_0();
                match (k.style.place.is_some(), sized, one) {
                    (true, ..) | (_, false, true) => d.child(drawn),
                    (_, true, _) => d.child(fills().absolute().top_0().left_0().size_full().child(drawn)),
                    _ => d.child(fills().col_start(1).row_start(1).child(drawn)),
                }
            })
        }
        Part::Scroll { axis, stick } => scroll(v, *axis, *stick, p, &inner, window, cx),
        Part::Rule { weight: w, down } => {
            let (n, c) = weight(*w, &p.look);
            // Never less than the screen can show.
            let n = n.max(1. / window.scale_factor());
            let d = lay(new(), v, p).bg(c);
            // Between two things it's as long as they are; along the line it's on, it takes the room left there.
            let d = if *down == (p.dir == Dir::Down) { d.self_center() } else { d.flex_none().self_stretch() };
            if *down { d.w(px(n)) } else { d.h(px(n)) }
        }
        Part::Text(t) => {
            let words = text(v, t, &inner, window, cx);
            lay(new(), v, p).child(words)
        }
        Part::Icon { path, size, ink, solid, .. } => lay(new(), v, p).flex_none().child(icon(path, *size, p.ink_of(ink), *solid, &inner)),
        Part::Mark { mark, size } => {
            let drawn = self::mark(*mark, *size, &inner.at(&v.id), window, cx);
            lay(new(), v, p).flex_none().child(drawn)
        }
        Part::Image { src, fit, alt, turn } => image(lay(new(), v, p), v, src, *fit, alt, *turn, p, cx),
        Part::Swatch { color: c, size, chosen, square } => {
            let l = p.look;
            lay(new(), v, p).flex_none().child(crate::widgets::house::pick::dot(p.ink_of(c), c.as_deref().is_some_and(|c| crate::widgets::house::pick::dark(&rrggbb(c))), size * l.zoom, *chosen, *square, &l))
        }
        Part::Markdown { md } => {
            let drawn = crate::widgets::basic::text::prose(p.at(&v.id).tag("md").to_string(), md, &inner.at(&v.id).look, window, cx);
            // The view gives its own room round it: its blocks' own (8 and 4) are taken back.
            lay(new(), v, p).child(div().mx(u(-8.)).my(u(-4.)).child(drawn))
        }
        Part::Code { code, .. } => {
            let drawn = self::code(v, code, &inner, window, cx);
            lay(new(), v, p).child(drawn)
        }
        Part::Key { .. } => parts::key(v, p, &inner, window, cx),
        Part::Switch { .. } | Part::Check { .. } => parts::toggle(v, p),
        Part::Slider { .. } | Part::Segmented { .. } | Part::Select { .. } | Part::When { .. } | Part::Wheel { .. } => {
            let drawn = parts::control(v, &inner, window, cx);
            // The room at a select's sides is inside it. It counts when a line's shared out, as a key's own does, or it gets less than the keys.
            let shares = v.style.grow > 0. && matches!(v.part, Part::Select { .. });
            lay(new(), v, p).when(shares, |d| d.flex_basis(u(8.))).when(v.said.off, |d| d.opacity(0.4)).child(drawn)
        }
        Part::Field(f) => {
            let drawn = fields::field(v, f, &inner, window, cx);
            lay(new(), v, p).when(v.said.off, |d| d.opacity(0.4)).child(drawn)
        }
        Part::Popup { .. } | Part::Menu { .. } | Part::Modal { .. } | Part::Toast { .. } | Part::Swipe { .. } | Part::Pager { .. } => opens::draw(lay(new(), v, p), v, &inner, window, cx),
        Part::Canvas { seq } => {
            let drawn = paint::canvas_of(v, *seq, &inner, window, cx);
            lay(new(), v, p).child(drawn)
        }
        Part::Shader { wgsl, .. } => {
            let drawn = shader::shader(v, wgsl, &inner, window, cx);
            lay(new(), v, p).child(drawn)
        }
        Part::Html { html } => {
            let drawn = html::html(v, html, &inner, window, cx);
            lay(new(), v, p).child(drawn)
        }
        Part::Widget { app, name, input } => {
            let drawn = parts::widget(v, app, name, input, &inner, window, cx);
            lay(new(), v, p).child(drawn)
        }
        _ => {
            let drawn = parts::house(v, &inner, window, cx);
            lay(new(), v, p).child(drawn)
        }
    };
    let d = match &inner.lit {
        Some((group, _)) if v.style.hover.as_ref().is_some_and(|h| h.fg.is_some()) => d.group(group.clone()),
        _ => d,
    };
    on::answer(d, v, p, window, cx)
}

/// A view's kids, each drawn.
pub fn kids(all: &[View], p: &Pen, window: &mut Window, cx: &mut App) -> Vec<AnyElement> {
    all.iter().map(|k| view(k, p, window, cx)).collect()
}

/// Views along a line, each with its first words on the one line. gpui knows no baselines, only boxes: one whose
/// words stand higher in its own goes down by the difference, and one with no words is in the line's middle.
fn leveled(all: &[View], p: &Pen, window: &mut Window, cx: &mut App) -> Vec<AnyElement> {
    let rises: Vec<Option<f32>> = all.iter().map(|k| rise(k, window)).collect();
    let most = rises.iter().flatten().copied().fold(0., f32::max);
    all.iter()
        .zip(rises)
        .map(|(k, rise)| match rise {
            Some(rise) => view(k, &Pen { sunk: most - rise, ..p.clone() }, window, cx),
            None if k.style.align.is_some() => view(k, p, window, cx),
            None => {
                let mut k = k.clone();
                k.style.align = Some(Align::Center);
                view(&k, p, window, cx)
            }
        })
        .collect()
}

/// How far under the top of its box a view's first line of words stands; none when it starts with something else.
fn rise(v: &View, window: &Window) -> Option<f32> {
    let words = match &v.part {
        Part::Text(t) => stands(t, t.runs.iter().filter_map(|r| r.size).fold(t.size, f32::max), window),
        Part::Flow { dir: Dir::Down, .. } => rise(v.kids.first()?, window)?,
        Part::Flow { align: Align::Baseline, .. } => v.kids.iter().filter_map(|k| rise(k, window)).reduce(f32::max)?,
        _ => return None,
    };
    Some(v.style.margin[0] + v.style.pad[0] + words)
}

/// How far under the top of a line its words of this size stand: gpui sets them in the middle of its height.
fn stands(t: &Text, size: f32, window: &Window) -> f32 {
    let all = window.text_system();
    let id = all.resolve_font(&font(t.face, t.weight, false));
    (t.line + f32::from(all.ascent(id, px(size))) - f32::from(all.descent(id, px(size))).abs()) / 2.
}

/// A font as a run takes it.
fn font(face: Face, weight: u16, italic: bool) -> gpui::Font {
    gpui::Font {
        family: match face {
            Face::Sans => SANS,
            Face::Mono => MONO,
            Face::Sign => SIGN,
        }
        .into(),
        features: if face == Face::Sans { tabular() } else { Default::default() },
        fallbacks: None,
        weight: FontWeight(weight as f32),
        style: if italic { FontStyle::Italic } else { FontStyle::Normal },
    }
}

fn run_of(t: &Text, r: &Run, len: usize, ink: Hsla, l: &Look) -> TextRun {
    let weight = r.weight.unwrap_or(if r.bold { 600.max(t.weight) } else { t.weight });
    let face = if r.code { Face::Mono } else { t.face };
    let c = r.ink.as_deref().and_then(color).unwrap_or(ink);
    TextRun {
        len,
        font: font(face, weight, r.italic),
        color: c,
        background_color: if r.mark { Some(l.yellow.opacity(if l.dark { 0.35 } else { 0.45 })) } else if r.code { Some(l.hover) } else { None },
        underline: r.href.is_some().then(|| UnderlineStyle { thickness: px(1.), color: Some(c.opacity(0.5)), wavy: false }),
        strikethrough: r.strike.then(|| StrikethroughStyle { thickness: px(1.), color: Some(c) }),
    }
}

/// Words, their runs each in its own hand. Selectable ones, and ones with links, are the app's own
/// selectable words; those cut at a number of lines end in an ellipsis.
fn text(v: &View, t: &Text, p: &Pen, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = p.look;
    let ink = p.ink_of(&t.ink).unwrap_or(p.ink);
    let set = |d: Div, size: f32| {
        let d = d.min_w_0().text_size(u(size)).line_height(u(t.line)).font_weight(FontWeight(t.weight as f32)).text_color(ink);
        let d = match t.face {
            Face::Sans => d.font_features(tabular()),
            Face::Mono => d.font_family(MONO),
            Face::Sign => d.font_family(SIGN),
        };
        match t.align {
            TextAlign::Start => d,
            TextAlign::Center => d.text_center(),
            TextAlign::End => d.text_right(),
        }
    };
    let said = |r: &Run| if t.face == Face::Sign { r.t.to_uppercase() } else { r.t.clone() };
    // gpui sets a line in one size: runs of several sizes stand side by side, their words on one line.
    if t.runs.iter().any(|r| r.size.is_some_and(|s| s != t.size)) {
        let size = |r: &Run| r.size.unwrap_or(t.size);
        let most = t.runs.iter().map(|r| stands(t, size(r), window)).fold(0., f32::max);
        let pieces: Vec<Div> = t
            .runs
            .iter()
            .map(|r| {
                let words = said(r);
                let run = run_of(t, r, words.len(), ink, &l);
                set(div(), size(r)).mt(u(most - stands(t, size(r), window))).flex_none().max_w_full().child(StyledText::new(words).with_runs(vec![run]))
            })
            .collect();
        let d = div().flex().when(t.lines == 0, |d| d.flex_wrap()).when(t.lines > 0, |d| d.overflow_hidden()).items_start().children(pieces);
        return match t.align {
            TextAlign::Start => d,
            TextAlign::Center => d.justify_center(),
            TextAlign::End => d.justify_end(),
        }
        .into_any_element();
    }
    let mut words = String::new();
    let mut runs = vec![];
    let mut links = vec![];
    for r in t.runs.iter().filter(|r| !r.t.is_empty()) {
        let w = said(r);
        if let Some(h) = &r.href {
            links.push((words.len()..words.len() + w.len(), h.clone()));
        }
        runs.push(run_of(t, r, w.len(), ink, &l));
        words.push_str(&w);
    }
    let cut = |d: Div| match t.lines {
        0 => d,
        1 => d.truncate(),
        n => d.line_clamp(n as usize).text_ellipsis(),
    };
    if words.is_empty() {
        return set(div(), t.size).h(u(t.line)).into_any_element();
    }
    let open = {
        let hrefs: Vec<String> = links.iter().map(|(_, h)| h.clone()).collect();
        move |i: usize, window: &mut Window, cx: &mut App| {
            cx.stop_propagation();
            if let Some(h) = hrefs.get(i) {
                on::open(h, window, cx);
            }
        }
    };
    let ranges: Vec<std::ops::Range<usize>> = links.iter().map(|(r, _)| r.clone()).collect();
    if p.ghost || (t.lines > 0 && links.is_empty()) || (!t.select && links.is_empty()) {
        return cut(set(div(), t.size)).child(StyledText::new(words).with_runs(runs)).into_any_element();
    }
    if t.lines > 0 {
        let el = gpui::InteractiveText::new(p.id(&v.id, "words"), StyledText::new(words).with_runs(runs)).on_click(ranges, open);
        return cut(set(div(), t.size)).child(el).into_any_element();
    }
    let id = p.at(&v.id).tag("words");
    let key = id.clone();
    let drawn = kit::selecting(id, window, cx, move |sel, _, _| switch_ui::select::SelText::new(key, (0, 0), sel, words, Some(runs)).links(ranges, open).into_any_element());
    set(div(), t.size).child(drawn).into_any_element()
}

/// A glyph from its strokes on a 24 box.
pub fn icon(path: &str, size: f32, ink: Option<Hsla>, solid: bool, p: &Pen) -> AnyElement {
    let hex: String = path.bytes().map(|b| format!("{b:02x}")).collect();
    let kind = if solid { "solid24" } else { "stroke24" };
    let own = ink.is_some();
    svg()
        .path(format!("{kind}/{hex}.svg"))
        .flex_none()
        .size(u(size))
        .text_color(ink.unwrap_or(p.ink))
        .when_some(p.lit.clone().filter(|_| !own), |d, (group, c)| d.group_hover(group, move |s| s.text_color(c)))
        .into_any_element()
}

/// One of the house's marks.
pub fn mark(m: Mark, size: f32, at: &At, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = at.look;
    let size = f32::from(u(size).to_pixels(window.rem_size()));
    let s = px(size);
    match m {
        Mark::Running => at.runner_sized(size, window, cx),
        Mark::Needs => marks::hand(s, &l).into_any_element(),
        Mark::Stop => marks::stop(s, &l).into_any_element(),
        Mark::Warn => marks::warn(s, &l).into_any_element(),
        Mark::Done => marks::check(s, l.ink).into_any_element(),
        Mark::Spin => {
            at.tick(125, window, cx);
            svg().path(format!("spin/{}.svg", crate::nav::Beat::step(cx) % 8)).flex_none().size(s).text_color(l.ink3).into_any_element()
        }
        Mark::Paused => {
            let bar = || div().w(relative(0.2)).h(relative(0.68)).rounded(px(1.)).bg(l.ink2);
            div().flex_none().size(s).flex().items_center().justify_center().gap(s * 0.16).child(bar()).child(bar()).into_any_element()
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn image(d: Stateful<Div>, v: &View, src: &str, fit: Fit, alt: &str, turn: Turn, p: &Pen, cx: &mut App) -> Stateful<Div> {
    let l = p.look;
    let sized = v.style.h.is_some() || v.style.aspect.is_some();
    let got = safe_url(src, cx).map(|url| {
        if v.on.size {
            loaded(v, &url, p, cx);
        }
        (WebPictures::turned(&url, turn.by, turn.across, turn.down, cx), WebPictures::failed(&url, cx))
    });
    let (picture, failed) = got.unwrap_or((None, true));
    let mut d = d.overflow_hidden();
    // One that can't come, with no words for it and no shape of its own to keep, takes no room.
    if failed && picture.is_none() && alt.is_empty() && !sized {
        return d;
    }
    if !p.hushed && !alt.is_empty() {
        d = d.role(gpui::Role::Image).aria_label(alt.to_string());
    }
    if !sized {
        // Its own shape, once it's known: a moment's plain room before.
        let ratio = picture.as_ref().and_then(|i| crate::widgets::basic::ratio_of(i)).unwrap_or(16. / 9.);
        d.style().aspect_ratio = Some(ratio);
        if v.style.w.is_none() && p.dir == Dir::Down {
            d = d.w_full();
        }
    }
    let radius = u(v.style.radius);
    match picture {
        Some(i) => {
            let fit = match fit {
                Fit::Cover => ObjectFit::Cover,
                Fit::Contain => ObjectFit::Contain,
                Fit::Fill => ObjectFit::Fill,
            };
            d.child(img(i).absolute().top_0().left_0().size_full().rounded(radius).object_fit(fit))
        }
        None if failed && !alt.is_empty() => d.bg(l.hover).flex().items_center().justify_center().child(div().px(u(8.)).truncate().text_size(u(11.)).line_height(u(14.)).text_color(l.ink3).child(alt.to_string())),
        None => d.bg(l.hover),
    }
}

/// Its own size, told once it's in: again only if its address is another.
fn loaded(v: &View, url: &str, p: &Pen, cx: &mut App) {
    let key = format!("{}:loaded", v.id);
    let is = [url.len() as f32, url.bytes().fold(7u32, |h, b| h.wrapping_mul(31).wrapping_add(b.into())) as f32, 0., 0., 0., 0.];
    if p.shared.told.borrow().get(&key) == Some(&is) {
        return;
    }
    let Some((w, h)) = WebPictures::get(url, cx).and_then(|i| crate::widgets::basic::size_of(&i)) else { return };
    p.shared.told.borrow_mut().insert(key, is);
    let (pen, id) = (p.clone(), v.id.clone());
    cx.defer(move |cx| pen.send(&id, Event::Loaded { w: w as f32, h: h as f32 }, cx));
}

/// Code in its block, as the chat's: a press copies it.
fn code(v: &View, code: &str, p: &Pen, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = p.look;
    let id = p.at(&v.id).tag("code");
    let scroll = p.shared.scroll_of(&format!("{}:code", v.id));
    let (whole, key, words) = (code.to_string(), id.clone(), SharedString::from(code.trim_end_matches('\n').to_string()));
    let drawn = kit::selecting(id.clone(), window, cx, move |sel, _, _| switch_ui::select::SelText::new(key, (0, 0), sel, words, None).copies_all().into_any_element());
    kit::focusable(div().id(ElementId::Name(id)), &l)
        .tooltip(kit::tip("Copy"))
        .aria_label("Copy the code")
        .w_full()
        .px(u(12.))
        .py(u(8.))
        .border_1()
        .border_color(l.line2)
        .font_family(MONO)
        .text_size(u(12.))
        .line_height(u(16.))
        .text_color(p.ink)
        .whitespace_nowrap()
        .map(|d| crate::follow::across(d, &scroll))
        .on_scroll(crate::app::sideways(Some(scroll)))
        .on_click(move |e, _, cx| {
            if e.click_count() > 1 || e.is_keyboard() {
                crate::platform::watch::copy_text(cx, whole.clone());
            }
        })
        .child(drawn)
        .into_any_element()
}

/// What it holds, scrolled: a thumb while the pointer is on it, its end kept in sight when it sticks.
fn scroll(v: &View, axis: Axis, stick: bool, p: &Pen, inner: &Pen, window: &mut Window, cx: &mut App) -> Stateful<Div> {
    let l = p.look;
    let handle = p.shared.scroll_of(&v.id);
    // At its end as last laid out: kept there as it grows.
    let was = p.at(&v.id).state("end", window, cx, |_, _| (true, gpui::Point::<gpui::Pixels>::default()));
    if stick {
        let (at, most) = (handle.offset(), handle.max_offset());
        let end = (most.y + at.y).abs() < px(2.);
        let (stuck, before) = *was.read(cx);
        let grew = most.y > before.y;
        let now = if grew { stuck } else { end };
        if now && !end {
            handle.scroll_to_bottom();
        }
        was.update(cx, |w, _| *w = (now, most));
    }
    let mut pen = inner.clone();
    pen.dir = if axis == Axis::Down { Dir::Down } else { Dir::Across };
    let kids = kids(&v.kids, &pen, window, cx);
    let over = p.at(&v.id).state("over", window, cx, |_, _| false);
    let shown = *over.read(cx);
    let (thumb, bar) = (handle.clone(), l.ink3.opacity(0.5));
    let mut box_ = div()
        .id(p.id(&v.id, "scroll"))
        .size_full()
        .track_scroll(&handle)
        .flex()
        .map(|d| match axis {
            Axis::Down => d.flex_col().overflow_y_scroll(),
            Axis::Across => d.overflow_x_scroll().restrict_scroll_to_axis(),
            Axis::Both => d.items_start().overflow_scroll(),
        });
    box_ = box_.children(kids.into_iter().map(|k| match axis {
        Axis::Down => div().flex_none().w_full().flex().flex_col().child(k),
        Axis::Across => div().flex_none().h_full().flex().child(k),
        Axis::Both => div().flex_none().child(k),
    }));
    if stick && window.is_window_active() && handle.max_offset().y == px(0.) {
        handle.scroll_to_bottom();
    }
    let (told, id, me, on) = (p.shared.clone(), v.id.clone(), p.me.clone(), v.on.scroll);
    let zoom = l.zoom;
    let watch = canvas(
        move |_, window, _| {
            if !on {
                return;
            }
            let (o, b, m) = (handle.offset(), handle.bounds(), handle.max_offset());
            let f = |x: gpui::Pixels| f32::from(x) / zoom;
            let now = [0. - f(o.x), 0. - f(o.y), f(b.size.width), f(b.size.height), f(b.size.width + m.x), f(b.size.height + m.y)];
            if told.told.borrow_mut().insert(format!("{id}:scroll"), now) == Some(now) {
                return;
            }
            window.on_next_frame(move |_, cx| {
                let [x, y, w, h, inner_w, inner_h] = now;
                me.update(cx, |hd, cx| hd.event(&id, Event::Scroll { x, y, w, h, inner_w, inner_h }, cx)).ok();
            });
        },
        move |b, _, window, _| {
            if !shown {
                return;
            }
            let (o, m) = (thumb.offset(), thumb.max_offset());
            let along = |size: gpui::Pixels, most: gpui::Pixels, at: gpui::Pixels| {
                let len = (size * (size / (size + most))).max(px(24.));
                (len, (size - len) * (-at / most))
            };
            if m.y > px(1.) {
                let (n, at) = along(b.size.height, m.y, o.y);
                window.paint_quad(gpui::fill(gpui::Bounds::new(gpui::point(b.right() - px(6.), b.origin.y + at), gpui::size(px(4.), n)), bar).corner_radii(px(2.)));
            }
            if m.x > px(1.) {
                let (n, at) = along(b.size.width, m.x, o.x);
                window.paint_quad(gpui::fill(gpui::Bounds::new(gpui::point(b.origin.x + at, b.bottom() - px(6.)), gpui::size(n, px(4.))), bar).corner_radii(px(2.)));
            }
        },
    )
    .absolute()
    .top_0()
    .left_0()
    .size_full();
    let hover = over.clone();
    let mut d = lay(div().id(p.id(&v.id, "box")), v, p).overflow_hidden().flex().flex_col();
    // A scroll as tall as it may be holds its content's height till then.
    if v.style.h.is_none() && v.style.grow == 0. {
        box_ = box_.h_auto().min_h_0();
    }
    d = d.child(box_).child(watch);
    d.child(
        div().absolute().top_0().left_0().size_full().id(p.id(&v.id, "over")).on_hover(move |on, _, cx| {
            let on = *on;
            hover.update(cx, |h, cx| {
                *h = on;
                cx.notify();
            })
        }),
    )
}
