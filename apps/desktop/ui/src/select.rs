//! Words to copy select as a page's do (`select-text` on a bubble, `.selectable` in index.css),
//! through the UI SDK's selectable text (`ui_sdk::native::selectable_text`): a press and drag
//! selects across bubbles, a double-click a word and a triple-click its paragraph, a drag after
//! them extends by words or paragraphs, ⇧ extends by the same unit; ⌘C copies what's selected.
//! A column's `Sel` is its selection over every run of words it draws, keyed by the entry's order
//! and the run's place in it; a `SelText` is a run, with what's set in it (`Inline`: the desktop's
//! formulas) drawn over the room the words leave them.

use std::collections::HashSet;
use std::ops::Range;
use std::rc::Rc;

use std::sync::Arc;

use gpui::{
    App, Bounds, RenderImage, CursorStyle, Element, ElementId, GlobalElementId, Hitbox, Hsla, InspectorElementId, IntoElement,
    LayoutId, Pixels, SharedString, TextRun, Window, point,
};
use ui_sdk::native::selectable_text::{Join, LinkLook, SelectableText, TextSelection};

/// A run's place in its column: its entry's order (a line's seq), then its place in the entry.
pub type Key = (u64, u32);

/// Where a bubble's own words start among its runs: what it replies to comes first, as it's drawn.
pub const WORDS: u32 = 1000;

/// What a typed bullet's words copy with.
const BULLET: &str = "• ";

/// A column's selection: entries copy a paragraph apart, and a double-click past a run's letters
/// is the whole message's (its tapbacks).
#[derive(Clone)]
pub struct Sel(TextSelection<Key>);

impl Default for Sel {
    fn default() -> Self {
        Sel(TextSelection::<Key>::new().joiner(|a, b| if a.0 != b.0 { Join::Paragraph } else { Join::Line }).multi_click_off_glyphs(false))
    }
}

impl std::ops::Deref for Sel {
    type Target = TextSelection<Key>;
    fn deref(&self) -> &TextSelection<Key> {
        &self.0
    }
}

impl Sel {
    pub fn new() -> Self {
        Self::default()
    }

    /// Run `key` is a table's cell after another on its row.
    pub fn tabbed(&self, key: Key) {
        self.join(key, Join::Tab);
    }

    /// Run `key` is a block with room around it.
    pub fn apart(&self, key: Key) {
        self.join(key, Join::Paragraph);
    }

    /// What's selected, as it copies: a typed bullet's words with it (`SelText::bulleted`), but for
    /// words picked out of the one item.
    pub fn text(&self) -> String {
        let text = self.0.text();
        let Some((a, b)) = self.range() else { return text };
        if a.key != b.key || a.offset > 0 {
            return text;
        }
        let own = self.runs(a.key..=a.key).into_iter().next().is_some_and(|(_, words)| words.starts_with(BULLET));
        match text.strip_prefix(BULLET) {
            Some(words) if !own => words.to_string(),
            _ => text,
        }
    }

    /// The entry the whole selection is in, when it's all in one.
    pub fn entry(&self) -> Option<u64> {
        let (a, b) = self.range()?;
        (a.key.0 == b.key.0).then_some(a.key.0)
    }

    /// Resolve a selection against the original post, never the first of several
    /// identical phrases. A single rendered run can disambiguate repeated words.
    pub fn quote_start(&self, source: &str, words: &str) -> Option<u64> {
        let (a, b) = self.range()?;
        if a.key.1 < WORDS || a.key.0 != b.key.0 || words.is_empty() { return None; }
        let unique = |needle: &str| {
            let byte = source.find(needle)?;
            (source.rfind(needle) == Some(byte)).then_some(byte)
        };
        let start = unique(words).or_else(|| {
            if a.key != b.key { return None; }
            let (_, run) = self.runs(a.key..=a.key).into_iter().next()?;
            let selection = run.get(a.offset..b.offset)?;
            if selection.trim() != words { return None; }
            Some(unique(run.as_ref())? + a.offset + (selection.len() - selection.trim_start().len()))
        })?;
        Some(source[..start].encode_utf16().count() as u64)
    }

    /// Whether a run's words ran past its clamp.
    pub fn clamped(&self, key: Key) -> bool {
        self.is_clamped(key)
    }

    /// Forgets the runs of entries no longer in the column.
    pub fn keep(&self, entries: &HashSet<u64>) {
        self.retain(|k| entries.contains(&k.0));
    }

    /// Where words of an entry are drawn: the lines they cover, and where they end (whitespace
    /// aside, as the words may be laid out in blocks). Empty when they don't show.
    pub fn find(&self, order: u64, text: &str) -> (Vec<Bounds<Pixels>>, Option<gpui::Point<Pixels>>) {
        self.find_at(order, text, None)
    }

    pub fn find_at(&self, order: u64, text: &str, at: Option<(usize, &str)>) -> (Vec<Bounds<Pixels>>, Option<gpui::Point<Pixels>>) {
        let needle: String = text.chars().filter(|c| !c.is_whitespace()).collect();
        if needle.is_empty() {
            return (vec![], None);
        }
        // Its own words, not what it replies to.
        let runs = self.runs((order, WORDS)..=(order, u32::MAX));
        let mut chars: Vec<(usize, usize, char)> = vec![];
        for (n, (_, words)) in runs.iter().enumerate() {
            for (i, c) in words.char_indices() {
                if !c.is_whitespace() {
                    chars.push((n, i, c));
                }
            }
        }
        let hay: String = chars.iter().map(|c| c.2).collect();
        // Underline only when the entire rendered stream agrees. Emphasis
        // markers can disappear, never a word. No search fallback for a pinned quote.
        let (byte_at, needle) = if let Some((offset, source)) = at {
            let visible = |c: &char| !matches!(*c, '*' | '_' | '~' | '`') || hay.contains(*c);
            let project = |s: &str| s.chars().filter(visible).collect::<String>();
            let Some(prefix) = source.get(..offset) else { return (vec![], None) };
            if project(source) != hay { return (vec![], None); }
            (project(prefix).len(), project(&needle))
        } else {
            let Some(i) = hay.find(&needle) else { return (vec![], None) };
            (i, needle)
        };
        if needle.is_empty() || !hay.get(byte_at..).is_some_and(|s| s.starts_with(&needle)) {
            return (vec![], None);
        }
        let start = hay[..byte_at].chars().count();
        let len = needle.chars().count();
        let mut out = vec![];
        let mut seg: Option<(usize, usize, usize)> = None;
        let flush = |seg: Option<(usize, usize, usize)>, out: &mut Vec<Bounds<Pixels>>| {
            if let Some((n, a, b)) = seg {
                out.extend(self.rects(runs[n].0, a..b));
            }
        };
        for &(n, i, c) in &chars[start..start + len] {
            let end = i + c.len_utf8();
            seg = match seg {
                Some((m, a, _)) if m == n => Some((m, a, end)),
                other => {
                    flush(other, &mut out);
                    Some((n, i, end))
                }
            };
        }
        flush(seg, &mut out);
        let end = out.last().map(|b| point(b.right(), b.top()));
        (out, end)
    }
}

/// While words are dragged, as a page's are: the pointer followed anywhere in the window and the
/// press let go anywhere (`on_up`), and held past the top or bottom of the column (`viewport`) the
/// column moves on each frame (`scroll`), as a browser's autoscroll does. Drawn over the column.
pub fn drag_anywhere(
    sel: &Sel,
    viewport: impl Fn() -> Bounds<Pixels> + 'static,
    scroll: impl Fn(Pixels, &mut Window, &mut App) + 'static,
    on_up: impl Fn(&mut Window, &mut App) + 'static,
) -> impl IntoElement {
    sel.drag_layer(move |_| viewport(), scroll, on_up)
}

/// A run of selectable words (the UI SDK's `SelectableText`), with its formulas drawn in their
/// places and links (`links`: their ranges) followed on a click that didn't drag.
pub struct SelText {
    id: ElementId,
    key: Key,
    sel: Sel,
    words: SharedString,
    runs: Option<Vec<TextRun>>,
    /// What's set in the words (formulas): where each one's stand-in is, and its ink.
    math: Vec<(usize, Rc<dyn Inline>, Hsla)>,
    /// The runs the formulas' words are styled by.
    math_runs: Option<Vec<TextRun>>,
    /// Laid out (`request_layout`): where each formula stands in the words drawn, and its drawing.
    drawn: Vec<Drawn>,
    links: Vec<Range<usize>>,
    on_link: Option<Rc<dyn Fn(usize, &mut Window, &mut App)>>,
    /// The cursor over all of it: the hand over words a click opens, the copy cursor over a code
    /// block.
    all: Option<CursorStyle>,
    /// Of `links`, those that are code (copied on a click: the copy cursor), and the wash under a
    /// link the pointer's on.
    copies: Vec<bool>,
    hover: Option<Hsla>,
    /// Each formula's place and TeX, for a copy.
    copy: Vec<(Range<usize>, String)>,
    inner: Option<SelectableText<Key>>,
    /// Passages whose place is wanted (`spots`): each one's name and where it starts, and where
    /// the middle of its first line went, by name, once placed.
    spots: Vec<(String, usize)>,
    spotted: Option<Spots>,
    /// A right-click on a link: given its number in `links`, whether it showed a menu of its own
    /// (the click then goes no further); the ranges as given, kept for it.
    link_menu: Option<(Vec<Range<usize>>, LinkMenu)>,
    /// Its links underlined in the words' own ink, when it has no runs of its own.
    underlined: bool,
    /// Its words follow a typed bullet, which copies with them.
    bulleted: bool,
}

/// What a right-click on a link does: given its number, whether it showed a menu.
pub type LinkMenu = Rc<dyn Fn(usize, &mut Window, &mut App) -> bool>;

/// Where named passages went: the middle of each one's first line, in the window.
pub type Spots = Rc<std::cell::RefCell<std::collections::HashMap<String, gpui::Pixels>>>;

/// What a formula's room is made of: U+202F, a narrow space no line breaks at.
const ROOM: char = '\u{202F}';

/// A formula in a run, laid out: where its room is in the words, how wide that is, the words'
/// ascent and descent there (to find their baseline), and its drawing.
struct Drawn {
    range: Range<usize>,
    room: f32,
    ascent: f32,
    descent: f32,
    drawing: Rc<Art>,
}

/// A drawing set in a run of words: its picture, its width, and how far it reaches above the
/// baseline and below it.
pub struct Art {
    pub image: Arc<RenderImage>,
    pub width: f32,
    /// Above the baseline.
    pub height: f32,
    /// Below it.
    pub depth: f32,
}

/// What's set in a run of words in a room of its own (a formula): drawn for words of `font_size`
/// in `ink` at the window's `scale`, or written out (also what a copy takes) when it can't be.
pub trait Inline {
    fn draw(&self, font_size: f32, ink: Hsla, scale: f32, cx: &App) -> Option<Rc<Art>>;
    fn written(&self) -> String;
}

impl SelText {
    pub fn new(id: impl Into<ElementId>, key: Key, sel: &Sel, words: impl Into<SharedString>, runs: Option<Vec<TextRun>>) -> Self {
        SelText {
            id: id.into(),
            key,
            sel: sel.clone(),
            words: words.into(),
            runs,
            math: vec![],
            math_runs: None,
            drawn: vec![],
            links: vec![],
            on_link: None,
            all: None,
            copies: vec![],
            hover: None,
            copy: vec![],
            inner: None,
            spots: vec![],
            spotted: None,
            link_menu: None,
            underlined: false,
            bulleted: false,
        }
    }

    /// Words after a bullet that was typed: copied with others, they have it.
    pub fn bulleted(mut self) -> Self {
        self.bulleted = true;
        self
    }

    /// Records in `to` where each named passage (its name, where it starts) is placed.
    pub fn spots(mut self, spots: Vec<(String, usize)>, to: Spots) -> Self {
        self.spots = spots;
        self.spotted = Some(to);
        self
    }

    /// What's set in the words (formulas) whose stand-ins are in them, at their byte offsets, each
    /// drawn in its ink in its place. Its runs are what `new` was given.
    pub fn math<I: Inline + 'static>(mut self, math: Vec<(usize, I, Hsla)>, runs: Option<Vec<TextRun>>) -> Self {
        self.math = math.into_iter().map(|(at, i, ink)| (at, Rc::new(i) as Rc<dyn Inline>, ink)).collect();
        self.math_runs = runs;
        self
    }

    /// Each formula's stand-in made room enough for it: narrow spaces that don't break, as many as
    /// its drawing is wide, the runs and links round it moved on. A formula that can't be drawn
    /// shows as its TeX.
    fn lay_math(&mut self, window: &mut Window, cx: &mut App) {
        let style = window.text_style();
        let font_size = style.font_size.to_pixels(window.rem_size());
        let scale = window.scale_factor();
        let old = self.words.clone();
        let runs = self.math_runs.clone().unwrap_or_else(|| vec![style.to_run(old.len())]);
        // The run each byte is in.
        let run_at = |at: usize| {
            let mut end = 0;
            for r in &runs {
                end += r.len;
                if at < end {
                    return r.clone();
                }
            }
            runs.last().cloned().unwrap_or_else(|| style.to_run(0))
        };
        let mut words = String::with_capacity(old.len());
        // Where in the old words each stand-in was, and how much longer the words grew there.
        let mut grown: Vec<(usize, isize)> = vec![];
        let mut drawn = vec![];
        let mut copy = vec![];
        let mut last = 0;
        for (at, formula, ink) in &self.math {
            let at = *at;
            if at < last {
                continue;
            }
            let Some(c) = old.get(at..).and_then(|r| r.chars().next()) else { continue };
            words.push_str(&old[last..at]);
            let run = run_at(at);
            let start = words.len();
            match formula.draw(f32::from(font_size), *ink, scale, cx) {
                Some(d) => {
                    let probe = TextRun { len: ROOM.len_utf8(), ..run.clone() };
                    let unit = window.text_system().layout_line(ROOM.encode_utf8(&mut [0; 4]), font_size, &[probe], None);
                    let w = f32::from(unit.width).max(0.5);
                    let n = (d.width / w).ceil().max(1.) as usize;
                    for _ in 0..n {
                        words.push(ROOM);
                    }
                    drawn.push(Drawn { range: start..words.len(), room: w * n as f32, ascent: f32::from(unit.ascent), descent: f32::from(unit.descent), drawing: d });
                }
                None => words.push_str(&formula.written()),
            }
            copy.push((start..words.len(), formula.written()));
            grown.push((at, (words.len() - start) as isize - c.len_utf8() as isize));
            last = at + c.len_utf8();
        }
        words.push_str(&old[last..]);
        let moved = |x: usize| (x as isize + grown.iter().filter(|(at, _)| *at < x).map(|(_, d)| d).sum::<isize>()) as usize;
        let mut new_runs = Vec::with_capacity(runs.len());
        let mut at = 0;
        for r in &runs {
            let (a, b) = (moved(at), moved(at + r.len));
            new_runs.push(TextRun { len: b - a, ..r.clone() });
            at += r.len;
        }
        for l in &mut self.links {
            *l = moved(l.start)..moved(l.end);
        }
        for (_, at) in &mut self.spots {
            *at = moved(*at);
        }
        self.words = SharedString::from(words);
        self.runs = Some(new_runs);
        self.drawn = drawn;
        self.copy = copy;
    }

    /// The hand over it all: words a click opens.
    pub fn pointer(mut self, on: bool) -> Self {
        self.all = on.then_some(CursorStyle::PointingHand);
        self
    }

    /// The copy cursor over it all: a code block, copied on a click.
    pub fn copies_all(mut self) -> Self {
        self.all = Some(CursorStyle::DragCopy);
        self
    }

    /// Which of the links copy rather than open, and the wash under a link the pointer's on.
    pub fn looks(mut self, copies: Vec<bool>, hover: Hsla) -> Self {
        self.copies = copies;
        self.hover = Some(hover);
        self
    }

    /// Ranges that are links; `on_link` gets the link's number in `links`.
    pub fn links(mut self, links: Vec<Range<usize>>, on_link: impl Fn(usize, &mut Window, &mut App) + 'static) -> Self {
        self.links = links;
        self.on_link = Some(Rc::new(on_link));
        self
    }

    /// Its links underlined in the ink it's drawn in (words given no runs of their own).
    pub fn underlined(mut self) -> Self {
        self.underlined = true;
        self
    }

    /// Runs for its words as the style round it draws them, its links underlined.
    fn underline_links(&mut self, window: &Window) {
        if !self.underlined || self.runs.is_some() || self.links.is_empty() {
            return;
        }
        let style = window.text_style();
        let ink = style.color.opacity(0.7);
        let mut runs = vec![];
        let mut at = 0;
        for r in &self.links {
            if r.start > at {
                runs.push(style.to_run(r.start - at));
            }
            let mut run = style.to_run(r.len());
            run.underline = Some(gpui::UnderlineStyle { thickness: gpui::px(1.), color: Some(ink), wavy: false });
            runs.push(run);
            at = r.end;
        }
        if at < self.words.len() {
            runs.push(style.to_run(self.words.len() - at));
        }
        self.runs = Some(runs);
    }

    /// What a right-click on one of the links does (`links` first).
    pub fn link_menu(mut self, menu: LinkMenu) -> Self {
        self.link_menu = Some((self.links.clone(), menu));
        self
    }

    /// The SDK's run for these words, as laid out.
    fn build(&mut self) -> SelectableText<Key> {
        let mut copy = std::mem::take(&mut self.copy);
        if self.bulleted {
            match copy.first_mut() {
                Some((at, written)) if at.start == 0 => written.insert_str(0, BULLET),
                _ => copy.splice(0..0, self.words.chars().next().map(|c| (0..c.len_utf8(), format!("{BULLET}{c}")))).for_each(drop),
            }
        }
        let mut text = SelectableText::new(self.id.clone(), self.key, &self.sel, self.words.clone())
            .copy_as(copy)
            .cursor(self.all.unwrap_or(CursorStyle::IBeam));
        if let Some(runs) = self.runs.take() {
            text = text.with_runs(runs);
        }
        if let Some(on_link) = self.on_link.clone() {
            let looks = (0..self.links.len())
                .map(|n| match (self.copies.get(n).copied().unwrap_or(false), self.hover) {
                    (true, _) => LinkLook { cursor: CursorStyle::DragCopy, hover: None },
                    (false, hover) => LinkLook { cursor: CursorStyle::PointingHand, hover },
                })
                .collect();
            text = text.links(std::mem::take(&mut self.links), move |n, window, cx| on_link(n, window, cx)).link_looks(looks);
        }
        text
    }
}

impl Element for SelText {
    type RequestLayoutState = ();
    type PrepaintState = Hitbox;

    fn id(&self) -> Option<ElementId> {
        Some(self.id.clone())
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(&mut self, id: Option<&GlobalElementId>, inspector: Option<&InspectorElementId>, window: &mut Window, cx: &mut App) -> (LayoutId, ()) {
        if !self.math.is_empty() {
            self.lay_math(window, cx);
            self.math.clear();
        }
        self.underline_links(window);
        let mut inner = self.build();
        let out = inner.request_layout(id, inspector, window, cx);
        self.inner = Some(inner);
        out
    }

    fn prepaint(&mut self, id: Option<&GlobalElementId>, inspector: Option<&InspectorElementId>, bounds: Bounds<Pixels>, state: &mut (), window: &mut Window, cx: &mut App) -> Hitbox {
        let inner = self.inner.as_mut().expect("laid out before prepaint");
        let hitbox = inner.prepaint(id, inspector, bounds, state, window, cx);
        if let Some(to) = &self.spotted {
            let layout = inner.layout().clone();
            let half = layout.line_height() / 2.;
            let mut to = to.borrow_mut();
            for (name, at) in &self.spots {
                if let Some(p) = layout.position_for_index(*at) {
                    to.insert(name.clone(), p.y + half);
                }
            }
        }
        hitbox
    }

    fn paint(&mut self, id: Option<&GlobalElementId>, inspector: Option<&InspectorElementId>, bounds: Bounds<Pixels>, state: &mut (), hitbox: &mut Hitbox, window: &mut Window, cx: &mut App) {
        let inner = self.inner.as_mut().expect("laid out before paint");
        inner.paint(id, inspector, bounds, state, hitbox, window, cx);
        if let Some((links, menu)) = self.link_menu.clone() {
            let (hit, layout) = (hitbox.clone(), inner.layout().clone());
            window.on_mouse_event(move |e: &gpui::MouseDownEvent, phase, window, cx| {
                let right = e.button == gpui::MouseButton::Right || e.button == gpui::MouseButton::Left && e.modifiers.control;
                if phase != gpui::DispatchPhase::Bubble || !right || !hit.is_hovered(window) {
                    return;
                }
                let Some(n) = layout.index_for_position(e.position).ok().and_then(|ix| links.iter().position(|r| r.contains(&ix))) else { return };
                if menu(n, window, cx) {
                    cx.stop_propagation();
                }
            });
        }
        // Each formula over its room, on the words' baseline.
        let layout = inner.layout().clone();
        let line = layout.line_height();
        for d in &self.drawn {
            let Some(p) = layout.position_for_index(d.range.start) else { continue };
            let baseline = p.y + (line - gpui::px(d.ascent + d.descent)) / 2. + gpui::px(d.ascent);
            let at = point(p.x + gpui::px((d.room - d.drawing.width) / 2.), baseline - gpui::px(d.drawing.height));
            let b = Bounds::new(at, gpui::size(gpui::px(d.drawing.width), gpui::px(d.drawing.height + d.drawing.depth)));
            let _ = window.paint_image(b, b, gpui::Corners::default(), d.drawing.image.clone(), 0, false);
        }
    }
}
