//! A space's chat (the desktop's `ui/space-chat.tsx`, `chat.tsx`'s lines, `runs.ts`,
//! `chat-asks.ts`, `scroll.tsx`, `timeline-*.ts`, `use-timeline-follow.ts`, `follow-end.ts`,
//! `use-read.ts`): its master thread as iMessage draws one, its asks in it where they were raised,
//! and the box as the whole bottom cell. gpui's list, virtualized, keeps to its latest as T3 Code's
//! timeline does: it opens at its end, follows new lines while it's there and stops once the user
//! scrolls up, shows Latest while it's away (a moment after leaving, at once gone), pages older
//! history in at the top without moving, and brings a line found (⌘F's, the palette's) into view.
//! On screen in the window the user is in, it's read to its latest reply. Words select across
//! bubbles and copy with ⌘C; selected in one bubble, a bar over them offers Reply and tapbacks.
//! Typing or pasting with no field taking it lands in the box; files dropped on it join the box.

use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::rc::Rc;
use std::sync::Arc;

use gpui::{
    AnyElement, App, Context, Entity, ExternalPaths, FocusHandle, Focusable, FontWeight,
    Hsla, InteractiveElement, IntoElement, KeyDownEvent, ListAlignment, ListOffset, ListState, MouseButton, ParentElement, Pixels, Render, ScrollHandle, SharedString,
    StatefulInteractiveElement, Styled, Window, actions, div, list, prelude::*, px,
};

use crate::attached;
use crate::brain::{HOME, Line, Pending, Quiet, Reply, Status, Who};
use crate::chat_marks;
use crate::chat_platform::{self, Do};
use crate::chatbox::{BoxEvent, BoxOptions, ChatBox, Sent};
use crate::follow::{self, Follow};
use crate::derive::typing_since;
use crate::items::ActionItem;
use switch_ui::kit::{self, Btn};
use switch_ui::look::{Look, u};
use crate::markdown::{Doc, OnLink, OnPicture};
use switch_ui::marks;
use crate::model::{Post, model};
use crate::nav::{Beat, Nav, Page};
use crate::quiet;
use crate::replying;
use crate::said::{self, Said, Shared};
use crate::tapback::{ReactMenu, Target};
use crate::time::{day_of, now_ms, same_day, time_of};

actions!(chat, [CopySelection]);

/// Lines from one side this close run together.
const RUN_MS: f64 = 5. * 60_000.;
/// A quiet this long puts the time over the next line.
const GAP_MS: f64 = 10. * 60_000.;
/// What the core ends a turn the user stopped on, and one the deploy paused.
const STOPPED: &str = "Stopped";
const PAUSED: &str = "Paused for an update";
/// How long after it's sent a message of the user's can be edited or unsent (the core's `CHANGE_MS`).
pub const CHANGE_MS: f64 = 10. * 60_000.;

/// How a line sits under the one before: in its run, apart, or after a gap with the time over it.
#[derive(Clone, Copy, PartialEq)]
pub enum Lead {
    Run,
    Apart,
    Gap(f64),
}

#[derive(Clone)]
enum Kind_ {
    Line(Arc<Line>),
    Pending(Pending),
    /// An ask where it was raised: open, its card; answered, its one line.
    Ask(Box<ActionItem>, bool),
    Typing,
}

#[derive(Clone)]
struct Entry {
    key: String,
    kind: Kind_,
    lead: Lead,
    /// The last of its run: it has the tail.
    tail: bool,
    /// Its place in the column's order, for the selection.
    order: u64,
    /// The chat turn whose answering of this line failed: Not Delivered under it.
    undelivered: Option<String>,
    /// What it draws, in brief: a change remeasures it.
    sig: u64,
}

/// Said, in a bubble: not a quiet line or a widget; by whom, and a peer's name.
fn said_of(k: &Kind_) -> Option<(Who, Option<&str>)> {
    match k {
        Kind_::Line(l) if l.quiet.is_none() && l.widget.is_none() && !l.unsent && !l.general().is_empty() => Some((l.who, l.from.as_deref())),
        Kind_::Pending(p) if !p.text.is_empty() => Some((Who::User, None)),
        _ => None,
    }
}

fn time_of_kind(k: &Kind_) -> Option<f64> {
    match k {
        Kind_::Line(l) => Some(l.time),
        _ => None,
    }
}

/// Each entry's lead and tail, as iMessage sets lines.
/// `shown`: the unsent lines opened to their words, and the edited ones to their earlier words.
fn runs(kinds: Vec<(String, Kind_, u64, Option<String>)>, shown: &HashSet<u64>) -> Vec<Entry> {
    let mut out: Vec<Entry> = Vec::with_capacity(kinds.len());
    let mut last: Option<f64> = None;
    for (i, (key, kind, order, undelivered)) in kinds.iter().enumerate() {
        let time = time_of_kind(kind);
        let lead = match time {
            Some(t) if last.is_none_or(|l| t - l >= GAP_MS) => Lead::Gap(t),
            _ => {
                let before = i.checked_sub(1).map(|j| &kinds[j].1);
                let run = match (said_of(kind), before.and_then(said_of)) {
                    (Some(a), Some(b)) if a == b => match (time, before.and_then(time_of_kind)) {
                        (Some(t), Some(bt)) => t - bt < RUN_MS,
                        _ => true,
                    },
                    _ => false,
                };
                if run { Lead::Run } else { Lead::Apart }
            }
        };
        if time.is_some() {
            last = time;
        }
        out.push(Entry { key: key.clone(), kind: kind.clone(), lead, tail: true, order: *order, undelivered: undelivered.clone(), sig: 0 });
    }
    for i in 0..out.len() {
        out[i].tail = out.get(i + 1).is_none_or(|n| n.lead != Lead::Run);
        let mut h = std::collections::hash_map::DefaultHasher::new();
        let e = &out[i];
        e.key.hash(&mut h);
        e.tail.hash(&mut h);
        e.undelivered.hash(&mut h);
        match e.lead {
            Lead::Run => 0u8.hash(&mut h),
            Lead::Apart => 1u8.hash(&mut h),
            Lead::Gap(t) => (t as u64).hash(&mut h),
        }
        match &e.kind {
            Kind_::Line(l) => {
                l.text.hash(&mut h);
                l.edited.hash(&mut h);
                l.was.hash(&mut h);
                l.unsent.hash(&mut h);
                shown.contains(&l.seq).hash(&mut h);
                l.attachments.len().hash(&mut h);
                l.mentions.hash(&mut h);
                l.removed.hash(&mut h);
                l.home.hash(&mut h);
                l.reactions.hash(&mut h);
                l.parts.hash(&mut h);
                l.files.hash(&mut h);
                l.reply_to.hash(&mut h);
                l.revision.hash(&mut h);
                l.backlinks.hash(&mut h);
                l.detail.hash(&mut h);
                l.model.hash(&mut h);
                l.from.hash(&mut h);
                format!("{:?}", l.quiet).hash(&mut h);
            }
            Kind_::Pending(p) => {
                p.failed.hash(&mut h);
                p.text.hash(&mut h);
                for f in &p.files {
                    (&f.id, &f.blob).hash(&mut h);
                }
                p.reply_to.hash(&mut h);
            }
            Kind_::Ask(item, open) => {
                open.hash(&mut h);
                format!("{item:?}").hash(&mut h);
            }
            Kind_::Typing => 2u8.hash(&mut h),
        }
        out[i].sig = h.finish();
    }
    out
}

/// Opens a link in the agent's words: another space's exchange, a page here, or the browser's.
pub fn on_link() -> OnLink {
    links(true)
}

/// A link in a reading window: as the chat's, but a citation's space opens nowhere (the desktop's
/// reading window moves its own page, which it doesn't show).
pub fn reading_on_link() -> OnLink {
    links(false)
}

fn links(cites: bool) -> OnLink {
    Rc::new(move |url: &str, _window: &mut Window, cx: &mut App| {
        if let Some(space) = crate::markdown::cited_space(url) {
            if cites {
                Nav::open(Page::Space(space), cx);
            }
        } else if url.starts_with('#') {
            // A footnote's own anchor: the words are all in the bubble.
        } else if url.starts_with("switchboard:") {
            crate::links::follow_link(url, cx);
        } else if crate::links::page_token(url).is_some() {
            // A page the brain published: in the reader.
            crate::links::open_page(url.to_string(), cx);
        } else if url.split_once(':').is_some_and(|(scheme, _)| matches!(scheme.to_ascii_lowercase().as_str(), "http" | "https" | "mailto")) {
            // Only the web and mail go to the system, as the desktop lets them (`bun/index.ts`).
            cx.open_url(url);
        }
    })
}

/// A picture in the agent's words: its file's menu on a right-click (a click opens it full screen).
pub fn on_picture() -> OnPicture {
    Rc::new(|src: &str, name: &str, menu: bool, window: &mut Window, cx: &mut App| {
        chat_platform::file(src, name, if menu { Do::Menu } else { Do::Look }, window, cx).detach();
    })
}

/// The time over a line after a gap ("Today 9:12 PM", "Friday, Nov 20 9:12 PM"): words of the page, as ⌘A and a drag take them (its line's
/// first run).
fn gap_time(t: f64, order: u64, sel: &switch_ui::select::Sel, l: &Look) -> gpui::Div {
    let day = if same_day(t, now_ms()) { "Today".to_string() } else { day_of(t) };
    let words = format!("{day} {}", time_of(t));
    div().pt(u(16.)).pb(u(8.)).flex().justify_center().text_size(u(11.)).line_height(u(14.)).font_weight(FontWeight::MEDIUM).text_color(l.ink2).child(crate::markdown::plain(&words, format!("gap.{order}"), (order, 0), sel))
}

fn text_hash(s: &str) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    s.hash(&mut h);
    h.finish()
}

/// The space's chat turn answering the user, when it ended with no reply and the user didn't stop
/// it (it failed, hit a limit, or was cut off; not paused for an update).
fn undelivered(b: &crate::brain::Brain, space: &str) -> Option<String> {
    let t = b.threads.get(&format!("space:{space}"))?;
    let unanswered = matches!(t.status, Status::Failed | Status::Limited) || (t.status == Status::Interrupted && t.result != STOPPED && t.result != PAUSED);
    (unanswered && !t.woken).then(|| t.id.clone())
}

/// What a line replies to: its own refs, and the item an older reply was on.
fn replies_to(line: &Line) -> Vec<Reply> {
    let mut out = line.reply_to.clone();
    if let Some(item) = &line.item
        && !out.iter().any(|r| matches!(r, Reply::Ask { id, .. } if id == item))
    {
        out.push(Reply::Ask { id: item.clone(), title: None, reply: None });
    }
    out
}

pub struct ChatView {
    root: Option<Reply>,
    space: String,
    list: ListState,
    entries: Vec<Entry>,
    seen: Option<u64>,
    docs: HashMap<u64, (u64, Rc<Doc>)>,
    sh: Shared,
    menu: Entity<ReactMenu>,
    pub chatbox: Entity<ChatBox>,
    /// The seq of the message being edited in the box.
    editing: Option<u64>,
    /// The unsent lines opened to their words, and the edited ones to their earlier words.
    shown: HashSet<u64>,
    typing: bool,
    /// Following its end, or let go (follow.rs).
    fl: Follow,
    /// The window's rem as last drawn, for the room a line's lead takes.
    rem: Pixels,
    /// Where the column was, and how many lines it held, when it last asked for older ones: asked
    /// again once it moves or changes, as a scroll asks, never on every frame (a refused page).
    asked: Option<(Pixels, usize)>,
    blip: Option<quiet::Open>,
    focus: FocusHandle,
    widgets: HashMap<String, Entity<crate::widgets::chat_widget::ChatWidget>>,
    cards: HashMap<String, Entity<crate::asks::card::AskCard>>,
    rows: HashMap<String, ScrollHandle>,
    /// The line last brought into view.
    target: Option<(u64, u64)>,
    /// The reply last marked read.
    read: Option<u64>,
    width: Rc<Cell<Pixels>>,
    retrying: bool,
    hovered: bool,
    /// Pictures that couldn't be had, as last counted.
    failures: usize,
    /// The row brought into view, to centre once it's laid out.
    centering: Option<usize>,
    /// The line picked from the keys (⌥↑), by seq: ↑ ↓ move, R replies, T reacts, C copies.
    picked: Option<u64>,
    /// ⌘R's numbers, by seq and whether it's the user's (its bubble on the right), 1 the first.
    hints: Vec<(u64, bool)>,
    /// Where the keys were before them, and the window they're in.
    hint_from: Option<FocusHandle>,
    hint_window: Option<gpui::AnyWindowHandle>,
    /// The next key while they show, ahead of every binding: a digit replies, any other puts them away.
    _hint_keys: gpui::Subscription,
}

impl ChatView {
    pub fn new(space: String, window: &mut Window, cx: &mut Context<Self>) -> Self {
        Self::in_post(space, None, window, cx)
    }

    pub fn in_post(space: String, root: Option<Reply>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let m = model(cx);
        cx.observe(&m, |_, _, cx| cx.notify()).detach();
        // A picture keeps the height it's drawn at while it comes, so its row needn't be measured
        // again as it lands: drawing it again is enough. One that can't be had is its name, shorter:
        // then the rows are measured again.
        cx.observe(&crate::pictures::Pictures::entity(cx), |this: &mut ChatView, _, cx| {
            let failures = crate::pictures::Pictures::failures(cx);
            if failures != this.failures {
                this.failures = failures;
                this.list.remeasure();
            }
            cx.notify();
        })
        .detach();
        let web = crate::widgets::media::WebPictures::entity(cx);
        cx.observe(&web, |_, _, cx| cx.notify()).detach();
        cx.observe(&Beat::entity(cx), |this: &mut ChatView, _, cx| {
            if this.typing {
                cx.notify();
            }
        })
        .detach();
        cx.observe_window_activation(window, |_, _, cx| cx.notify()).detach();
        // "Today" over a gap, and each line's stamp, turn with the clock.
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(std::time::Duration::from_secs(30)).await;
                if this.update(cx, |_, cx| cx.notify()).is_err() {
                    break;
                }
            }
        })
        .detach();
        let name = m.read(cx).brain.spaces.get(&space).map(|s| s.name.clone()).unwrap_or_else(|| "Chat".into());
        let placeholder = if space == HOME { "Talk to Switch…".to_string() } else { format!("Talk to Switch about {name}…") };
        let thread = root.as_ref().and_then(Reply::source).map(|seq| format!("post:{space}:{seq}"));
        let place = thread.clone().unwrap_or_else(|| format!("space:{space}"));
        let menu = cx.new(|cx| ReactMenu::new(thread, window, cx));
        cx.subscribe_in(&menu, window, |this: &mut ChatView, _, e: &crate::tapback::Closed, window, cx| {
            if e.chosen && this.sh.sel.entry().is_some() {
                this.sh.sel.clear();
            }
            // Its search and keys gone with it, the focus comes back to the column (the box keeps
            // its own): keys typed next go where a page's would.
            if !this.chatbox.read(cx).has_focus(window, cx) {
                window.focus(&this.focus, cx);
            }
            window.refresh();
            cx.notify();
        })
        .detach();
        cx.subscribe_in(&menu, window, |this: &mut ChatView, _, _: &crate::tapback::EditAsked, window, cx| {
            if let Some(text) = this.recall(cx) {
                this.chatbox.update(cx, |b, cx| {
                    b.put_text(text, window, cx);
                    b.focus(window, cx);
                });
            }
        })
        .detach();
        let placeholder = if root.is_some() { "Reply…".to_string() } else { placeholder };
        let chatbox = cx.new(|cx| ChatBox::new(BoxOptions { placeholder, place, attach: true, words_only: false }, window, cx));
        cx.subscribe_in(&chatbox, window, |this: &mut ChatView, _, e: &BoxEvent, window, cx| match e {
            BoxEvent::Send(sent) => this.send(sent, window, cx),
            BoxEvent::Recall => {
                if let Some(text) = this.recall(cx) {
                    this.chatbox.update(cx, |b, cx| b.put_text(text, window, cx));
                }
            }
            BoxEvent::Cancel => {
                this.editing = None;
                cx.notify();
            }
            BoxEvent::Pick => this.pick(-1, window, cx),
        })
        .detach();
        // Its box takes the focus as the space first opens.
        if Nav::entity(cx).read(cx).page == Page::Space(space.clone()) {
            chatbox.update(cx, |b, cx| b.focus(window, cx));
        }
        let list = ListState::new(0, ListAlignment::Bottom, px(800.));
        m.update(cx, |m, cx| m.want_chat(&space, cx));
        let sh = Shared::new(space.clone(), name, Some(menu.downgrade()));
        let weak = cx.weak_entity();
        let hint_keys = cx.intercept_keystrokes(move |e, window, cx| {
            weak.update(cx, |this, cx| this.hint_key(e, window, cx)).ok();
        });
        ChatView {
            root,
            space,
            fl: Follow::new(list.clone()),
            rem: px(16.),
            asked: None,
            list,
            entries: vec![],
            seen: None,
            docs: HashMap::new(),
            sh,
            menu,
            chatbox,
            editing: None,
            shown: HashSet::new(),
            typing: false,
            blip: None,
            focus: cx.focus_handle(),
            widgets: HashMap::new(),
            cards: HashMap::new(),
            rows: HashMap::new(),
            target: None,
            read: None,
            width: Rc::new(Cell::new(px(0.))),
            retrying: false,
            hovered: false,
            failures: 0,
            centering: None,
            picked: None,
            hints: vec![],
            hint_from: None,
            hint_window: None,
            _hint_keys: hint_keys,
        }
    }

    pub fn focus_box(&self, window: &mut Window, cx: &mut App) {
        let b = self.chatbox.clone();
        b.update(cx, |b, cx| b.focus(window, cx));
    }

    /// Back to the end, following it again: the user sent something, or pressed Latest.
    fn follow(&mut self, cx: &mut Context<Self>) {
        self.fl.follow();
        cx.notify();
    }

    /// The lines the keys can pick (a bubble's), by their row and seq.
    fn pickable(&self) -> Vec<(usize, u64)> {
        self.entries
            .iter()
            .enumerate()
            .filter_map(|(ix, e)| match &e.kind {
                Kind_::Line(l) if l.quiet.is_none() && l.widget.is_none() && (!l.general().is_empty() || !l.reply_to.is_empty() || l.item.is_some()) => Some((ix, l.seq)),
                _ => None,
            })
            .collect()
    }

    /// The line `by` places from the one picked (none picked: the last); past the last, the box.
    fn pick(&mut self, by: isize, window: &mut Window, cx: &mut Context<Self>) {
        let lines = self.pickable();
        let Some(last) = lines.len().checked_sub(1) else { return };
        let at = self.picked.and_then(|p| lines.iter().position(|(_, s)| *s == p));
        let to = match at {
            None => last as isize,
            Some(i) => i as isize + by,
        };
        if to > last as isize {
            self.unpick(cx);
            self.focus_box(window, cx);
            return;
        }
        let (ix, seq) = lines[to.max(0) as usize];
        self.picked = Some(seq);
        *self.sh.picked.borrow_mut() = Some(self.entries[ix].key.clone());
        if ix + 1 < self.entries.len() {
            self.fl.release();
        }
        self.list.scroll_to_reveal_item(ix);
        window.focus(&self.focus, cx);
        cx.notify();
    }

    fn unpick(&mut self, cx: &mut Context<Self>) {
        if self.picked.take().is_some() {
            *self.sh.picked.borrow_mut() = None;
            cx.notify();
        }
    }

    /// The line picked, with its row's key.
    fn picked_line(&self) -> Option<(Arc<Line>, String)> {
        let seq = self.picked?;
        self.entries.iter().find_map(|e| match &e.kind {
            Kind_::Line(l) if l.seq == seq => Some((l.clone(), e.key.clone())),
            _ => None,
        })
    }

    /// R or ↵ on the line picked: a reply to it whole in the box.
    fn reply_picked(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        let Some((line, _)) = self.picked_line() else { return };
        crate::replying::attach(&self.reply_key(), Reply::whole(&line), cx);
        self.unpick(cx);
    }

    /// ⌘R: a number beside each of the last nine messages on screen, 1 the newest, the keys with
    /// the column till the next one; again, they go.
    pub fn show_hints(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.hints.is_empty() {
            return self.cancel_hints(window, cx);
        }
        let view = self.list.viewport_bounds();
        let on_screen = |b: &gpui::Bounds<Pixels>| b.bottom() > view.top() && b.top() < view.bottom();
        let (bubbles, painted) = (self.sh.bubbles.borrow(), self.sh.painted.borrow());
        let hints: Vec<(u64, bool)> = self
            .pickable()
            .into_iter()
            .rev()
            .filter(|(_, seq)| painted.contains(seq) && bubbles.get(seq).is_some_and(|b| on_screen(b)))
            .filter_map(|(ix, seq)| match &self.entries[ix].kind {
                Kind_::Line(l) => Some((seq, l.who == Who::User)),
                _ => None,
            })
            .take(9)
            .collect();
        drop((bubbles, painted));
        if hints.is_empty() {
            return;
        }
        self.unpick(cx);
        self.hint_from = window.focused(cx);
        self.hint_window = Some(window.window_handle());
        self.hints = hints;
        self.sh.hinting.set(true);
        window.focus(&self.focus, cx);
        cx.notify();
    }

    /// The key after ⌘R, before any binding hears it: its digit's message whole in the box, its
    /// reply field with the cursor (as R on a line picked); any other key only puts the numbers away.
    fn hint_key(&mut self, e: &gpui::KeystrokeEvent, window: &mut Window, cx: &mut Context<Self>) {
        if self.hints.is_empty() || e.keystroke.is_modifier_key() {
            return;
        }
        if self.hint_window != Some(window.window_handle()) {
            return self.clear_hints(cx);
        }
        cx.stop_propagation();
        let m = &e.keystroke.modifiers;
        let chosen = if m.control || m.alt { None } else { e.keystroke.key.parse::<usize>().ok().and_then(|n| n.checked_sub(1)).and_then(|i| self.hints.get(i)).map(|h| h.0) };
        let line = chosen.and_then(|seq| {
            self.entries.iter().find_map(|e| match &e.kind {
                Kind_::Line(l) if l.seq == seq => Some(l.clone()),
                _ => None,
            })
        });
        match line {
            Some(line) => {
                self.clear_hints(cx);
                crate::replying::attach(&self.reply_key(), Reply::whole(&line), cx);
            }
            None => self.cancel_hints(window, cx),
        }
    }

    fn clear_hints(&mut self, cx: &mut Context<Self>) {
        if self.hints.is_empty() {
            return;
        }
        self.hints.clear();
        self.hint_from = None;
        self.sh.hinting.set(false);
        cx.notify();
    }

    /// The numbers away, the keys back where they were.
    fn cancel_hints(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let back = self.hint_from.take();
        self.clear_hints(cx);
        if let Some(f) = back {
            window.focus(&f, cx);
        }
    }

    /// The numbers, each beside its bubble's first line on the side away from the column's edge,
    /// in the keys' own look.
    fn hint_marks(&self, l: &Look) -> Vec<AnyElement> {
        if self.hints.is_empty() {
            return vec![];
        }
        let view = self.list.viewport_bounds();
        let (gap, row) = (u(8.).to_pixels(self.rem), u(32.).to_pixels(self.rem));
        let bubbles = self.sh.bubbles.borrow();
        self.hints
            .iter()
            .enumerate()
            .filter_map(|(i, (seq, right))| {
                let b = bubbles.get(seq)?;
                // Beside the bubble's first line, or, scrolled partly away, its part still showing.
                let top = (b.top().max(view.top()).min(b.bottom() - row) - view.top()).min(view.size.height - row).max(px(0.));
                let d = div().absolute().top(top).h(row).flex().items_center().text_size(u(12.)).line_height(u(16.)).font_weight(FontWeight::NORMAL).text_color(l.ink3);
                let d = if *right { d.right(view.right() - b.left() + gap) } else { d.left(b.right() - view.left() + gap) };
                Some(d.child(SharedString::from((i + 1).to_string())).into_any_element())
            })
            .collect()
    }

    /// ⌫ on the line picked: out of this space, when it shows in another too.
    fn remove_picked(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        let Some((line, _)) = self.picked_line() else { return };
        let space = self.space.clone();
        if !model(cx).read(cx).removable(line.seq).iter().any(|(id, _)| *id == space) {
            return;
        }
        model(cx).update(cx, |m, cx| m.remove_from(line.seq, &space, cx));
        self.unpick(cx);
    }

    /// T on the line picked: the reactions menu over it.
    fn react_picked(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((line, _)) = self.picked_line() else { return };
        let Some(anchor) = self.sh.bubbles.borrow().get(&line.seq).copied() else { return };
        let space = self.space.clone();
        let mine = line.reactions.user.clone();
        self.menu.update(cx, |m, cx| m.open(Target { seq: line.seq, space, quote: None, file: None, mine, anchor }, window, cx));
    }

    /// C or ⌘C on the line picked: its words, as its Copy.
    fn copy_picked(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((line, key)) = self.picked_line() else { return };
        crate::platform::watch::copy_text(cx, line.general());
        *self.sh.copied.borrow_mut() = Some((key, std::time::Instant::now()));
        window.refresh();
        cx.notify();
    }

    /// Space or O on the line picked: it whole, with its detail, in its reading window.
    fn read_picked(&mut self, cx: &mut Context<Self>) {
        let Some((line, _)) = self.picked_line() else { return };
        crate::chat_platform::read(&self.sh.title, &crate::said::whole_of(&line.general(), line.detail.as_deref()), cx);
    }

    /// ↑ in the empty box: the user's last message here, to edit, unless it's still being sent.
    fn recall(&mut self, cx: &mut Context<Self>) -> Option<String> {
        if self.root.is_some() { return None; }
        let last = self.entries.iter().rev().find_map(|e| match &e.kind {
            Kind_::Line(l) if l.who == Who::User && l.widget.is_none() => Some(Some(l.clone())),
            Kind_::Pending(_) => Some(None),
            _ => None,
        })?;
        let line = last?;
        if line.home != self.space || line.unsent || now_ms() - line.time > CHANGE_MS {
            return None;
        }
        self.editing = Some(line.seq);
        self.chatbox.update(cx, |b, _| b.editing = true);
        cx.notify();
        Some(line.general())
    }

    fn reply_key(&self) -> String {
        self.root.as_ref().and_then(Reply::source).map(|seq| format!("post:{}:{seq}", self.space)).unwrap_or_else(|| self.space.clone())
    }

    fn send(&mut self, sent: &Sent, _window: &mut Window, cx: &mut Context<Self>) {
        self.chatbox.update(cx, |b, _| b.error = None);
        self.follow(cx);
        let space = self.space.clone();
        match self.editing.take() {
            None => {
                let mut reply_to = sent.reply_to.clone();
                if let Some(root) = &self.root {
                    reply_to.insert(0, root.clone());
                }
                model(cx).update(cx, |m, cx| m.post_message(Post { id: None, space: space.clone(), text: sent.text.clone(), dictated: sent.dictated.clone(), files: sent.files.clone(), attachments: vec![], reply_to }, cx));
                replying::clear(&self.reply_key(), cx);
            }
            Some(seq) => {
                self.chatbox.update(cx, |b, _| b.editing = false);
                let answer = model(cx).read(cx).edit_message(seq, sent.text.clone(), cx);
                let b = self.chatbox.downgrade();
                cx.spawn(async move |_, cx| {
                    if let Ok(Err(why)) = answer.await {
                        b.update(cx, |b, cx| {
                            b.error = Some(why);
                            cx.notify();
                        })
                        .ok();
                    }
                })
                .detach();
            }
        }
        cx.notify();
    }

    /// The entries as the brain has them now, put in the list where they changed.
    fn sync(&mut self, cx: &mut Context<Self>) {
        let m = model(cx);
        let space = self.space.clone();
        let needs = m.read(cx).brain.chats.get(&space).is_none_or(|c| (!c.loaded || c.stale) && !c.fetching);
        if needs {
            m.update(cx, |m, cx| m.want_chat(&space, cx));
        }
        // A line to bring into view: older pages come in until it's held.
        if self.root.is_none() && let Some(t) = crate::find::target(&space, cx) {
            let short = m.read(cx).brain.chats.get(&space).is_some_and(|c| c.more && c.lines.first().is_some_and(|f| f.seq > t));
            if short {
                m.update(cx, |m, cx| m.older_chat(&space, cx));
            }
        }
        let m = m.read(cx);
        let b = &m.brain;
        let root = self.root.as_ref().and_then(Reply::source);
        let since = typing_since(b, &space).filter(|_| root.is_none());
        let empty = vec![];
        let lines = b.chats.get(&space).map(|c| &c.lines).unwrap_or(&empty);
        let belongs = |refs: &[Reply]| root.is_none() || refs.iter().any(|r| r.parent() && r.source() == root);
        let side_lines: Vec<_>;
        let lines = if let Some(seq) = root {
            side_lines = lines.iter().filter(|l| l.seq == seq || belongs(&l.reply_to)).cloned().collect();
            &side_lines
        } else { lines };
        // Typing until its reply lands.
        let typing = since.is_some_and(|s| !lines.iter().any(|l| l.who == Who::Agent && l.time >= s));
        self.typing = typing;
        let undelivered = undelivered(b, &space);
        let open = if root.is_none() { b.items.open_in(&space) } else { vec![] };
        let closed = if root.is_none() { b.items.closed_in(&space) } else { vec![] };
        // A card is an open ask's: closed or gone, its card goes, so open again it's a fresh one
        // (ask-in-chat.tsx), whether or not its closed line was ever drawn.
        self.cards.retain(|id, _| open.iter().any(|i| &i.id == id));
        let mut h = std::collections::hash_map::DefaultHasher::new();
        b.chat_version(&space).hash(&mut h);
        typing.hash(&mut h);
        undelivered.hash(&mut h);
        format!("{open:?}{closed:?}").hash(&mut h);
        b.spaces.len().hash(&mut h);
        b.pending.len().hash(&mut h);
        let mut shown: Vec<u64> = self.shown.iter().copied().collect();
        shown.sort_unstable();
        shown.hash(&mut h);
        let ver = h.finish();
        if self.seen == Some(ver) {
            return;
        }
        self.seen = Some(ver);
        // The message the chat's turn answered: their last one here.
        let last_said = lines.iter().rev().find(|l| l.who == Who::User && l.widget.is_none() && l.home == space).map(|l| l.seq);
        // Lines, then what's sent and not yet in the log, with the asks where they were raised.
        let pending: Vec<&Pending> = b.pending.iter().filter(|p| p.space == space && belongs(&p.reply_to)).collect();
        let times: Vec<Option<f64>> = lines.iter().map(|l| Some(l.time)).chain(pending.iter().map(|_| None)).collect();
        let mut kinds: Vec<(String, Kind_, u64, Option<String>)> = vec![];
        for slot in crate::asks::chat::with_asks(&times, open, closed) {
            match slot {
                crate::asks::chat::Slot::Ask(item, open) => kinds.push((format!("ask:{}", item.id), Kind_::Ask(Box::new(item), open), 0, None)),
                crate::asks::chat::Slot::Line(i) if i < lines.len() => {
                    let l = &lines[i];
                    let nd = if Some(l.seq) == last_said { undelivered.clone() } else { None };
                    kinds.push((l.seq.to_string(), Kind_::Line(l.clone()), l.seq, nd));
                }
                crate::asks::chat::Slot::Line(i) => {
                    let n = i - lines.len();
                    let p = pending[n];
                    kinds.push((p.id.clone(), Kind_::Pending(p.clone()), u64::MAX / 2 + n as u64, None));
                }
            }
        }
        if typing {
            kinds.push(("typing".into(), Kind_::Typing, u64::MAX - 2, None));
        }
        let next = runs(kinds, &self.shown);
        let old = std::mem::take(&mut self.entries);
        // Where the column stands, by the line at its top: older lines coming in change that
        // line's lead (and which is first), and the list would put its top back at the start of
        // what changed; it stays where it was instead, less what the lead gained or lost.
        let rem = self.rem;
        let head = |e: &Entry, first: bool| -> Pixels {
            let lead = match e.lead {
                Lead::Run => px(2.),
                Lead::Apart => u(12.).to_pixels(rem),
                Lead::Gap(_) => u(16. + 14. + 8.).to_pixels(rem),
            };
            lead + if first { u(12.).to_pixels(rem) } else { px(0.) }
        };
        let top = self.list.logical_scroll_top();
        let held = (!self.fl.is_following()).then(|| old.get(top.item_ix).map(|e| (e.key.clone(), head(e, top.item_ix == 0), top.offset_in_item))).flatten();
        if old.is_empty() {
            self.list.reset(next.len());
        } else {
            let same = |a: &Entry, b: &Entry| a.key == b.key && a.sig == b.sig;
            let prefix = old.iter().zip(next.iter()).take_while(|(a, b)| same(a, b)).count();
            let max_suffix = old.len().min(next.len()) - prefix;
            let suffix = old.iter().rev().zip(next.iter().rev()).take(max_suffix).take_while(|(a, b)| same(a, b)).count();
            self.list.splice(prefix..old.len() - suffix, next.len() - prefix - suffix);
            if let Some((key, was, offset)) = held
                && let Some(ix) = next.iter().position(|e| e.key == key)
            {
                let now = head(&next[ix], ix == 0);
                self.list.scroll_to(ListOffset { item_ix: ix, offset_in_item: (offset + now - was).max(px(0.)) });
            }
        }
        let held: HashSet<u64> = next.iter().map(|e| e.order).chain([u64::MAX - 1]).collect();
        self.sh.sel.keep(&held);
        self.entries = next;
    }

    /// A found line brought into view, centred; it leaves the end.
    fn bring_into_view(&mut self, cx: &mut Context<Self>) {
        let target = crate::find::target_turn(&self.space, cx);
        if target == self.target {
            return;
        }
        let Some((t, _)) = target else {
            self.target = None;
            return;
        };
        let Some(ix) = self.entries.iter().position(|e| matches!(&e.kind, Kind_::Line(l) if l.seq == t)) else { return };
        self.target = target;
        self.fl.release();
        self.list.scroll_to(ListOffset { item_ix: ix, offset_in_item: px(0.) });
        self.centering = Some(ix);
        cx.notify();
    }

    /// Once the line brought into view is laid out where it now is, it's centred.
    fn center(&mut self, window: &mut Window) {
        let Some(ix) = self.centering else { return };
        match self.list.bounds_for_item(ix) {
            Some(b) => {
                self.centering = None;
                let view = self.list.viewport_bounds();
                crate::follow::scroll_by(&self.list, b.center().y - view.center().y);
                window.refresh();
            }
            None => window.request_animation_frame(),
        }
    }

    /// On screen in the window the user is in: read to its latest reply, here and on every device.
    fn mark_read(&mut self, window: &Window, cx: &mut Context<Self>) {
        if !window.is_window_active() || !self.fl.is_following() {
            return;
        }
        let at = model(cx).read(cx).brain.unread_at(&self.space);
        if let Some(seq) = at
            && self.read != Some(seq)
        {
            self.read = Some(seq);
            let space = self.space.clone();
            model(cx).update(cx, |m, cx| m.read(&space, seq, cx));
        }
    }

    /// An unsent line's words, or an edited one's earlier words, shown or put away.
    fn toggle(&mut self, seq: u64, cx: &mut Context<Self>) {
        if !self.shown.remove(&seq) {
            self.shown.insert(seq);
        }
        cx.notify();
    }

    fn doc(&mut self, seq: u64, text: &str) -> Rc<Doc> {
        let h = text_hash(text);
        if let Some((held, doc)) = self.docs.get(&seq)
            && *held == h
        {
            return doc.clone();
        }
        let doc = Rc::new(Doc::of(text));
        self.docs.insert(seq, (h, doc.clone()));
        doc
    }

    fn ink(&self, cx: &App) -> Hsla {
        let l = Look::get(cx);
        if self.space == HOME { l.home } else { l.ink_of(&model(cx).read(cx).derived.station(&self.space)) }
    }

    /// The column's width less its sides, for the room beside a bubble.
    /// The words' width in the column: 720 less its padding once the column is `@3xl` (48 rem),
    /// all of it less its padding below that, as the desktop's list is.
    fn col_width(&self, l: &Look) -> Pixels {
        let w = self.width.get();
        let wide = w >= l.z(768.);
        ((if wide { l.z(720.) } else { w }) - l.z(24.)).max(px(0.))
    }

    fn render_entry(&mut self, ix: usize, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let Some(e) = self.entries.get(ix).cloned() else { return div().into_any_element() };
        let l = Look::get(cx);
        let ink = self.ink(cx);
        let first = ix == 0;
        let last = ix + 1 == self.entries.len();
        let body: AnyElement = match &e.kind {
            Kind_::Typing => said::typing(&l),
            Kind_::Ask(item, open) => {
                let drawn = if *open {
                    let card = self.card(item, &e.key, window, cx);
                    crate::asks::chat::open(card, &l)
                } else {
                    crate::asks::chat::closed(item, &l, cx)
                };
                div().flex().flex_col().min_w_0().pt(u(12.)).child(drawn).into_any_element()
            }
            Kind_::Pending(p) => self.pending(p, &e, ink, &l, window, cx),
            Kind_::Line(line) => {
                let col = div().flex().flex_col().min_w_0();
                let col = match e.lead {
                    Lead::Run => col.pt(px(2.)),
                    Lead::Apart => col.pt(u(12.)),
                    Lead::Gap(t) => col.child(gap_time(t, e.order, &self.sh.sel, &l)),
                };
                col.child(self.line(line, &e, ink, &l, window, cx)).into_any_element()
            }
        };
        div()
            .w_full()
            .flex()
            .justify_center()
            .when(first, |d| d.pt(u(12.)))
            .when(last, |d| d.pb(u(12.)))
            .child(div().w_full().when(self.width.get() >= l.z(768.), |d| d.max_w(u(720.))).px(u(12.)).flex().flex_col().child(body))
            .into_any_element()
    }

    /// Sent, not yet in the log: dimmed, its files' names, and "Not sent" if the core said no (a
    /// click gives its words back to the box, to change and send again).
    fn pending(&mut self, p: &Pending, e: &Entry, ink: Hsla, l: &Look, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let mut col = div().flex().flex_col().min_w_0().map(|d| match e.lead {
            Lead::Run => d.pt(px(2.)),
            _ => d.pt(u(12.)),
        });
        if !p.text.is_empty() || !p.reply_to.is_empty() {
            col = col.child(said::said(
                Said {
                    who: Who::User,
                    ink,
                    text: &p.text,
                    detail: None,
                    dim: true,
                    streaming: false,
                    time: None,
                    seq: None,
                    tail: e.tail,
                    reactions: None,
                    reply_to: &p.reply_to,
                    here: Some(&self.space),
                    parts: &[],
                    model: None,
                    key: &e.key,
                    order: e.order,
                    doc: None,
                    width: Some(self.col_width(l)),
                },
                &self.sh,
                l,
                window,
                cx,
            ));
        }
        if !p.files.is_empty() {
            let row = self.rows.entry(e.key.clone()).or_default().clone();
            col = col.child(attached::sending(&p.files, !p.text.is_empty(), &e.key, &row, l, window, cx));
        }
        if p.failed {
            let (id, space) = (p.id.clone(), self.space.clone());
            let parent = p.reply_to.iter().find(|r| r.parent()).cloned();
            let place = parent.as_ref().and_then(Reply::source).map(|seq| format!("post:{space}:{seq}")).unwrap_or_else(|| format!("space:{space}"));
            col = col.child(
                kit::button(SharedString::from(format!("{}.notsent", e.key)), Btn::Bare, true, l)
                    .mt(u(4.))
                    .gap(u(6.))
                    .self_end()
                    .text_size(u(12.))
                    .text_color(l.red)
                    // Its words and files back in the box, to change and send again.
                    .on_click(move |_, _, cx| {
                        model(cx).update(cx, |m, _| m.restore(&id, &place));
                        replying::reload(if parent.is_some() { &place } else { &space }, cx);
                        if let Some(root) = &parent {
                            crate::shell::Shell::update(cx, |s| s.discussion = Some((space.clone(), root.clone())));
                        }
                    })
                    .child(marks::stop(px(12.), l))
                    .child("Not sent"),
            );
        }
        col.into_any_element()
    }

    fn line(&mut self, line: &Arc<Line>, e: &Entry, ink: Hsla, l: &Look, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let key = e.key.clone();
        let mut out = div().flex().flex_col().min_w_0();
        let right = line.who == Who::User;
        let shown = self.shown.contains(&line.seq);
        let unsent = line.unsent && line.quiet.is_none();
        // Unsent: a line saying so where it was, on its side, and its words under it on a click.
        if unsent {
            let seq = line.seq;
            let who = match line.who {
                Who::User => "You".to_string(),
                Who::Agent => "Switch".to_string(),
                Who::Peer => line.from.clone().unwrap_or_else(|| "An agent".into()),
            };
            out = out.child(
                kit::button(SharedString::from(format!("{key}.unsent")), Btn::Flat, true, l)
                    .self_center()
                    .my(u(4.))
                    .px(u(4.))
                    .text_size(u(12.))
                    .line_height(u(16.))
                    .font_weight(FontWeight::NORMAL)
                    .text_color(l.ink2)
                    .on_click(cx.listener(move |this, _, _, cx| this.toggle(seq, cx)))
                    .child(SharedString::from(format!("{who} unsent a message"))),
            );
            if !shown {
                return out.into_any_element();
            }
            out = out.child(div().h(u(4.)));
        }
        // Edited, opened: its earlier words over it, oldest first, dimmed.
        if line.edited && shown && !unsent && line.quiet.is_none() {
            for (i, was) in line.was.iter().enumerate() {
                let k = format!("{key}.was{i}");
                out = out.child(said::said(
                    Said {
                        who: line.who,
                        ink,
                        text: was,
                        detail: None,
                        dim: true,
                        streaming: false,
                        time: None,
                        seq: None,
                        tail: false,
                        reactions: None,
                        reply_to: &[],
                        here: Some(&self.space),
                        parts: &[],
                        model: None,
                        key: &k,
                        order: u64::MAX / 4 + line.seq * 16 + i as u64,
                        doc: None,
                        width: Some(self.col_width(l)),
                    },
                    &self.sh,
                    l,
                    window,
                    cx,
                ));
                out = out.child(div().h(px(2.)));
            }
        }
        if let Some(q) = &line.quiet {
            let weak = cx.entity().downgrade();
            let (k, text, time, quiet) = (key.clone(), line.text.clone(), line.time, q.clone());
            let open = Rc::new(move |anchor, _: &mut Window, cx: &mut App| {
                weak.update(cx, |this, cx| {
                    // A click on the blip that's open shuts it.
                    if this.blip.as_ref().is_some_and(|o| o.key == k) {
                        this.blip = None;
                    } else {
                        this.blip = Some(quiet::Open { key: k.clone(), anchor, text: text.clone(), time: Some(time), quiet: quiet.clone(), forgetting: false, error: None });
                    }
                    cx.notify();
                })
                .ok();
            });
            out = out.child(quiet::blip(&key, q, &line.text, e.order, &self.sh.sel, self.sh.blips.clone(), open, l));
        } else if let Some(w) = &line.widget {
            out = out.child(self.widget(&key, w, line.seq, cx));
        } else if !line.text.is_empty() || !line.reply_to.is_empty() || line.item.is_some() {
            let text = line.general();
            let doc = (line.who != Who::User).then(|| self.doc(line.seq, &text));
            let mut replies = replies_to(line);
            if self.root.is_some() { replies.retain(|r| !r.parent() || !r.reply().is_empty()); }
            // A peer's name over the first of its run, as a group chat names a sender.
            if line.who == Who::Peer
                && e.lead != Lead::Run
                && let Some(from) = &line.from
            {
                out = out.child(div().self_start().px(u(12.)).pb(px(2.)).text_size(u(12.)).line_height(u(16.)).text_color(l.ink2).child(from.clone()));
            }
            let mut passages = Vec::new();
            if !unsent {
                for range in line.backlinks.iter().filter(|b| b.2 && !b.4).filter_map(|b| b.3.as_ref()) {
                    if !passages.contains(range) { passages.push(range.clone()); }
                }
            }
            out = out.child(said::with_passages(
                passages,
                Said {
                    who: line.who,
                    ink,
                    text: &text,
                    detail: line.detail.as_deref(),
                    dim: unsent,
                    streaming: false,
                    time: Some(line.time),
                    seq: Some(line.seq),
                    tail: e.tail,
                    reactions: if unsent { None } else { Some(&line.reactions) },
                    reply_to: &replies,
                    here: Some(&self.space),
                    parts: &line.parts,
                    model: line.model.as_deref(),
                    key: &key,
                    order: e.order,
                    doc,
                    width: Some(self.col_width(l)),
                },
                &self.sh,
                l,
                window,
                cx,
            ));
        }
        if !unsent && self.root.is_none() && !line.backlinks.is_empty() {
            let mut links = div().flex().flex_wrap().items_center().gap(u(4.)).map(|d| if right { d.self_end() } else { d.self_start() });
            let count = line.backlinks.iter().filter(|b| b.2).count();
            if count > 0 {
                let mut root = Reply::whole(line);
                root.set_parent(true);
                let dest = line.home.clone();
                let mut label = if count == 1 { "1 reply".to_string() } else { format!("{count} replies") };
                if line.backlinks.iter().any(|b| b.2 && b.4) { label.push_str(" · earlier version"); }
                links = links.child(
                    kit::button(SharedString::from(format!("{key}.thread")), Btn::Flat, true, l)
                        .text_color(ink).text_size(u(12.)).px(u(6.))
                        .on_click(move |_, _, cx| crate::shell::Shell::update(cx, |s| s.discussion = Some((dest.clone(), root.clone()))))
                        .child(label),
                );
            }
            for (seq, space, _, _, stale) in line.backlinks.iter().filter(|b| !b.2) {
                let name = model(cx).read(cx).brain.spaces.get(space).map(|s| s.name.clone()).unwrap_or_default();
                let (dest, post) = (space.clone(), *seq);
                links = links.child(
                    kit::button(SharedString::from(format!("{key}.link{post}")), Btn::Flat, true, l)
                        .text_color(l.ink2).text_size(u(12.)).px(u(6.))
                        .on_click(move |_, _, cx| Nav::open_at(dest.clone(), Some(post), cx))
                        .child(if *stale { format!("Quoted in {name} · earlier version") } else { format!("Quoted in {name}") }),
                );
            }
            out = out.child(links);
        }
        // Edited: a click shows the words it had before, or puts them away.
        if line.edited && line.quiet.is_none() && !unsent {
            let seq = line.seq;
            let label = "Edited";
            out = out.child(
                kit::button(SharedString::from(format!("{key}.edited")), Btn::Flat, true, l)
                    .mt(u(4.))
                    .map(|d| if right { d.self_end() } else { d.self_start() })
                    .px(u(4.))
                    .text_size(u(12.))
                    .line_height(u(16.))
                    .font_weight(FontWeight::NORMAL)
                    .text_color(l.ink2)
                    .on_click(cx.listener(move |this, _, _, cx| this.toggle(seq, cx)))
                    .aria_label(label)
                    .child(label),
            );
        }
        if !line.attachments.is_empty() {
            let row = self.rows.entry(key.clone()).or_default().clone();
            // Its files take reactions once it's in the log, as its words do.
            let react = (!unsent).then(|| attached::Reacting { seq: line.seq, files: line.files.clone(), ink, sh: self.sh.clone() });
            out = out.child(attached::attached(&line.attachments, crate::gallery::Mode::of(&line.gallery), line.who == Who::User, !line.general().is_empty(), &key, &row, react, l, window, cx));
        }
        if unsent {
            return out.into_any_element();
        }
        if let Some(thread) = &e.undelivered {
            let thread = thread.clone();
            let on = !self.retrying;
            out = out.child(
                kit::press(kit::button(SharedString::from(format!("{key}.nd")), Btn::Flat, on, l).mt(u(4.)).gap(u(6.)).self_end().text_color(l.red), on, cx.listener(move |this, _, _, cx| {
                    this.retrying = true;
                    let answer = model(cx).read(cx).retry(&thread, cx);
                    cx.spawn(async move |this, cx| {
                        let _ = answer.await;
                        this.update(cx, |this, cx| {
                            this.retrying = false;
                            cx.notify();
                        })
                        .ok();
                    })
                    .detach();
                    cx.notify();
                }))
                .aria_label("Not Delivered").child("Not Delivered")
                .child(chat_marks::not_delivered(px(14.), l)),
            );
        }
        let m = model(cx).read(cx);
        let also: Vec<(String, String, Hsla, String)> = line
            .spaces()
            .into_iter()
            .filter(|x| *x != self.space)
            .filter_map(|id| {
                let s = m.brain.spaces.get(&id)?;
                let st = m.derived.station(&id);
                Some((id.clone(), st.code.clone(), l.ink_of(&st), s.name.clone()))
            })
            .collect();
        if !also.is_empty() {
            out = out.child(
                div()
                    .mt(u(4.))
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap_x(u(12.))
                    .gap_y(u(4.))
                    .px(u(4.))
                    .text_size(u(12.))
                    .text_color(l.ink2)
                    .map(|d| if right { d.self_end() } else { d.self_start() })
                    .children(also.into_iter().map(|(id, code, sink, name)| {
                        let to = id.clone();
                        kit::button(SharedString::from(format!("{key}.also.{id}")), Btn::Flat, true, l)
                            .mx(u(-4.))
                            .px(u(4.))
                            .on_click(move |_, _, cx| Nav::open(Page::Space(to.clone()), cx))
                            .child(marks::ring(&code, sink, l.z(14.), l.bg, l.ink, id == HOME))
                            .child(name)
                    })),
            );
        }
        out.into_any_element()
    }

    /// An open ask's card, made once; its row is measured again as it changes.
    fn card(&mut self, item: &ActionItem, key: &str, window: &mut Window, cx: &mut Context<Self>) -> Entity<crate::asks::card::AskCard> {
        if let Some(c) = self.cards.get(&item.id) {
            return c.clone();
        }
        let c = crate::asks::card::make(item.clone(), window, cx);
        // Its Reply attaches it to the space's box (replying.rs), whose reply field takes the cursor.
        c.update(cx, |c, _| {
            c.on_reply = Some(std::rc::Rc::new(|item: &ActionItem, _: &mut Window, cx: &mut App| {
                crate::replying::attach(&item.space, crate::brain::Reply::Ask { id: item.id.clone(), title: Some(item.title.clone()), reply: None }, cx);
            }));
        });
        let k = key.to_string();
        cx.observe(&c, move |this: &mut ChatView, _, cx| {
            if let Some(ix) = this.entries.iter().position(|x| x.key == k) {
                this.list.remeasure_items(ix..ix + 1);
            }
            cx.notify();
        })
        .detach();
        self.cards.insert(item.id.clone(), c.clone());
        c
    }

    /// A widget in the chat (widgets/chat_widget.rs), made once per line; its row is measured again
    /// as what it draws changes.
    fn widget(&mut self, key: &str, w: &crate::brain::Shown, seq: u64, cx: &mut Context<Self>) -> AnyElement {
        if let Some(e) = self.widgets.get(key) {
            return e.clone().into_any_element();
        }
        let e = cx.new(|cx| crate::widgets::chat_widget::ChatWidget::new(w.clone(), seq, cx));
        let k = key.to_string();
        cx.observe(&e, move |this: &mut ChatView, _, cx| {
            if let Some(ix) = this.entries.iter().position(|x| x.key == k) {
                this.list.remeasure_items(ix..ix + 1);
            }
            cx.notify();
        })
        .detach();
        self.widgets.insert(key.to_string(), e.clone());
        e.into_any_element()
    }

    /// The words selected, when they're all in one bubble of this chat: the bar over them.
    fn words_bar(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(seq) = self.sh.sel.entry() else { return };
        let in_bubble = self.entries.iter().any(|e| matches!(&e.kind, Kind_::Line(l) if l.seq == seq && l.quiet.is_none() && l.widget.is_none()));
        let text = self.sh.sel.text().trim().to_string();
        let Some(anchor) = self.sh.sel.first_rect() else { return };
        if !in_bubble || text.is_empty() {
            return;
        }
        let mine = model(cx).read(cx).brain.part_of(seq, &text);
        let space = self.space.clone();
        let source = model(cx).read(cx).brain.find_line(seq);
        let start = source.as_ref().and_then(|line| self.sh.sel.quote_start(&line.text, &text));
        self.menu.update(cx, |m, cx| {
            m.open(Target { seq, space, quote: Some(text), file: None, mine, anchor }, window, cx);
            m.quote_start = start;
            m.quote_revision = source.as_ref().filter(|_| start.is_some()).map(|line| line.revision);
        });
    }

    /// Keys over the column with no field taking them: the scrolling keys move it; a letter typed,
    /// or ⌘V, goes to the box.
    fn key(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        // The column's keys, with it or a key in it focused; never a field's.
        if crate::follow::in_field(window) {
            return;
        }
        let k = &e.keystroke;
        let m = &k.modifiers;
        if m.control || m.alt {
            return;
        }
        let pressing = !self.focus.is_focused(window);
        // A message picked takes its own letters (R replies, T reacts…): they're its bindings',
        // which come after this listener, so none goes to the box meanwhile.
        if self.picked.is_some() && !crate::commands::primary(m) {
            return;
        }
        if self.typed_outside(e, pressing, window, cx) {
            return cx.stop_propagation();
        }
        // Enter and Space press the focused key.
        if pressing && matches!(k.key.as_str(), "enter" | "space") {
            return;
        }
        if self.fl.key(e) {
            cx.stop_propagation();
            cx.notify();
        }
    }

    /// Files dropped anywhere on the window join the box.
    pub fn drop_paths(&mut self, paths: &ExternalPaths, window: &mut Window, cx: &mut Context<Self>) {
        let chosen = crate::files::choose_paths(paths.paths());
        let b = self.chatbox.clone();
        b.update(cx, |b, cx| b.attach(chosen, window, cx));
    }

    /// A key no field took: a letter typed (Space too), or ⌘V, goes to the box, as it goes down.
    /// `pressing`: a button has the focus, so Space is its press, not a letter.
    pub fn typed_outside(&mut self, e: &KeyDownEvent, pressing: bool, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let k = &e.keystroke;
        let m = &k.modifiers;
        // Not with a popover open over the column: a blip's, or the reactions menu.
        if m.control || m.alt || self.blip.is_some() || self.menu.read(cx).is_open() {
            return false;
        }
        let b = self.chatbox.clone();
        if crate::commands::primary(m) && k.key == "v" && !m.shift {
            b.update(cx, |b, cx| b.paste_outside(window, cx));
            return true;
        }
        match crate::chatbox::printable(e, pressing) {
            Some(_) => {
                let key = k.clone();
                b.update(cx, |b, cx| b.typed(key, window, cx));
                true
            }
            None => false,
        }
    }

    /// A learned line's Undo: forgets the memory, putting back what it replaced.
    fn forget(&mut self, cx: &mut Context<Self>) {
        let Some(o) = self.blip.as_mut() else { return };
        let Quiet::Learned { id, restore } = o.quiet.clone() else { return };
        o.forgetting = true;
        o.error = None;
        let answer = model(cx).read(cx).forget(&id, &restore, cx);
        cx.spawn(async move |this, cx| {
            let got = answer.await;
            this.update(cx, |this, cx| {
                match got {
                    Ok(Ok(_)) => this.blip = None,
                    Ok(Err(why)) => {
                        if let Some(o) = this.blip.as_mut() {
                            o.forgetting = false;
                            o.error = Some(why);
                        }
                    }
                    Err(_) => {
                        if let Some(o) = this.blip.as_mut() {
                            o.forgetting = false;
                            o.error = Some("Can't reach the core".into());
                        }
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }
}

impl Focusable for ChatView {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl ChatView {
    fn body(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let l = Look::get(cx);
        self.sync(cx);
        self.center(window);
        // A space renamed: its box's placeholder and its reading windows' title follow.
        let name = model(cx).read(cx).brain.spaces.get(&self.space).map(|s| s.name.clone()).unwrap_or_else(|| "Chat".into());
        if name != self.sh.title {
            self.sh.title = name.clone();
            let placeholder = if self.space == HOME { "Talk to Switch…".to_string() } else { format!("Talk to Switch about {name}…") };
            self.chatbox.update(cx, |b, cx| {
                b.opts.placeholder = placeholder;
                cx.notify();
            });
        }
        if self.root.is_none() { self.bring_into_view(cx); }
        self.sh.sel.frame();
        let ready = model(cx).read(cx).brain.ready;
        // The agent typing is no message: "No messages" stays under its dots.
        let empty = ready && self.entries.iter().all(|e| matches!(e.kind, Kind_::Typing));
        let list = list(self.list.clone(), cx.processor(|this: &mut ChatView, ix, window, cx| this.render_entry(ix, window, cx))).size_full();
        let width = self.width.clone();
        let blip = self.blip.as_ref().map(|o| {
            let weak = cx.entity().downgrade();
            let close = Rc::new(move |_: &mut Window, cx: &mut App| {
                weak.update(cx, |this, cx| {
                    this.blip = None;
                    cx.notify();
                })
                .ok();
            });
            let weak = cx.entity().downgrade();
            let undo = Rc::new(move |_: &mut Window, cx: &mut App| {
                weak.update(cx, |this, cx| this.forget(cx)).ok();
            });
            quiet::popover(o, &self.sh.sel, close, undo, &l)
        });
        // Older history comes in within half a screen of the top.
        let top = -self.list.scroll_px_offset_for_scrollbar().y;
        if self.root.is_none() && top < self.list.viewport_bounds().size.height / 2. && self.asked != Some((top, self.entries.len())) {
            self.asked = Some((top, self.entries.len()));
            let space = self.space.clone();
            model(cx).update(cx, |m, cx| m.older_chat(&space, cx));
        }
        self.fl.settle(window);
        if self.root.is_none() { self.mark_read(window, cx); }
        // What floats keeps to what it's over as the column scrolls: a bubble, words chosen, a blip.
        let follow_to = self.menu.read(cx).target.as_ref().and_then(|t| match (&t.quote, &t.file) {
            (Some(_), _) => self.sh.sel.first_rect(),
            (None, Some(f)) => self.sh.files.borrow().get(&(t.seq, f.index)).copied(),
            (None, None) => self.sh.bubbles.borrow().get(&t.seq).copied(),
        });
        if let Some(b) = follow_to {
            self.menu.update(cx, |m, cx| m.set_anchor(b, cx));
        }
        if let Some(o) = self.blip.as_mut()
            && let Some(b) = self.sh.blips.borrow().get(&o.key)
        {
            o.anchor = *b;
        }
        let latest = self.fl.latest(window);
        let thumb = self.fl.thumb_shown(self.hovered).then(|| follow::thumb(&self.list, &l));
        // The keyboard gone elsewhere (a click in the box), nothing stays picked.
        if self.picked.is_some() && !self.focus.is_focused(window) && !self.menu.read(cx).is_open() {
            self.picked = None;
            *self.sh.picked.borrow_mut() = None;
        }
        // And ⌘R's numbers go with it.
        if !self.hints.is_empty() && !self.focus.is_focused(window) {
            self.hints.clear();
            self.hint_from = None;
            self.sh.hinting.set(false);
        }
        let hint_marks = self.hint_marks(&l);
        // The bubbles this frame draws, afresh.
        self.sh.painted.borrow_mut().clear();
        div()
            .key_context(if self.picked.is_some() { "Chat Picking" } else { "Chat" })
            .track_focus(&self.focus)
            .on_action(cx.listener(|this, _: &crate::commands::PickUp, window, cx| this.pick(-1, window, cx)))
            .on_action(cx.listener(|this, _: &crate::commands::PickDown, window, cx| this.pick(1, window, cx)))
            .on_action(cx.listener(|this, _: &crate::commands::ReplyPicked, window, cx| this.reply_picked(window, cx)))
            .on_action(cx.listener(|this, _: &crate::commands::ReactPicked, window, cx| this.react_picked(window, cx)))
            .on_action(cx.listener(|this, _: &crate::commands::CopyPicked, window, cx| this.copy_picked(window, cx)))
            .on_action(cx.listener(|this, _: &crate::commands::RemovePicked, window, cx| this.remove_picked(window, cx)))
            .on_action(cx.listener(|this, _: &crate::commands::ReadPicked, _, cx| this.read_picked(cx)))
            // Edit ▸ Copy, as ⌘C.
            // ⌘A and Edit ▸ Select All: the column's words.
            // ⌘V or Edit ▸ Paste with the column focused (no field): to the box, files and words.
            .on_action(cx.listener(|this, _: &ui_sdk::native::text_field::Paste, window, cx| {
                let b = this.chatbox.clone();
                b.update(cx, |b, cx| b.paste_outside(window, cx));
            }))
            .on_action(cx.listener(|this, _: &ui_sdk::native::text_field::SelectAll, window, _| {
                this.sh.sel.select_all();
                window.refresh();
            }))
            .on_action(cx.listener(|this, _: &ui_sdk::native::text_field::Copy, _, cx| {
                let t = this.sh.sel.text();
                if !t.is_empty() {
                    crate::platform::watch::copy_text(cx, t);
                }
            }))
            .on_action(cx.listener(|this, _: &CopySelection, _, cx| {
                let t = this.sh.sel.text();
                if !t.is_empty() {
                    crate::platform::watch::copy_text(cx, t);
                }
            }))
            .capture_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| {
                if this.menu.read(cx).is_open() && this.menu.update(cx, |m, cx| m.key(e, window, cx)) {
                    cx.stop_propagation();
                }
            }))
            .on_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| this.key(e, window, cx)))
            // A press anywhere, or the column scrolled, puts ⌘R's numbers away.
            .capture_any_mouse_down(cx.listener(|this, _: &gpui::MouseDownEvent, _, cx| this.clear_hints(cx)))
            .on_mouse_down_out(cx.listener(|this, _: &gpui::MouseDownEvent, _, cx| this.clear_hints(cx)))
            .on_scroll_wheel(cx.listener(|this, _: &gpui::ScrollWheelEvent, _, cx| this.clear_hints(cx)))
            // Esc clears the reactions menu's search, then closes it; closes a blip; else it's the
            // window's.
            .on_action(cx.listener(|this, _: &crate::commands::Escape, window, cx| {
                if this.menu.read(cx).is_open() {
                    this.menu.update(cx, |m, cx| m.escape(window, cx));
                } else if this.blip.take().is_some() {
                    cx.notify();
                } else if this.picked.is_some() {
                    // Esc from a line picked: back to the box.
                    this.unpick(cx);
                    this.focus_box(window, cx);
                } else {
                    cx.propagate();
                }
            }))
            .flex()
            .flex_col()
            .size_full()
            .min_h_0()
            .child(
                div()
                    .id(SharedString::from(format!("chat-{}", self.space)))
                    .relative()
                    .flex_1()
                    .min_h_0()
                    .on_hover(cx.listener(|this, h: &bool, _, cx| {
                        this.hovered = *h;
                        cx.notify();
                    }))
                    // A press on the column clears what's selected, and leaves any field.
                    .capture_any_mouse_down(cx.listener(|this, e: &gpui::MouseDownEvent, window, cx| {
                        if e.button == MouseButton::Left && !e.modifiers.shift && e.click_count == 1 {
                            this.sh.sel.clear();
                            if this.menu.read(cx).target.as_ref().is_some_and(|t| t.quote.is_some()) {
                                this.menu.update(cx, |m, cx| m.close(window, cx));
                            }
                        }
                    }))
                    // And takes the focus from any field, unless what's under it kept it (Latest
                    // leaves it in the box) or took it (a key of its own).
                    .on_any_mouse_down(cx.listener(|this, _: &gpui::MouseDownEvent, window, cx| {
                        if !window.default_prevented() {
                            window.focus(&this.focus, cx);
                        }
                    }))
                    .child(gpui::canvas(move |b, _, _| width.set(b.size.width), |_, _, _, _| {}).absolute().size_full())
                    .child(list)
                    .children(hint_marks)
                    .child({
                        let (view, up) = (self.list.clone(), cx.entity().downgrade());
                        let moved = cx.entity().downgrade();
                        switch_ui::select::drag_anywhere(
                            &self.sh.sel,
                            move || view.viewport_bounds(),
                            move |by, _, cx| {
                                moved
                                    .update(cx, |this, cx| {
                                        if by < px(0.) {
                                            this.fl.release();
                                        }
                                        crate::follow::scroll_by(&this.list, by);
                                        cx.notify();
                                    })
                                    .ok();
                            },
                            // The selection settles as the press is let go.
                            move |window, cx| {
                                up.update(cx, |this, cx| this.words_bar(window, cx)).ok();
                            },
                        )
                    })
                    .children(thumb.map(|t| div().absolute().top_0().left_0().size_full().child(t).child(crate::follow::thumb_cut())))
                    .when(empty, |d| {
                        d.child(div().absolute().top_0().left_0().size_full().flex().items_center().justify_center().text_size(u(13.)).text_color(l.ink2).child("No messages"))
                    })
                    .when(latest, |d| {
                        d.child(
                            div().absolute().right(u(16.)).bottom(u(12.)).child(crate::webview::cutting()).child(
                                kit::button("latest", Btn::Key, true, &l).aria_label("Jump to latest")
                                    .on_mouse_down(MouseButton::Left, |_, window, _| window.prevent_default())
                                    .on_click(cx.listener(|this, _, _, cx| this.follow(cx)))
                                    .child("Latest ↓"),
                            ),
                        )
                    }),
            )
            .child(self.chatbox.clone())
            .child(self.menu.clone())
            .children(blip)
    }
}

impl Render for ChatView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.rem = window.rem_size();
        crate::boundary::guard("chat", window, cx, |window, cx| self.body(window, cx).into_any_element())
    }
}

/// A raised key on its ledge (`kit::key_face`), as a UI SDK button's root draws it.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn key_look(part: ui_sdk::kernel::Part<ui_sdk::components::button::ButtonState>, l: &Look) -> ui_sdk::kernel::Part<ui_sdk::components::button::ButtonState> {
    let lit_face = gpui::linear_gradient(180., gpui::linear_color_stop(l.key_lit_top, 0.), gpui::linear_color_stop(l.key_lit_bottom, 1.));
    let (pressed, down) = (l.key_pressed, switch_ui::kit::sunk(l));
    part.h(u(22.))
        .px(u(8.))
        .flex()
        .items_center()
        .gap(u(6.))
        .rounded(u(4.))
        .border_1()
        .border_color(l.key_border)
        .bg(switch_ui::kit::key_fill(l))
        .shadow(switch_ui::kit::raised(l))
        .text_size(u(12.))
        .font_weight(FontWeight::MEDIUM)
        .text_color(l.ink)
        .hover(move |s| s.bg(lit_face))
        .active(move |s| s.mt(px(1.)).mb(px(-1.)).bg(pressed).shadow(down))
}
