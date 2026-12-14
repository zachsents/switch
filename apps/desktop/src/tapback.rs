//! iMessage's tapbacks (the desktop's `ui/tapback.tsx`, `said-bar.tsx`'s Tapbacks, `words-bar.tsx`,
//! `emoji-search.tsx`, `emoji-find.ts`): the tapbacks, each in its own color as iMessage draws
//! them now (yes and no drawn here to match), or any emoji; their badges on a bubble's top corner;
//! and the menu to choose one from, over the bubble (a double-click off its words or a right-click
//! opens it, for the whole message) or over words selected in it (the reaction on those words
//! alone), Reply first in both. Under the tapbacks, a search finds emoji by meaning; what it finds
//! takes their place until it's cleared. Arrows move through them, Enter picks the one lit; Esc
//! clears what's typed, then closes it.

use std::sync::OnceLock;

use gpui::{
    AnyElement, Anchor, App, Bounds, Context, Entity, FontWeight, Hsla, InteractiveElement, IntoElement, KeyDownEvent,
    ParentElement, Pixels, Render, SharedString, StatefulInteractiveElement, Styled, Window, anchored, deferred, div,
    point, prelude::*, px,
};
use ui_sdk::components::input::{Input, InputOptions};
use ui_sdk::kernel::ChangeOptions;

use crate::brain::{Reactions, Reply, Who};
use crate::chat::CHANGE_MS;
use crate::time::now_ms;
use crate::chat_marks;
use switch_ui::kit::{self, Btn};
use switch_ui::look::{Look, SANS, u};
use crate::model::model;

/// The tapbacks, in the menu's order: the brain's `REACTIONS` (packages/brain/src/reactions.ts).
pub const REACTIONS: [&str; 8] = ["love", "like", "dislike", "laugh", "emphasize", "question", "yes", "no"];

pub fn is_tapback(r: &str) -> bool {
    REACTIONS.contains(&r)
}

/// A reaction's name: a tapback's, or the emoji itself.
pub fn name_of(r: &str) -> String {
    match r {
        "love" => "Love",
        "like" => "Like",
        "dislike" => "Dislike",
        "laugh" => "Haha",
        "emphasize" => "Emphasize",
        "question" => "Question",
        "yes" => "Yes",
        "no" => "No",
        other => other,
    }
    .to_string()
}

/// Each tapback's color, iMessage's: the system color nearest each of Messages' own glyphs.
pub fn color_of(t: &str, l: &Look) -> Hsla {
    let (day, night) = match t {
        "love" => (0xff2d55, 0xff375f),
        "like" | "dislike" => (0xff9500, 0xff9f0a),
        "laugh" => (0x32ade6, 0x64d2ff),
        "emphasize" | "no" => (0xff3b30, 0xff453a),
        "yes" => (0x34c759, 0x30d158),
        _ => (0xaf52de, 0xbf5af2),
    };
    gpui::rgb(if l.dark { night } else { day }).into()
}

/// A reaction drawn, `size` across as an emoji of that size is: a tapback as Messages draws it
/// (its own glyph from this Mac's system, else one drawn here in its color), or the emoji.
pub fn glyph(r: &str, size: f32, l: &Look) -> AnyElement {
    let s = px(size);
    if !is_tapback(r) {
        return div().flex_none().text_size(s).line_height(s).child(SharedString::from(r.to_string())).into_any_element();
    }
    if let Some(image) = crate::platform::tapbacks::glyph(r).or_else(|| own(r)) {
        // Its frame is larger than the glyph in it: the glyph fills `size`, as an emoji does.
        let frame = s / crate::platform::tapbacks::GLYPH;
        let at = (s - frame) / 2.;
        return div().flex_none().relative().size(s).child(gpui::img(image).absolute().left(at).top(at).size(frame)).into_any_element();
    }
    let color = color_of(r, l);
    let word = |text: &'static str, at: f32| div().font_family(SANS).font_weight(FontWeight::BLACK).text_size(s * at).line_height(s * at * 0.9).text_color(color).child(text);
    match r {
        "love" | "like" | "dislike" => chat_marks::drawn(r, s, color).into_any_element(),
        "laugh" => div().size(s).flex().flex_col().items_center().justify_center().child(word("HA", 0.5)).child(word("HA", 0.5)).into_any_element(),
        "emphasize" => div().size(s).flex().items_center().justify_center().child(word("!!", 1.)).into_any_element(),
        _ => div().size(s).flex().items_center().justify_center().child(word("?", 1.)).into_any_element(),
    }
}

/// Yes and no, which Messages hasn't: drawn as its glyphs are (a round tube lit from above, in a
/// frame the size of theirs), so they sit in the same row as one family.
fn own(r: &str) -> Option<std::sync::Arc<gpui::Image>> {
    static HELD: OnceLock<[std::sync::Arc<gpui::Image>; 2]> = OnceLock::new();
    let [yes, no] = HELD.get_or_init(|| {
        let png = |b: &[u8]| std::sync::Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Png, b.to_vec()));
        [png(include_bytes!("tapbacks/yes.png")), png(include_bytes!("tapbacks/no.png"))]
    });
    match r {
        "yes" => Some(yes.clone()),
        "no" => Some(no.clone()),
        _ => None,
    }
}

/// A reaction on a bubble: a round badge ringed in the background (the user's in their ink), its
/// size the text's, as the bubble's is.
pub fn badge(r: &str, mine: bool, ink: Hsla, small: bool, l: &Look) -> gpui::Stateful<gpui::Div> {
    let (size, inner) = if small { (20., 11.) } else { (28., 14.) };
    let (round, ring) = (l.z(size), l.z(2.));
    div().id(SharedString::from(format!("badge-{r}-{mine}-{small}"))).tooltip(switch_ui::kit::tip(name_of(r)))
        .flex()
        .flex_none()
        .items_center()
        .justify_center()
        .relative()
        .size(round)
        // Its ring sits outside its size, as CSS's ring does: the user's in their ink, the agent's
        // in the background.
        .child(div().absolute().top(-ring).left(-ring).size(round + ring * 2.).rounded_full().bg(if mine { ink } else { l.bg }))
        .child(div().absolute().top_0().left_0().size(round).rounded_full().bg(l.bubble).flex().items_center().justify_center().child(glyph(r, inner * l.zoom, l)))
}

/// The reactions on a file, on its top corner on the side away from its message's, over the top
/// edge: two overlapped as a bubble's are. Its frame leaves `FILE_ROOM` above the file for them.
pub fn file_badges(reactions: &Reactions, right: bool, ink: Hsla, l: &Look) -> gpui::Div {
    div()
        .absolute()
        .top(px(0.))
        .flex()
        .gap(l.z(-4.))
        .map(|d| if right { d.left(l.z(6.)).flex_row_reverse() } else { d.right(l.z(6.)) })
        .when_some(reactions.agent.as_ref(), |d, r| d.child(badge(r, false, ink, false, l)))
        .when_some(reactions.user.as_ref(), |d, r| d.child(badge(r, true, ink, false, l)))
}

/// The room a file with reactions keeps above it: half a badge and its ring.
pub fn file_room(l: &Look) -> Pixels {
    l.z(16.)
}

/// The reactions on a bubble, on its top corner away from its side: two stacked as iMessage
/// stacks them, the user's over the agent's at the corner, so they never reach past a short
/// bubble's far side.
pub fn badges(reactions: &Reactions, right: bool, ink: Hsla, l: &Look) -> gpui::Div {
    div()
        .absolute()
        .top(l.z(-19.))
        .flex()
        .gap(l.z(-4.))
        .map(|d| if right { d.left(l.z(-14.)).flex_row_reverse() } else { d.right(l.z(-14.)) })
        .when_some(reactions.agent.as_ref(), |d, r| d.child(badge(r, false, ink, false, l)))
        .when_some(reactions.user.as_ref(), |d, r| d.child(badge(r, true, ink, false, l)))
}

struct Emoji {
    emoji: String,
    name: Vec<String>,
    tags: Vec<String>,
    order: i64,
}

fn words_of(s: &str) -> Vec<String> {
    s.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).map(str::to_string).collect()
}

/// Emoji by what they mean: emojibase's data (CLDR's names and keywords), read once.
fn all() -> &'static [Emoji] {
    static ALL: OnceLock<Vec<Emoji>> = OnceLock::new();
    ALL.get_or_init(|| {
        let raw: Vec<(String, String, Vec<String>, i64)> = serde_json::from_str(include_str!("emoji.json")).unwrap_or_default();
        raw.into_iter().map(|(emoji, label, tags, order)| Emoji { emoji, name: words_of(&label), tags: tags.iter().flat_map(|t| words_of(t)).collect(), order }).collect()
    })
}

/// 2 when a word of the list is the word typed, 1 when one starts with it.
fn fit(list: &[String], w: &str) -> i64 {
    if list.iter().any(|x| x == w) {
        2
    } else if list.iter().any(|x| x.starts_with(w)) {
        1
    } else {
        0
    }
}

fn score_of(e: &Emoji, words: &[String]) -> i64 {
    let mut total = 0;
    for w in words {
        let best = (fit(&e.name, w) * 2).max(fit(&e.tags, w));
        if best == 0 {
            return 0;
        }
        total += best;
    }
    // Its whole name typed ("fire", "eyes") first.
    if e.name.iter().all(|n| words.contains(n)) { total + 6 } else { total }
}

/// The emoji that fit what's typed, the closest first, then in the standard order.
pub fn find_emoji(typed: &str, most: usize) -> Vec<String> {
    let words = words_of(typed);
    if words.is_empty() {
        return vec![];
    }
    let mut found: Vec<(i64, i64, &str)> = all().iter().filter_map(|e| {
        let s = score_of(e, &words);
        (s > 0).then_some((s, e.order, e.emoji.as_str()))
    }).collect();
    found.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
    found.into_iter().take(most).map(|(_, _, e)| e.to_string()).collect()
}

/// As many as the tapbacks' row holds.
const MOST: usize = REACTIONS.len();

/// One of a message's files: its place among them, where it's served and its name.
#[derive(Clone)]
pub struct FileTarget {
    pub index: usize,
    pub route: String,
    pub name: String,
}

/// What the menu is open on: a message (`quote` and `file` none), words of it, or one of its files.
#[derive(Clone)]
pub struct Target {
    pub seq: u64,
    pub space: String,
    /// The words chosen, for the words' menu.
    pub quote: Option<String>,
    /// The file, for a file's menu: its own actions under the reactions.
    pub file: Option<FileTarget>,
    /// The user's reaction there now: choosing it again takes it off.
    pub mine: Option<String>,
    /// What it sits over.
    pub anchor: Bounds<Pixels>,
}

/// The menu closed: told after its own update, so the column can clear the words chosen.
pub struct Closed {
    /// A reaction or Reply was chosen: the words chosen go too, as the desktop's `done()` lets
    /// them go; shut otherwise (Esc, a press outside), they stay selected.
    pub chosen: bool,
}

impl gpui::EventEmitter<Closed> for ReactMenu {}

/// Edit chosen on the user's last message: the column puts it in the box.
pub struct EditAsked;

impl gpui::EventEmitter<EditAsked> for ReactMenu {}

/// The reactions menu, over a bubble or words in it.
pub struct ReactMenu {
    thread: Option<String>,
    pub target: Option<Target>,
    pub quote_revision: Option<u64>,
    pub quote_start: Option<u64>,
    search: Entity<Input>,
    lit: usize,
    /// What was typed when it was last drawn: typing anew lights the first found.
    seen: String,
}

impl ReactMenu {
    pub fn new(thread: Option<String>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let search = cx.new(|cx| {
            Input::new(
                InputOptions::default()
                    .placeholder("Search…")
                    .field_style(kit::field_style()),
                window,
                cx,
            )
        });
        // What's typed is read as it's drawn (the first found lit again when it changes), and the
        // menu is told of a change after the field's own update: never from inside it, where the
        // menu may be the one clearing the field.
        cx.observe(&search, |_, _, cx| cx.notify()).detach();
        ReactMenu { thread, target: None, quote_start: None, quote_revision: None, search, lit: 0, seen: String::new() }
    }

    /// What it's over moved.
    pub fn set_anchor(&mut self, b: Bounds<Pixels>, cx: &mut Context<Self>) {
        if let Some(t) = self.target.as_mut()
            && t.anchor != b
        {
            t.anchor = b;
            cx.notify();
        }
    }

    pub fn is_open(&self) -> bool {
        self.target.is_some()
    }

    /// Opens over a message (focusing the search) or over words of it (the first key typed goes
    /// to the search, so the words stay chosen till then).
    pub fn open(&mut self, target: Target, window: &mut Window, cx: &mut Context<Self>) {
        let words = target.quote.is_some();
        self.target = Some(target);
        self.quote_start = None;
        self.quote_revision = None;
        self.lit = 0;
        self.search.update(cx, |s, cx| {
            s.clear(ChangeOptions::default(), window, cx);
        });
        if !words {
            let s = self.search.clone();
            s.update(cx, |s, cx| s.focus(window, cx));
        }
        cx.notify();
    }

    pub fn close(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.shut(false, window, cx);
    }

    fn shut(&mut self, chosen: bool, window: &mut Window, cx: &mut Context<Self>) {
        // Its search goes with it: the focus doesn't stay on a field no longer drawn, where keys
        // would go nowhere (a popover's own leaves it with the page).
        if self.search.read(cx).field().read(cx).is_focused(window) {
            window.blur(cx);
        }
        if self.target.take().is_some() {
            self.search.update(cx, |s, cx| {
                s.clear(ChangeOptions::default(), window, cx);
            });
            cx.emit(Closed { chosen });
            cx.notify();
        }
    }

    fn typed(&self, cx: &App) -> String {
        // Enter can arrive before Input has mirrored the field's latest edit.
        self.search.read(cx).field().read(cx).value().to_string()
    }

    fn pick(&mut self, reaction: String, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(t) = self.target.clone() {
            let file = t.file.as_ref().map(|f| f.index);
            model(cx).update(cx, |m, cx| m.react(t.seq, reaction, t.mine.clone(), t.quote.clone(), file, cx));
        }
        self.shut(true, window, cx);
    }

    /// A file's action: open it, look at it, copy, download, show or share it.
    fn file_do(&mut self, what: crate::platform::files::Do, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(f) = self.target.as_ref().and_then(|t| t.file.clone()) {
            crate::platform::files::act(crate::platform::files::FileAsk { url: f.route, name: f.name, r#do: what }, cx).detach();
        }
        self.shut(true, window, cx);
    }

    /// Out of one space it shows in: it leaves this chat when that's the one, and stays in the rest.
    fn remove(&mut self, space: String, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(t) = self.target.clone() {
            model(cx).update(cx, |m, cx| m.remove_from(t.seq, &space, cx));
        }
        self.shut(true, window, cx);
    }

    /// The user's own message, unsent: a line saying so takes its place.
    fn unsend(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(t) = self.target.clone() {
            model(cx).update(cx, |m, cx| m.unsend(t.seq, cx));
        }
        self.shut(true, window, cx);
    }

    /// Their last message, to edit in the box.
    fn edit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.shut(true, window, cx);
        cx.emit(EditAsked);
    }

    /// What the user may still do to the message whole, within its ten minutes: unsend it, and
    /// edit it when it's their last in the space.
    fn changes(&self, t: &Target, cx: &App) -> (bool, bool) {
        if t.quote.is_some() || t.file.is_some() {
            return (false, false);
        }
        let b = &model(cx).read(cx).brain;
        let Some(line) = b.find_line(t.seq) else { return (false, false) };
        let mine = line.who == Who::User && !line.unsent && line.quiet.is_none() && now_ms() - line.time <= CHANGE_MS;
        if !mine {
            return (false, false);
        }
        let last = b.chats.get(&t.space).and_then(|c| c.lines.iter().rev().find(|l| l.who == Who::User && l.quiet.is_none()).map(|l| l.seq));
        let edit = self.thread.is_none() && last == Some(line.seq) && line.home == t.space && line.widget.is_none() && b.pending.iter().all(|p| p.space != t.space);
        (true, edit)
    }

    /// The words chosen, or the message whole, go to the box as what it replies to.
    fn reply(&mut self, parent: bool, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(t) = self.target.clone() {
            let to = match t.quote {
                Some(q) => Some(Reply::Quote { anchor: crate::brain::Anchor { start: self.quote_start, revision: self.quote_revision, ..Default::default() }, seq: t.seq, text: q, reply: None }),
                None => model(cx).read(cx).brain.find_line(t.seq).map(|l| Reply::whole(&l)),
            };
            if let Some(mut r) = to {
                if !parent && self.quote_start.is_some() && matches!(&r, Reply::Quote { .. }) {
                    r.place(0);
                }
                r.set_parent(parent);
                if parent {
                    crate::shell::Shell::update(cx, |s| s.discussion = Some((t.space, r)));
                } else {
                    crate::replying::attach(self.thread.as_deref().unwrap_or(&t.space), r, cx);
                }
            }
        }
        self.shut(true, window, cx);
    }

    /// Esc: clears what's typed, then closes it.
    pub fn escape(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.typed(cx).trim().is_empty() {
            self.close(window, cx);
        } else {
            self.search.update(cx, |s, cx| {
                s.clear(ChangeOptions::default(), window, cx);
            });
        }
    }

    // Input can change again before the next frame. Keys and drawing must agree on the highlight.
    fn sync_highlight(&mut self, typed: &str) {
        if self.seen != typed {
            self.seen = typed.to_string();
            self.lit = 0;
        }
    }

    /// A key while it's open: arrows move through what's found, Enter picks, Esc clears then closes;
    /// over words, the first letter typed goes to the search.
    pub fn key(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.target.is_none() {
            return false;
        }
        let typed = self.typed(cx);
        self.sync_highlight(&typed);
        let found = find_emoji(&typed, MOST);
        let k = e.keystroke.key.as_str();
        let step: Option<isize> = match k {
            "right" | "down" => Some(1),
            "left" | "up" => Some(-1),
            _ => None,
        };
        if let Some(st) = step
            && !found.is_empty()
            && !typed.trim().is_empty()
        {
            let at = self.lit.min(found.len() - 1) as isize;
            self.lit = ((at + st + found.len() as isize) % found.len() as isize) as usize;
            cx.notify();
            return true;
        }
        let focused = self.search.read(cx).field().read(cx).is_focused(window);
        // Enter in the search picks what's lit; on a key, it presses that key, as Space does.
        if k == "enter" && focused {
            if let Some(p) = found.get(self.lit.min(found.len().saturating_sub(1))) {
                self.pick(p.clone(), window, cx);
            }
            return true;
        }
        if !focused && crate::chatbox::printable(e, window.focused(cx).is_some()).is_some() {
            let s = self.search.clone();
            s.update(cx, |s, cx| s.focus(window, cx));
            let ch = e.keystroke.key_char.clone().unwrap_or_default();
            s.update(cx, |s, cx| {
                let v = format!("{}{ch}", s.get_value());
                s.set_value(v, ChangeOptions::default(), window, cx);
            });
            return true;
        }
        false
    }
}

fn round_key(id: impl Into<gpui::ElementId>, pressed: bool, l: &Look) -> gpui::Stateful<gpui::Div> {
    div()
        .id(id.into())
        .tab_index(0)
        .border_1()
        .border_color(gpui::transparent_black())
        .focus_visible(|s| s.border_color(l.ink3))
        .flex()
        .flex_none()
        .items_center()
        .justify_center()
        .size(px(32.))
        .rounded_full()
        .when(pressed, |d| d.bg(l.hover))
        .hover(switch_ui::kit::lit(&l))
}

impl Render for ReactMenu {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let Some(t) = self.target.clone() else { return div().into_any_element() };
        let l = Look::get(cx);
        let typed = self.typed(cx);
        self.sync_highlight(&typed);
        let found = find_emoji(&typed, MOST);
        let lit = self.lit.min(found.len().saturating_sub(1));
        let words = t.quote.is_some();
        let row: Vec<AnyElement> = if typed.trim().is_empty() {
            let mut keys: Vec<AnyElement> = REACTIONS
                .iter()
                .map(|r| {
                    let r = r.to_string();
                    let pick = r.clone();
                    round_key(SharedString::from(format!("tapback-{r}")), t.mine.as_deref() == Some(r.as_str()), &l)
                        .aria_label(name_of(&r))
                        .on_click(cx.listener(move |m, _, window, cx| m.pick(pick.clone(), window, cx)))
                        .child(glyph(&r, 16., &l))
                        .into_any_element()
                })
                .collect();
            if !words && let Some(mine) = t.mine.clone().filter(|m| !is_tapback(m)) {
                let pick = mine.clone();
                keys.push(
                    round_key("tapback-mine", true, &l)
                        .aria_label(mine.clone())
                        .on_click(cx.listener(move |m, _, window, cx| m.pick(pick.clone(), window, cx)))
                        .child(glyph(&mine, 16., &l))
                        .into_any_element(),
                );
            }
            keys
        } else {
            found
                .iter()
                .enumerate()
                .map(|(i, e)| {
                    let pick = e.clone();
                    round_key(SharedString::from(format!("emoji-{i}")), i == lit, &l)
                        .aria_label(e.clone())
                        .text_size(px(18.))
                        .on_click(cx.listener(move |m, _, window, cx| m.pick(pick.clone(), window, cx)))
                        .child(SharedString::from(e.clone()))
                        .into_any_element()
                })
                .collect()
        };
        let field = Input::root(&self.search, cx)
            .text_color(l.ink)
            .aria_label("Emoji")
            .h(px(28.))
            .w_full()
            .min_w_0()
            .rounded(px(4.))
            .border_1()
            // `focus:border-ink3`.
            .border_color(if self.search.read(cx).field().read(cx).is_focused(window) { l.ink3 } else { l.line2 })
            .bg(l.bg)
            .px(px(8.))
            .text_size(u(13.))
            .flex()
            .items_center();
        let search = div().flex().flex_col().gap(px(4.)).min_w(px(202.)).child(div().flex().items_center().gap(px(2.)).h(px(32.)).children(row)).child(field);
        // The spaces it shows in, when more than one: each a row to take it out of, this one first.
        let mut out = if words || t.file.is_some() { vec![] } else { model(cx).read(cx).removable(t.seq) };
        out.sort_by_key(|(id, _)| *id != t.space);
        let (unsend, edit) = self.changes(&t, cx);
        let mut rows: Vec<AnyElement> = {
            let m = model(cx).read(cx);
            out.iter()
                .map(|(id, name)| {
                    let st = m.derived.station(id);
                    let to = id.clone();
                    kit::button(SharedString::from(format!("remove-from-{id}")), Btn::Row, true, &l)
                        .h(u(28.))
                        .px(u(10.))
                        .on_click(cx.listener(move |m, _, window, cx| m.remove(to.clone(), window, cx)))
                        .child(switch_ui::marks::ring(&st.code, l.ink_of(&st), l.z(14.), l.bg, l.ink, id == crate::brain::HOME))
                        .child(SharedString::from(format!("Remove from {name}")))
                        .into_any_element()
                })
                .collect()
        };
        if edit {
            rows.push(
                kit::button("menu-edit", Btn::Row, true, &l)
                    .h(u(28.))
                    .px(u(10.))
                    .on_click(cx.listener(|m, _, window, cx| m.edit(window, cx)))
                    .child("Edit")
                    .into_any_element(),
            );
        }
        if unsend {
            rows.push(
                kit::button("menu-unsend", Btn::Row, true, &l)
                    .h(u(28.))
                    .px(u(10.))
                    .on_click(cx.listener(|m, _, window, cx| m.unsend(window, cx)))
                    .child("Undo Send")
                    .into_any_element(),
            );
        }
        let can_thread = t.file.is_none() && model(cx).read(cx).brain.find_line(t.seq).is_some_and(|line| {
            line.home == t.space && (t.quote.is_none() || self.quote_start.is_some())
        });
        if can_thread {
            rows.push(
                kit::button("menu-thread", Btn::Row, true, &l)
                    .h(u(28.))
                    .px(u(10.))
                    .on_click(cx.listener(|m, _, window, cx| m.reply(true, window, cx)))
                    .child("Thread")
                    .into_any_element(),
            );
        }
        // A file's: its actions, in their groups.
        let groups: Vec<Vec<AnyElement>> = match &t.file {
            Some(f) => crate::platform::files::actions(&f.route, &f.name)
                .into_iter()
                .map(|group| {
                    group
                        .into_iter()
                        .map(|(label, what)| {
                            kit::button(SharedString::from(format!("menu-file-{label}")), Btn::Row, true, &l)
                                .h(u(28.))
                                .px(u(10.))
                                .on_click(cx.listener(move |m, _, window, cx| m.file_do(what, window, cx)))
                                .child(label)
                                .into_any_element()
                        })
                        .collect()
                })
                .collect(),
            None => vec![],
        };
        let lines = rows.len() + groups.iter().map(Vec::len).sum::<usize>();
        let blocks = usize::from(!rows.is_empty()) + groups.len();
        // Over what it's on, centred; under it when there's no room above.
        let h = 74. + blocks as f32 + f32::from(u(28.).to_pixels(window.rem_size())) * lines as f32;
        let a = t.anchor;
        let above = a.top() - px(6. + h) > px(0.);
        let x = a.left() + a.size.width / 2.;
        let (corner, y) = if above { (Anchor::BottomCenter, a.top() - px(6.)) } else { (Anchor::TopCenter, a.bottom() + px(6.)) };
        let top = div()
            .flex()
            .items_start()
            .gap(px(2.))
            .p(px(4.))
            .child(
                kit::button("menu-reply", Btn::Flat, true, &l)
                    .h(px(32.))
                    .rounded_full()
                    .px(px(10.))
                    .text_color(l.ink)
                    .on_click(cx.listener(|m, _, window, cx| m.reply(false, window, cx)))
                    .aria_label(if words && self.quote_start.is_some() { "Quote" } else { "Reply" })
                    .child(if words && self.quote_start.is_some() { "Quote" } else { "Reply" }),
            )
            .child(search);
        let body = kit::float(&l)
            .id("react-menu")
            .flex()
            .flex_col()
            .occlude()
            .on_mouse_down_out(cx.listener(|m, _, window, cx| m.close(window, cx)))
            .child(top)
            .when(!rows.is_empty(), |d| d.child(div().flex().flex_col().border_t(px(l.w1)).border_color(l.line1).children(rows)))
            .children(groups.into_iter().map(|g| div().flex().flex_col().border_t(px(l.w1)).border_color(l.line1).children(g)));
        deferred(anchored().anchor(corner).position(point(x, y)).snap_to_window_with_margin(px(8.)).child(div().relative().child(body).child(crate::webview::covering()))).with_priority(2).into_any_element()
    }
}
