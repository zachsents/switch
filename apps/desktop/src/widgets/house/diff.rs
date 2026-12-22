//! The house's Diff: what changed between two versions of a document (the reader's `diff`). In a
//! chat or a space's column, one line, its title and the words added and cut, that opens its window
//! (the extension's `widget` with `{ diff }`); there, the changes filling it, kept stretches folded
//! (a click opens one), the two versions side by side when the window is wide.

use std::collections::BTreeSet;
use std::ops::Range;

use gpui::{
    AnyElement, App, Entity, FontWeight, HighlightStyle, Hsla, InteractiveElement, IntoElement, ParentElement, SharedString, StatefulInteractiveElement, StrikethroughStyle, Styled,
    StyledText, Window, div, prelude::*, px,
};
use serde_json::{Value, json};

use switch_ui::look::{Look, MONO, tabular, u};
use crate::widgets::at::At;
use crate::widgets::render::Ctx;
use crate::widgets::window::{self, View};

/// The prose's measure, and each version's side by side.
const MEASURE: f32 = 680.;
const SIDE: f32 = 560.;
/// From this wide the versions sit side by side.
const WIDE: f32 = 1200.;
/// A row's number and bar before its words: prose's, code's.
const GUTTER: f32 = 24.;
const NUMBERS: f32 = 48.;

/// The shots' `diff-open`: the first fold drawn open.
#[cfg(feature = "shot")]
pub static OPEN_FIRST: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(feature = "shot")]
fn first_open() -> bool {
    OPEN_FIRST.load(std::sync::atomic::Ordering::Relaxed)
}

#[cfg(not(feature = "shot"))]
fn first_open() -> bool {
    false
}

/// The shots' place: drawn from the first row holding these words, as if scrolled there.
#[cfg(feature = "shot")]
pub static FROM: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());

#[cfg(feature = "shot")]
fn from() -> String {
    FROM.lock().map(|f| f.clone()).unwrap_or_default()
}

#[cfg(not(feature = "shot"))]
fn from() -> String {
    String::new()
}

/// Where the items drawn start: the first holding `words` (none, the top).
fn start_of(rows: &[Line], items: &[Item], words: &str) -> usize {
    if words.is_empty() {
        return 0;
    }
    let holds = |i: usize| rows[i].t.contains(words) || rows[i].p.iter().any(|(t, _)| t.contains(words));
    items
        .iter()
        .position(|item| match *item {
            Item::Fold(..) => false,
            Item::One(i, _) => holds(i),
            Item::Two(left, right) => left.is_some_and(|(i, _)| holds(i)) || right.is_some_and(|(i, _)| holds(i)),
        })
        .unwrap_or(0)
}

/// A row: `k` kept (`=`), cut (`-`), added (`+`) or changed in place (`~`, its pieces `p`, read as
/// one line when `m`); `s` its kind; `a` and `b` its numbers before and after.
struct Line {
    k: char,
    t: String,
    p: Vec<(String, i64)>,
    s: String,
    a: Option<u64>,
    b: Option<u64>,
    m: bool,
}

fn lines_of(v: &Value) -> Vec<Line> {
    v.as_array()
        .into_iter()
        .flatten()
        .map(|r| {
            let text = |k: &str| r.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
            Line {
                k: text("k").chars().next().unwrap_or('='),
                t: text("t"),
                p: r.get("p").and_then(Value::as_array).into_iter().flatten().filter_map(|x| Some((x.get(0)?.as_str()?.to_string(), x.get(1)?.as_i64()?))).collect(),
                s: text("s"),
                a: r.get("a").and_then(Value::as_u64),
                b: r.get("b").and_then(Value::as_u64),
                m: r.get("m").and_then(Value::as_bool).unwrap_or(false),
            }
        })
        .collect()
}

/// Which version of a row is drawn, and how.
#[derive(Clone, Copy, PartialEq)]
enum Shown {
    Kept,
    Cut,
    Added,
    /// Changed in place, read as one line: cuts struck beside additions.
    Merged,
    /// Changed in place, its version before (cuts marked) or after (additions marked).
    Before,
    After,
}

/// What the column draws: a row as one version, a row of both versions (side by side), or a fold.
#[derive(Clone, Copy)]
enum Item {
    One(usize, Shown),
    Two(Option<(usize, Shown)>, Option<(usize, Shown)>),
    Fold(usize, usize),
}

/// The column in order: a row, or a folded run (its first row and length).
#[derive(Clone, Copy)]
enum Seg {
    Row(usize),
    Fold(usize, usize),
}

fn is_heading(s: &str) -> bool {
    matches!(s, "h1" | "h2" | "h3")
}

/// The kept runs that fold, each its first row and length: all but the rows nearest a change (one
/// in prose, three in code) and, in prose, the heading over each change. A lone row stays.
fn folds(rows: &[Line], prose: bool) -> Vec<(usize, usize)> {
    let near = if prose { 1 } else { 3 };
    let n = rows.len();
    let mut keep: Vec<bool> = rows.iter().map(|r| r.k != '=').collect();
    for (i, r) in rows.iter().enumerate() {
        if r.k == '=' {
            continue;
        }
        let from = i.saturating_sub(near);
        let to = (i + near).min(n - 1);
        keep[from..=to].iter_mut().for_each(|k| *k = true);
        if prose && let Some(h) = rows[..i].iter().rposition(|r| is_heading(&r.s)) {
            keep[h] = true;
        }
    }
    let mut out = vec![];
    let mut i = 0;
    while i < n {
        if keep[i] {
            i += 1;
            continue;
        }
        let start = i;
        while i < n && !keep[i] {
            i += 1;
        }
        if i - start > 1 {
            out.push((start, i - start));
        }
    }
    out
}

/// Each row as one version, a change in place as one line or as its two.
fn inline(rows: &[Line], segs: &[Seg]) -> Vec<Item> {
    let mut out = vec![];
    for seg in segs {
        match *seg {
            Seg::Fold(k, n) => out.push(Item::Fold(k, n)),
            Seg::Row(i) => match rows[i].k {
                '-' => out.push(Item::One(i, Shown::Cut)),
                '+' => out.push(Item::One(i, Shown::Added)),
                '~' if rows[i].m => out.push(Item::One(i, Shown::Merged)),
                '~' => {
                    out.push(Item::One(i, Shown::Before));
                    out.push(Item::One(i, Shown::After));
                }
                _ => out.push(Item::One(i, Shown::Kept)),
            },
        }
    }
    out
}

/// The versions side by side: a hunk's cut rows beside its added ones, row by row.
fn sides(rows: &[Line], segs: &[Seg]) -> Vec<Item> {
    let mut out = vec![];
    let mut cut: Vec<usize> = vec![];
    let mut added: Vec<usize> = vec![];
    for seg in segs {
        let i = match *seg {
            Seg::Fold(k, n) => {
                flush(rows, &mut cut, &mut added, &mut out);
                out.push(Item::Fold(k, n));
                continue;
            }
            Seg::Row(i) => i,
        };
        match rows[i].k {
            '-' => cut.push(i),
            '+' => added.push(i),
            '~' => {
                flush(rows, &mut cut, &mut added, &mut out);
                out.push(Item::Two(Some((i, Shown::Before)), Some((i, Shown::After))));
            }
            _ => {
                flush(rows, &mut cut, &mut added, &mut out);
                out.push(Item::Two(Some((i, Shown::Kept)), Some((i, Shown::Kept))));
            }
        }
    }
    flush(rows, &mut cut, &mut added, &mut out);
    out
}

/// How alike two rows' words are, 0 to 1: the words they share over the words either has.
fn alike(a: &str, b: &str) -> f32 {
    let set = |t: &str| t.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).map(str::to_lowercase).collect::<BTreeSet<String>>();
    let (a, b) = (set(a), set(b));
    let both = a.intersection(&b).count();
    let either = a.union(&b).count();
    if either == 0 { 0. } else { both as f32 / either as f32 }
}

/// Rows this alike are one row rewritten, drawn beside each other.
const ALIKE: f32 = 0.18;

/// A hunk's cut and added rows side by side: each rewritten row beside its rewrite (the most alike,
/// in order), what's left between them zipped so neither side runs long alone.
fn flush(rows: &[Line], cut: &mut Vec<usize>, added: &mut Vec<usize>, out: &mut Vec<Item>) {
    let (m, n) = (cut.len(), added.len());
    let mut best = vec![vec![0f32; n + 1]; m + 1];
    for i in (0..m).rev() {
        for j in (0..n).rev() {
            let sim = alike(&rows[cut[i]].t, &rows[added[j]].t);
            let pair = if sim >= ALIKE { sim + best[i + 1][j + 1] } else { 0. };
            best[i][j] = pair.max(best[i + 1][j]).max(best[i][j + 1]);
        }
    }
    let (mut i, mut j) = (0, 0);
    let (mut left, mut right): (Vec<usize>, Vec<usize>) = (vec![], vec![]);
    let zip = |left: &mut Vec<usize>, right: &mut Vec<usize>, out: &mut Vec<Item>| {
        for k in 0..left.len().max(right.len()) {
            out.push(Item::Two(left.get(k).map(|&r| (r, Shown::Cut)), right.get(k).map(|&r| (r, Shown::Added))));
        }
        left.clear();
        right.clear();
    };
    while i < m && j < n {
        let sim = alike(&rows[cut[i]].t, &rows[added[j]].t);
        if sim >= ALIKE && (best[i][j] - (sim + best[i + 1][j + 1])).abs() < 1e-6 {
            zip(&mut left, &mut right, out);
            out.push(Item::Two(Some((cut[i], Shown::Cut)), Some((added[j], Shown::Added))));
            i += 1;
            j += 1;
        } else if (best[i][j] - best[i + 1][j]).abs() < 1e-6 {
            left.push(cut[i]);
            i += 1;
        } else {
            right.push(added[j]);
            j += 1;
        }
    }
    left.extend(&cut[i..]);
    right.extend(&added[j..]);
    zip(&mut left, &mut right, out);
    cut.clear();
    added.clear();
}

/// A change's color washed: a row's lightly, a word's strongly; more on a dark ground.
fn tint(l: &Look, c: Hsla, strong: bool) -> Hsla {
    let a = match (strong, l.dark) {
        (false, false) => 0.12,
        (false, true) => 0.18,
        (true, false) => 0.30,
        (true, true) => 0.36,
    };
    c.opacity(a)
}

/// A version's words and the changed pieces marked in them.
fn words(line: &Line, shown: Shown, l: &Look) -> (String, Vec<(Range<usize>, HighlightStyle)>) {
    let mut text = String::new();
    let mut marks = vec![];
    let mut last = 0;
    if !matches!(shown, Shown::Merged | Shown::Before | Shown::After) {
        text = line.t.replace('\t', "    ");
    }
    for (piece, how) in &line.p {
        if !matches!(shown, Shown::Merged | Shown::Before | Shown::After) {
            break;
        }
        let other = match shown {
            Shown::Before => *how == 1,
            Shown::After => *how == -1,
            _ => false,
        };
        if other {
            continue;
        }
        // A cut run straight into its replacement reads as one word ("eleventen"): a space between.
        if matches!(shown, Shown::Merged)
            && *how == 1
            && last == -1
            && !text.ends_with(char::is_whitespace)
            && !piece.starts_with(char::is_whitespace)
        {
            text.push(' ');
        }
        last = *how;
        let start = text.len();
        text.push_str(&piece.replace('\t', "    "));
        let style = match (shown, *how) {
            (_, 0) => None,
            (Shown::Merged, -1) => Some(HighlightStyle {
                background_color: Some(tint(l, l.red, true)),
                strikethrough: Some(StrikethroughStyle { thickness: px(1.), color: Some(l.red.opacity(0.7)) }),
                ..Default::default()
            }),
            (_, -1) => Some(HighlightStyle { background_color: Some(tint(l, l.red, true)), ..Default::default() }),
            _ => Some(HighlightStyle { background_color: Some(tint(l, l.go, true)), ..Default::default() }),
        };
        if let Some(style) = style
            && text.len() > start
        {
            marks.push((start..text.len(), style));
        }
    }
    if text.is_empty() {
        text.push(' ');
    }
    (text, marks)
}

/// Words that start with their own number ("3 " or "3. "), which a list's bullet would repeat.
fn numbered(t: &str) -> bool {
    let digits = t.chars().take_while(char::is_ascii_digit).count();
    digits > 0 && matches!(t[digits..].chars().next(), Some(' ' | '.' | ')'))
}

/// A row's words at its kind's size: prose's headings, list, table and code; code's mono.
fn sized(d: gpui::Div, s: &str, prose: bool) -> gpui::Div {
    if !prose {
        return d.font_family(MONO).text_size(u(12.)).line_height(u(18.));
    }
    match s {
        "h1" => d.text_size(u(20.)).line_height(u(28.)).font_weight(FontWeight::SEMIBOLD),
        "h2" => d.text_size(u(16.)).line_height(u(24.)).font_weight(FontWeight::SEMIBOLD),
        "h3" => d.text_size(u(14.)).line_height(u(22.)).font_weight(FontWeight::SEMIBOLD),
        "tr" => d.text_size(u(13.)).line_height(u(20.)).font_features(tabular()),
        "code" => d.font_family(MONO).text_size(u(12.)).line_height(u(18.)),
        _ => d.text_size(u(14.)).line_height(u(22.)),
    }
}

/// The room over a row: a heading's more, none in code.
fn room(line: &Line, prose: bool, first: bool) -> f32 {
    if !prose || first {
        0.
    } else if is_heading(&line.s) {
        20.
    } else {
        4.
    }
}

/// One version of a row: its number (code's), the bar of what changed, its words.
fn cell(line: &Line, shown: Shown, number: Option<u64>, prose: bool, l: &Look) -> AnyElement {
    let (bar, ground) = match shown {
        Shown::Kept => (None, None),
        Shown::Cut | Shown::Before => (Some(l.red), Some(tint(l, l.red, false))),
        Shown::Added | Shown::After => (Some(l.go), Some(tint(l, l.go, false))),
        Shown::Merged => (Some(l.ink3), None),
    };
    let (text, marks) = words(line, shown, l);
    let bullet = if numbered(&text) { "" } else { "•" };
    let styled = StyledText::new(text).with_highlights(marks);
    let body = if prose && line.s == "li" {
        div().flex().child(div().w(u(16.)).flex_none().text_color(l.ink3).child(bullet)).child(div().flex_1().min_w_0().child(styled)).into_any_element()
    } else if prose && line.s == "q" {
        div().border_l(px(2.)).border_color(l.ink3).pl(u(12.)).child(styled).into_any_element()
    } else {
        styled.into_any_element()
    };
    let gutter = div().flex_none().w(u(if prose { GUTTER } else { NUMBERS })).when(!prose, |d| {
        d.pr(u(8.)).text_right().text_size(u(11.)).line_height(u(18.)).font_features(tabular()).text_color(l.ink3).child(SharedString::from(number.map(|n| n.to_string()).unwrap_or_default()))
    });
    let pane = sized(div(), &line.s, prose)
        .flex_1()
        .min_w_0()
        .px(u(8.))
        .when(prose, |d| d.py(u(3.)))
        .text_color(l.ink)
        .when_some(ground, |d, g| d.bg(g))
        .child(body);
    div().flex().w_full().child(gutter).child(div().flex_none().w(px(2.)).when_some(bar, |d, c| d.bg(c))).child(pane).into_any_element()
}

/// A folded run of kept rows: how many, across the column; a click opens it.
fn fold(key: usize, n: usize, here: &At, open: &Entity<BTreeSet<usize>>, prose: bool, l: &Look) -> AnyElement {
    let open = open.clone();
    let inset = if prose { GUTTER } else { NUMBERS };
    div()
        .id(here.id(&format!("fold:{key}")))
        .role(gpui::Role::Button)
        .flex()
        .items_center()
        .w_full()
        .h(u(28.))
        .when(prose, |d| d.mt(u(4.)))
        .pl(u(inset + 10.))
        .border_t(px(l.w2))
        .border_b(px(l.w2))
        .border_color(l.line2)
        .cursor_pointer()
        .hover(switch_ui::kit::lit(l))
        .on_click(move |_, _, cx| {
            open.update(cx, |o, cx| {
                o.insert(key);
                cx.notify();
            });
        })
        .text_size(u(12.))
        .line_height(u(16.))
        .font_features(tabular())
        .text_color(l.ink2)
        .child(SharedString::from(if n == 1 { "1 line".to_string() } else { format!("{n} lines") }))
        .into_any_element()
}

/// The words added and cut, in their colors.
fn counts(added: u64, removed: u64, l: &Look) -> gpui::Div {
    div()
        .flex_none()
        .flex()
        .gap(u(8.))
        .text_size(u(12.))
        .line_height(u(16.))
        .font_features(tabular())
        .child(div().text_color(l.go).child(SharedString::from(format!("+{added}"))))
        .child(div().text_color(l.red).child(SharedString::from(format!("\u{2212}{removed}"))))
}

pub fn diff(c: &Value, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let s = &ctx.scope;
    let what = Changes {
        title: s.text(c, "title"),
        added: s.number(c, "added").unwrap_or(0.) as u64,
        removed: s.number(c, "removed").unwrap_or(0.) as u64,
        before: s.text(c, "before"),
        after: s.text(c, "after"),
        prose: s.flag(c, "prose"),
    };
    if !ctx.in_window {
        let widget = c.get("widget").and_then(Value::as_str).unwrap_or("diff").to_string();
        let app = ctx.app().to_string();
        let input = json!({ "diff": s.text(c, "diff") });
        return closed(&what, move |_, cx| window::open(View { app: app.clone(), name: widget.clone(), input: Some(input.clone()) }, cx).detach(), &ctx.at(c));
    }
    opened(&what, &s.prop(c, "rows"), &ctx.at(c), window, cx)
}

/// What a Diff says of itself.
pub struct Changes {
    pub title: String,
    pub added: u64,
    pub removed: u64,
    pub before: String,
    pub after: String,
    pub prose: bool,
}

/// Its one line, in a chat or a column, `open` opening its window.
pub fn closed(what: &Changes, open: impl Fn(&mut Window, &mut App) + 'static, here: &At) -> AnyElement {
    let l = here.look;
    div()
            .id(here.id("line"))
            .role(gpui::Role::Button)
            .tab_index(0)
            .focus_visible(|st| st.shadow(switch_ui::kit::ring(&l)))
            .flex()
            .items_center()
            .gap(u(8.))
            .h(u(32.))
            .px(u(8.))
            .cursor_pointer()
            .hover(switch_ui::kit::lit(&l))
            .on_click(move |_, window, cx| open(window, cx))
            .child(div().flex_1().min_w_0().truncate().text_size(u(13.)).line_height(u(16.)).font_weight(FontWeight::MEDIUM).text_color(l.ink).child(SharedString::from(what.title.clone())))
            .child(counts(what.added, what.removed, &l))
            .into_any_element()
}

/// Its changes, filling its window.
pub fn opened(what: &Changes, rows: &Value, here: &At, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = here.look;
    let prose = what.prose;
    let rows = lines_of(rows);
    let open = here.state("open", window, cx, |_, _| BTreeSet::<usize>::new());
    let folded = folds(&rows, prose);
    if first_open()
        && let Some(&(key, _)) = folded.first()
    {
        open.update(cx, |o, _| {
            o.insert(key);
        });
    }
    let opened = open.read(cx).clone();
    let shut: Vec<(usize, usize)> = folded.into_iter().filter(|(k, _)| !opened.contains(k)).collect();
    let mut segs = vec![];
    let mut i = 0;
    while i < rows.len() {
        match shut.iter().find(|(k, _)| *k == i) {
            Some(&(k, n)) => {
                segs.push(Seg::Fold(k, n));
                i += n;
            }
            None => {
                segs.push(Seg::Row(i));
                i += 1;
            }
        }
    }
    let wide = window.viewport_size().width >= u(WIDE).to_pixels(window.rem_size());
    let mut items = if wide { sides(&rows, &segs) } else { inline(&rows, &segs) };
    let start = start_of(&rows, &items, &from());
    items.drain(..start);
    let mut drawn: Vec<AnyElement> = vec![];
    let mut first = true;
    for item in items {
        let el = match item {
            Item::Fold(k, n) => fold(k, n, here, &open, prose, &l),
            Item::One(i, shown) => {
                let r = &rows[i];
                let gap = if shown == Shown::After { 0. } else { room(r, prose, first) };
                let number = if matches!(shown, Shown::Cut | Shown::Before) { r.a } else { r.b };
                div().w_full().pt(u(gap)).child(cell(r, shown, number, prose, &l)).into_any_element()
            }
            Item::Two(left, right) => {
                let gap = [left, right].iter().flatten().map(|&(i, _)| room(&rows[i], prose, first)).fold(0., f32::max);
                let side = |x: Option<(usize, Shown)>, before: bool| {
                    let d = div().pt(u(gap));
                    let d = if prose { d.w(u(SIDE)).flex_none() } else { d.flex_1().min_w_0() };
                    match x {
                        Some((i, shown)) => d.child(cell(&rows[i], shown, if before { rows[i].a } else { rows[i].b }, prose, &l)),
                        None => d,
                    }
                };
                div().flex().w_full().child(side(left, true).border_r(px(l.w2)).border_color(l.line2)).child(side(right, false)).into_any_element()
            }
        };
        drawn.push(el);
        first = false;
    }
    let width = match (prose, wide) {
        (true, true) => Some(2. * SIDE),
        (true, false) => Some(MEASURE + GUTTER + 2. + 16.),
        _ => None,
    };
    let column = div().w_full().flex().justify_center().child(div().w_full().when_some(width, |d, w| d.max_w(u(w))).flex().flex_col().children(drawn));
    let body = div().w_full().pt(u(16.)).pb(u(64.)).child(column);
    let before = what.before.clone();
    let after = what.after.clone();
    let labels = match (before.is_empty(), after.is_empty()) {
        (false, false) => format!("{before} \u{2192} {after}"),
        (false, true) => before,
        _ => after,
    };
    let top = div()
        .flex_none()
        .flex()
        .items_center()
        .gap(u(12.))
        .h(u(32.))
        .px(u(16.))
        .border_b(px(l.w2))
        .border_color(l.line2)
        .child(div().min_w_0().truncate().text_size(u(12.)).line_height(u(16.)).text_color(l.ink2).child(SharedString::from(labels)))
        .child(counts(what.added, what.removed, &l));
    div()
        .size_full()
        .flex()
        .flex_col()
        .child(top)
        .child(div().flex_1().min_h_0().child(switch_ui::kit::pane_scroll(here.id("scroll"), None, body, window, cx)))
        .into_any_element()
}
