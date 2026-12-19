//! A document read in its own window (Switch's catalog's Document, `widgets/house/document.rs`):
//! its words a section at a time down a centred column (a PDF's pages numbered), every word
//! selectable. A selection opens a popover under it: a word's dictionary senses and an article's
//! summary when its extension finds them, and Ask, which starts a thread about that passage; a
//! link to Wikipedia opens its article's summary there too. Threads live down the right: each its
//! passage (marked in the words, a click opens it) and its questions and answers, with a box to ask
//! the next, never in a space's chat. Highlights are washed in yellow. Esc closes the popover, then
//! the thread, then the window; ⌘D looks up what's selected, ⇧⌘H highlights it, Return asks about
//! it. What a thread settles its answer pins to the passage as a note, in the margin beside it (under
//! it when the window is narrow), with the notes other documents' threads made on the terms this one
//! mentions: a click opens the thread behind one, and each can be edited or deleted. Its contents
//! down the left, as a published page's outline: its own (a PDF's bookmarks, an EPUB's) or its
//! headings', the section being read marked; a click goes to one. Shown where there's room, ⌃⌘S
//! shows or hides it. Comments in the margin too, the user's in their space's ink and Switch's in
//! grey, each a thread: a selection's Comment (⌥⌘M) starts one, a click opens one to reply in,
//! resolve, or edit and delete one's own; resolved ones are folded away, shown again on demand.

use std::cell::RefCell;
use std::collections::HashMap;
use std::ops::Range;
use std::rc::Rc;

use gpui::{
    AnyElement, App, AppContext, Context, Entity, FocusHandle, Focusable, FontWeight, InteractiveElement, IntoElement, KeyDownEvent, ListAlignment,
    ListOffset, ListState, MouseButton, ParentElement, Pixels, Point, Render, SharedString, StatefulInteractiveElement, Styled, Task, WeakEntity, Window, anchored, deferred,
    div, img, list, point, prelude::*, px,
};
use serde_json::{Value, json};
use ui_sdk::components::input::{Textarea, TextareaOptions, TextareaSubmitShortcut};

use switch_ui::kit::{self, Btn};
use switch_ui::look::{Look, SANS, u};
use crate::markdown::{self, Doc, Mark};
use switch_ui::select::{Key, Sel};

/// Shows or hides the contents.
#[derive(Clone, Debug, PartialEq, Default, gpui::Action)]
#[action(namespace = switch)]
pub struct Contents;

/// An entry of the contents: its words, its level (2 or 3), its section, and which of the
/// section's headings with those words it is.
#[derive(Clone, Debug, PartialEq)]
struct Entry {
    title: String,
    level: u8,
    section: usize,
    nth: usize,
}

fn squash(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Whether a heading is an entry's: the same words, or one ends on the other's (a number before
/// a bookmark's, a chapter's name after its number).
fn heading_is(heading: &str, title: &str) -> bool {
    let (h, t) = (squash(heading).to_lowercase(), squash(title).to_lowercase());
    !h.is_empty() && !t.is_empty() && (h == t || h.ends_with(&format!(" {t}")) || t.ends_with(&format!(" {h}")))
}

/// The contents: the document's own when it has them, else its headings' top two levels (past a
/// lone h1, its title), when there are three or more, as a page's outline.
fn outline_of(given: &Value, heads: &[(usize, u8, String)]) -> Vec<Entry> {
    // A book's pages around its words: not where a reader goes.
    const MATTER: [&str; 10] = ["titlepage", "title page", "cover", "imprint", "colophon", "copyright", "uncopyright", "contents", "table of contents", "half title"];
    let own: Vec<(usize, u8, String)> = given
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|e| Some((e.get("section")?.as_u64()? as usize, if e.get("level").and_then(Value::as_u64) == Some(3) { 3 } else { 2 }, squash(str_of(e, "title")))))
        .filter(|(_, _, t)| !t.is_empty() && !MATTER.contains(&t.to_lowercase().as_str()))
        .collect();
    let nth_in = |list: &[(usize, u8, String)], i: usize, section: usize, title: &str| list[..i].iter().filter(|(s, _, t)| *s == section && heading_is(t, title)).count();
    if own.len() >= 2 {
        return own.iter().enumerate().map(|(i, (section, level, title))| Entry { title: title.clone(), level: *level, section: *section, nth: nth_in(&own, i, *section, title) }).collect();
    }
    let mut levels: Vec<u8> = heads.iter().map(|h| h.1).collect();
    let lone_h1 = levels.iter().filter(|l| **l == 1).count() == 1;
    if lone_h1 {
        levels.retain(|l| *l != 1);
    }
    let Some(top) = levels.into_iter().min() else { return vec![] };
    let out: Vec<Entry> = heads
        .iter()
        .enumerate()
        .filter(|(_, (_, level, text))| (*level == top || *level == top + 1) && !(lone_h1 && *level == 1) && !squash(text).is_empty())
        .map(|(i, (section, level, text))| Entry { title: squash(text), level: if *level == top { 2 } else { 3 }, section: *section, nth: nth_in(heads, i, *section, text) })
        .collect();
    if out.len() >= 3 { out } else { vec![] }
}

/// The tools a document's extension answers it with, by their names there.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Tools {
    pub content: String,
    pub define: String,
    pub ask: String,
    pub highlight: String,
    pub unhighlight: String,
    pub edit_note: String,
    pub delete_note: String,
    pub comment: String,
    pub edit_comment: String,
    pub delete_comment: String,
    pub resolve: String,
}

/// A passage, as its extension keeps it (W3C's text quote): its section, its words, and a little
/// of what's around them.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Quote {
    pub section: u64,
    pub exact: String,
    pub prefix: String,
    pub suffix: String,
}

impl Quote {
    fn of(v: &Value) -> Option<Quote> {
        let exact = v.get("exact")?.as_str()?.to_string();
        Some(Quote {
            section: v.get("section").and_then(Value::as_u64).unwrap_or(0),
            exact,
            prefix: v.get("prefix").and_then(Value::as_str).unwrap_or_default().to_string(),
            suffix: v.get("suffix").and_then(Value::as_str).unwrap_or_default().to_string(),
        })
    }

    fn json(&self) -> Value {
        json!({ "section": self.section, "exact": self.exact, "prefix": self.prefix, "suffix": self.suffix })
    }
}

#[derive(Clone, Debug, PartialEq)]
struct Message {
    user: bool,
    text: String,
    failed: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
struct Thread {
    id: String,
    quote: Option<Quote>,
    messages: Vec<Message>,
    waiting: bool,
}

/// A note pinned to a passage: what one of its threads settled, or (`from`) what another document's
/// thread settled about a term this one mentions.
#[derive(Clone, Debug, PartialEq)]
struct Note {
    id: String,
    term: String,
    text: String,
    url: Option<String>,
    quote: Quote,
    thread: Option<String>,
    /// The document it was written in and its title, when that's another.
    from: Option<(String, String)>,
}

impl Note {
    fn of(v: &Value, seen: bool) -> Option<Note> {
        Some(Note {
            id: str_of(v, "id").to_string(),
            term: str_of(v, "term").to_string(),
            text: str_of(v, "text").to_string(),
            url: v.get("url").and_then(Value::as_str).map(str::to_string),
            quote: Quote::of(v.get("quote")?)?,
            thread: v.get("thread").and_then(Value::as_str).map(str::to_string),
            from: seen.then(|| (str_of(v, "doc").to_string(), str_of(v, "source").to_string())),
        })
    }
}

/// A comment: the user's own (`mine`) or Switch's.
#[derive(Clone, Debug, PartialEq)]
struct Comment {
    id: String,
    mine: bool,
    text: String,
}

/// A comment thread on a passage: its comments, the first its start; `lost` when its words are
/// gone from the document.
#[derive(Clone, Debug, PartialEq)]
struct Remark {
    id: String,
    quote: Quote,
    lost: bool,
    resolved: bool,
    comments: Vec<Comment>,
}

impl Remark {
    fn of(v: &Value) -> Option<Remark> {
        Some(Remark {
            id: str_of(v, "id").to_string(),
            quote: Quote::of(v.get("quote")?)?,
            lost: v.get("lost").and_then(Value::as_bool).unwrap_or(false),
            resolved: v.get("resolved").and_then(Value::as_bool).unwrap_or(false),
            comments: v
                .get("comments")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|c| Comment { id: str_of(c, "id").to_string(), mine: str_of(c, "by") == "user", text: str_of(c, "text").to_string() })
                .collect(),
        })
    }

    /// Whether the user started it.
    fn mine(&self) -> bool {
        self.comments.first().is_some_and(|c| c.mine)
    }

    fn anchor(&self) -> String {
        format!("cm:{}", self.id)
    }
}

/// What the document's widget data says: its title, size, highlights, threads and notes.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Data {
    pub title: String,
    pub paged: bool,
    pub version: u64,
    pub highlights: Value,
    pub threads: Value,
    pub notes: Value,
    /// Notes from other documents on the terms this one mentions.
    pub seen: Value,
    /// Its comment threads, and the space it was opened from (whose ink the user's are in).
    pub comments: Value,
    pub space: String,
    pub open: String,
    /// The widget that shows a document, for opening another's.
    pub widget: String,
}

/// What a mark in the words is.
#[derive(Clone, Copy, PartialEq)]
enum Anchor {
    Highlight,
    Thread,
    Note,
    Comment,
}

/// A section's words, read once.
struct Section {
    label: Option<String>,
    doc: Rc<Doc>,
}

/// What a lookup found: a word's senses and an article's summary.
#[derive(Clone, Debug, Default)]
struct Found {
    word: String,
    senses: Vec<(String, String)>,
    dictionary: Option<String>,
    article: Option<Article>,
}

#[derive(Clone, Debug)]
struct Article {
    title: String,
    description: String,
    extract: String,
    url: String,
    thumbnail: Option<String>,
}

enum Looked {
    /// Not looked up: a passage, not a word.
    No,
    Looking,
    Found(Found),
    Failed,
}

/// The popover over a selection or a link.
struct Pop {
    /// Under what it's about; `top` is that thing's top, for when there's no room under it.
    at: Point<Pixels>,
    top: Pixels,
    quote: Option<Quote>,
    looked: Looked,
    ask: Entity<Textarea>,
    /// The box a comment on its passage is written in, once Comment is pressed.
    commenting: Option<Entity<Textarea>>,
    _task: Option<Task<()>>,
}

/// A question asked and not yet in the data.
#[derive(Clone)]
struct Asking {
    question: String,
    quote: Option<Quote>,
    failed: Option<String>,
}

pub struct Reader {
    app: String,
    doc: String,
    tools: Tools,
    data: Data,
    highlights: Vec<(String, Quote)>,
    threads: Vec<Thread>,
    sections: Vec<Section>,
    loaded: Option<u64>,
    loading: Option<Task<()>>,
    failed: Option<String>,
    list: ListState,
    sel: Sel,
    focus: FocusHandle,
    pop: Option<Pop>,
    /// The thread open in the panel; `None` lists them.
    open: Option<String>,
    opened_from_data: bool,
    asking: HashMap<String, Asking>,
    composer: Entity<Textarea>,
    /// Where each mark was drawn this frame, by what it names: for bringing a passage into view.
    drawn: Rc<RefCell<HashMap<String, (Key, Range<usize>)>>>,
    /// A passage to bring into view once it's drawn.
    reveal: Option<String>,
    hovered: bool,
    last_mouse: Point<Pixels>,
    /// An error from a highlight or a lookup's own call.
    note: Option<String>,
    /// The highlight the popover is over, which it can take away.
    held: Option<String>,
    /// The panel's own words, selectable apart from the document's.
    panel_sel: Sel,
    panel_scroll: gpui::ScrollHandle,
    notes: Vec<Note>,
    /// The run each mark was first drawn in, by what it names: where its notes go.
    placed: Rc<RefCell<HashMap<String, Key>>>,
    /// Where each marked passage's first line was drawn, for its note to stand level with it.
    spots: switch_ui::select::Spots,
    /// The note under the pointer, which offers Edit and Delete.
    over_note: Option<String>,
    /// The note being edited, and its box.
    editing: Option<(String, Entity<Textarea>)>,
    /// The notes' words, selectable apart from the rest.
    note_sel: Sel,
    /// The contents, and where its headings were laid out.
    outline: Vec<Entry>,
    heads: Rc<markdown::Heads>,
    /// Shown or hidden by hand; `None` where there's room.
    toc_open: Option<bool>,
    toc_scroll: gpui::ScrollHandle,
    /// The entry marked as read last frame.
    toc_at: Option<usize>,
    /// An entry being gone to, with the frames left to find its heading in.
    jump: Option<(usize, u8)>,
    /// The entry gone to, marked until the words scroll.
    pinned: Option<usize>,
    /// The words' scroll last frame.
    last_top: Pixels,
    remarks: Vec<Remark>,
    /// The comment thread open in the margin, and the box to reply in it.
    open_remark: Option<String>,
    reply: Option<(String, Entity<Textarea>)>,
    /// The comment under the pointer, which offers Edit and Delete when it's the user's.
    over_comment: Option<String>,
    /// The comment being edited, and its box.
    editing_comment: Option<(String, Entity<Textarea>)>,
    /// Resolved threads shown in the margin.
    show_resolved: bool,
}

const MEASURE: f32 = 680.;
const PANEL: f32 = 360.;
/// The margin's notes: their width and the room between them and the words.
const MARGIN: f32 = 240.;
/// The words' measure beside notes.
const BESIDE: f32 = 540.;
const GUTTER: f32 = 32.;
/// The contents' width.
const TOC: f32 = 232.;

fn new_id() -> String {
    format!("th-{}", uuid::Uuid::new_v4().simple().to_string().chars().take(10).collect::<String>())
}

fn str_of<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or_default()
}

/// At most `n` characters from the end of `s`.
fn tail(s: &str, n: usize) -> String {
    let chars: Vec<char> = s.chars().collect();
    chars[chars.len().saturating_sub(n)..].iter().collect()
}

fn head(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// Where a passage is in one run of words: all of it, or its part in this run when it spans runs
/// (its words split where a copy joins runs).
fn find(run: &str, q: &Quote) -> Option<Range<usize>> {
    let frags: Vec<&str> = q.exact.split(['\n', '\t']).map(str::trim).filter(|f| !f.is_empty()).collect();
    match frags.as_slice() {
        [] => None,
        [one] => {
            let hits: Vec<usize> = run.match_indices(one).map(|(i, _)| i).collect();
            let best = hits.iter().copied().find(|i| {
                let before = &run[..*i];
                !q.prefix.is_empty() && (before.ends_with(q.prefix.trim()) || q.prefix.trim().ends_with(before.trim()) && !before.trim().is_empty())
            });
            let at = best.or(hits.first().copied())?;
            Some(at..at + one.len())
        }
        [first, middle @ .., last] => {
            let t = run.trim_end();
            if t.ends_with(first) && t.len() >= first.len() {
                return Some(t.len() - first.len()..t.len());
            }
            if middle.iter().any(|m| run.trim() == *m) {
                let lead = run.len() - run.trim_start().len();
                return Some(lead..lead + run.trim().len());
            }
            let lead = run.len() - run.trim_start().len();
            run.trim_start().starts_with(last).then(|| lead..lead + last.len())
        }
    }
}

/// Where a note's words are in one run: the mention whose words either side are the quote's, or
/// the first when the quote keeps none.
fn place(run: &str, q: &Quote) -> Option<Range<usize>> {
    let exact = q.exact.trim();
    if exact.is_empty() {
        return None;
    }
    let squash = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
    let before = tail(&squash(&q.prefix), 12);
    let after = head(&squash(&q.suffix), 12);
    let mut hits = run.match_indices(exact).map(|(i, _)| i..i + exact.len());
    if before.is_empty() && after.is_empty() {
        return hits.next();
    }
    hits.find(|r| {
        let b = squash(&run[..r.start]);
        let a = squash(&run[r.end..]);
        (!before.is_empty() && (b.ends_with(&before) || b.is_empty())) || (!after.is_empty() && (a.starts_with(&after) || a.is_empty()))
    })
}

/// A selection short enough to look up: a few words, no sentence.
fn wordish(s: &str) -> bool {
    let t = s.trim();
    !t.is_empty() && t.chars().count() <= 48 && t.split_whitespace().count() <= 4 && !t.contains(". ")
}

fn is_wikipedia(url: &str) -> bool {
    url::Url::parse(url).ok().is_some_and(|u| u.host_str().is_some_and(|h| h.ends_with(".wikipedia.org")) && u.path().starts_with("/wiki/"))
}

impl Reader {
    pub fn new(app: String, doc: String, tools: Tools, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let web = crate::widgets::media::WebPictures::entity(cx);
        cx.observe(&web, |_, _, cx| cx.notify()).detach();
        let pictures = crate::pictures::Pictures::entity(cx);
        cx.observe(&pictures, |_, _, cx| cx.notify()).detach();
        let beat = crate::nav::Beat::entity(cx);
        cx.observe(&beat, |this: &mut Reader, _, cx| {
            if this.busy() {
                cx.notify();
            }
        })
        .detach();
        let me = cx.entity().downgrade();
        let composer = cx.new(|cx| Textarea::new(Self::box_options("Ask…", me, None), window, cx));
        Reader {
            app,
            doc,
            tools,
            data: Data::default(),
            highlights: vec![],
            threads: vec![],
            sections: vec![],
            loaded: None,
            loading: None,
            failed: None,
            list: ListState::new(0, ListAlignment::Top, px(1200.)),
            sel: Sel::new(),
            focus: cx.focus_handle(),
            pop: None,
            open: None,
            opened_from_data: false,
            asking: HashMap::new(),
            composer,
            drawn: Rc::default(),
            reveal: None,
            hovered: false,
            last_mouse: point(px(0.), px(0.)),
            note: None,
            held: None,
            panel_sel: Sel::new(),
            panel_scroll: gpui::ScrollHandle::new(),
            notes: vec![],
            placed: Rc::default(),
            spots: Rc::default(),
            over_note: None,
            editing: None,
            note_sel: Sel::new(),
            outline: vec![],
            heads: Rc::default(),
            toc_open: None,
            toc_scroll: gpui::ScrollHandle::new(),
            toc_at: None,
            jump: None,
            pinned: None,
            last_top: px(0.),
            remarks: vec![],
            open_remark: None,
            reply: None,
            over_comment: None,
            editing_comment: None,
            show_resolved: false,
        }
    }

    /// A box that asks on Return: the panel's (a thread's next question) or a popover's (a new
    /// thread about its passage).
    fn box_options(placeholder: &str, me: WeakEntity<Reader>, quote: Option<Quote>) -> TextareaOptions {
        TextareaOptions::default()
            .placeholder(placeholder.to_string())
            .rows(1)
            .auto_resize(true)
            .submit_shortcut(TextareaSubmitShortcut::Enter)
            .field_style(kit::field_style())
            .on_submit(move |value, _, window, cx| {
                let question = value.trim().to_string();
                if question.is_empty() {
                    return;
                }
                let quote = quote.clone();
                me.update(cx, |r, cx| r.submitted(question, quote, window, cx)).ok();
            })
    }

    fn busy(&self) -> bool {
        self.loading.is_some() || matches!(self.pop.as_ref().map(|p| &p.looked), Some(Looked::Looking)) || self.threads.iter().any(|t| t.waiting) || self.asking.values().any(|a| a.failed.is_none())
    }

    pub fn focus(&self) -> FocusHandle {
        self.focus.clone()
    }

    /// The widget's data as it is now: a change redraws, a new version reads the words again.
    pub fn take(&mut self, data: Data, cx: &mut Context<Self>) {
        if data == self.data {
            if self.loaded.is_none() && self.loading.is_none() && self.failed.is_none() {
                self.load(cx);
            }
            return;
        }
        let version_moved = data.version != self.data.version;
        self.highlights = data.highlights.as_array().into_iter().flatten().filter_map(|h| Some((str_of(h, "id").to_string(), Quote::of(h)?))).collect();
        self.threads = data
            .threads
            .as_array()
            .into_iter()
            .flatten()
            .map(|t| Thread {
                id: str_of(t, "id").to_string(),
                quote: t.get("quote").and_then(Quote::of),
                waiting: t.get("waiting").and_then(Value::as_bool).unwrap_or(false),
                messages: t
                    .get("messages")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .map(|m| Message { user: str_of(m, "role") == "user", text: str_of(m, "text").to_string(), failed: m.get("failed").and_then(Value::as_str).map(str::to_string) })
                    .collect(),
            })
            .collect();
        self.notes = data
            .notes
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|n| Note::of(n, false))
            .chain(data.seen.as_array().into_iter().flatten().filter_map(|n| Note::of(n, true)))
            .collect();
        self.remarks = data.comments.as_array().into_iter().flatten().filter_map(Remark::of).collect();
        if self.open_remark.as_ref().is_some_and(|o| !self.remarks.iter().any(|r| r.id == *o)) {
            self.open_remark = None;
        }
        self.placed.borrow_mut().clear();
        // What the data now holds is no longer only ours.
        let held: Vec<String> = self.threads.iter().map(|t| t.id.clone()).collect();
        self.asking.retain(|id, a| a.failed.is_some() || !held.contains(id) || self.threads.iter().find(|t| &t.id == id).is_some_and(|t| !t.messages.iter().any(|m| m.user && m.text == a.question)));
        if !self.opened_from_data && !data.open.is_empty() {
            self.opened_from_data = true;
            self.open = Some(data.open.clone());
            self.reveal = Some(data.open.clone());
        }
        self.data = data;
        if version_moved || (self.loaded.is_none() && self.loading.is_none()) {
            self.load(cx);
        }
        cx.notify();
    }

    /// Reads the document's words, a section at a time, off the main thread.
    fn load(&mut self, cx: &mut Context<Self>) {
        if self.tools.content.is_empty() || self.doc.is_empty() {
            return;
        }
        let version = self.data.version;
        let call = crate::model::model(cx).update(cx, |m, cx| m.call_checked(&self.app, &self.tools.content, json!({ "doc": self.doc }), cx));
        self.failed = None;
        self.loading = Some(cx.spawn(async move |this, cx| {
            let got = call.await;
            let read = match got {
                Ok(answer) => {
                    let sections = answer.pointer("/structuredContent/sections").cloned().unwrap_or(Value::Null);
                    let given = answer.pointer("/structuredContent/outline").cloned().unwrap_or(Value::Null);
                    let parsed = cx
                        .background_executor()
                        .spawn(async move {
                            let docs: Vec<(Option<String>, Doc)> = sections
                                .as_array()
                                .into_iter()
                                .flatten()
                                .map(|s| (s.get("label").and_then(Value::as_str).map(str::to_string), Doc::reading(str_of(s, "markdown"))))
                                .collect();
                            let heads: Vec<(usize, u8, String)> = docs.iter().enumerate().flat_map(|(i, (_, d))| d.headings().into_iter().map(move |(level, text)| (i, level, text))).collect();
                            (docs, outline_of(&given, &heads))
                        })
                        .await;
                    Ok(parsed)
                }
                Err(e) => Err(e),
            };
            this.update(cx, |r, cx| {
                r.loading = None;
                match read {
                    Ok((parsed, outline)) => {
                        let first = r.loaded.is_none();
                        let at = r.list.logical_scroll_top();
                        r.sections = parsed.into_iter().map(|(label, doc)| Section { label, doc: Rc::new(doc) }).collect();
                        r.outline = outline;
                        r.heads.at.borrow_mut().clear();
                        r.jump = None;
                        r.pinned = None;
                        r.list.reset(r.sections.len());
                        r.placed.borrow_mut().clear();
                        if !first {
                            r.list.scroll_to(at);
                        }
                        r.loaded = Some(version);
                    }
                    Err(e) => r.failed = Some(e),
                }
                cx.notify();
            })
            .ok();
        }));
    }

    fn call(&self, tool: &str, args: Value, cx: &mut Context<Self>) -> Task<Result<Value, String>> {
        crate::model::model(cx).update(cx, |m, cx| m.call_checked(&self.app, tool, args, cx))
    }

    /// The selection as a passage: its section, its words, and a little either side.
    fn quote(&self) -> Option<Quote> {
        let (from, to) = self.sel.range()?;
        let exact = self.sel.text();
        if exact.trim().is_empty() {
            return None;
        }
        let run = |k: Key| self.sel.runs(k..=k).into_iter().next().map(|(_, t)| t.to_string()).unwrap_or_default();
        let a = run(from.key);
        let b = run(to.key);
        Some(Quote {
            section: from.key.0,
            exact,
            prefix: tail(a.get(..from.offset).unwrap_or_default(), 40),
            suffix: head(b.get(to.offset..).unwrap_or_default(), 40),
        })
    }

    /// Where a popover goes: under the selection's last line.
    fn under_selection(&self) -> Option<(Point<Pixels>, Pixels)> {
        let (from, to) = self.sel.range()?;
        let start = if from.key == to.key { from.offset } else { 0 };
        let last = self.sel.rects(to.key, start..to.offset).into_iter().last().or_else(|| self.sel.first_rect())?;
        let top = self.sel.first_rect().map(|r| r.top()).unwrap_or(last.top());
        Some((point(last.left(), last.bottom() + px(6.)), top - px(6.)))
    }

    /// Opens the popover over what's selected, looking it up when it's a word or a name.
    fn pop_selection(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let (Some(quote), Some((at, top))) = (self.quote(), self.under_selection()) else { return };
        let term = quote.exact.trim().to_string();
        let lookup = wordish(&term).then(|| json!({ "term": term, "doc": self.doc }));
        self.open_pop(at, top, Some(quote), lookup, window, cx);
    }

    fn open_pop(&mut self, at: Point<Pixels>, top: Pixels, quote: Option<Quote>, lookup: Option<Value>, window: &mut Window, cx: &mut Context<Self>) {
        let me = cx.entity().downgrade();
        let ask = cx.new(|cx| Textarea::new(Self::box_options("Ask…", me, quote.clone()), window, cx));
        let (looked, task) = match lookup.filter(|_| !self.tools.define.is_empty()) {
            Some(args) => {
                let call = self.call(&self.tools.define.clone(), args, cx);
                let task = cx.spawn(async move |this, cx| {
                    let got = call.await;
                    this.update(cx, |r, cx| {
                        if let Some(p) = r.pop.as_mut() {
                            p.looked = match got {
                                Ok(a) => Looked::Found(found_of(a.get("structuredContent").unwrap_or(&Value::Null))),
                                Err(_) => Looked::Failed,
                            };
                        }
                        cx.notify();
                    })
                    .ok();
                });
                (Looked::Looking, Some(task))
            }
            None => (Looked::No, None),
        };
        self.pop = Some(Pop { at, top, quote, looked, ask, commenting: None, _task: task });
        self.held = None;
        cx.notify();
    }

    fn close_pop(&mut self, cx: &mut Context<Self>) -> bool {
        self.held = None;
        let had = self.pop.take().is_some();
        if had {
            cx.notify();
        }
        had
    }

    /// A link in the words: Wikipedia's opens its summary here; any other, the browser.
    fn link(&mut self, url: &str, window: &mut Window, cx: &mut Context<Self>) {
        if is_wikipedia(url) && !self.tools.define.is_empty() {
            let at = point(self.last_mouse.x, self.last_mouse.y + px(14.));
            let top = self.last_mouse.y - px(14.);
            self.open_pop(at, top, None, Some(json!({ "url": url, "doc": self.doc })), window, cx);
            return;
        }
        crate::chat::reading_on_link()(url, window, cx);
    }

    /// A question from a box: in the open thread, or a new one about the popover's passage (or
    /// the whole document).
    fn submitted(&mut self, question: String, quote: Option<Quote>, window: &mut Window, cx: &mut Context<Self>) {
        let from_pop = self.pop.is_some() && quote.is_some();
        let (thread, quote) = match (&self.open, from_pop) {
            (Some(open), false) => (open.clone(), None),
            _ => (new_id(), quote),
        };
        self.ask(thread, question, quote, cx);
        if from_pop {
            self.pop = None;
            self.sel.clear();
        } else {
            self.composer.update(cx, |t, cx| {
                t.clear(Default::default(), window, cx);
            });
        }
        cx.notify();
    }

    fn ask(&mut self, thread: String, question: String, quote: Option<Quote>, cx: &mut Context<Self>) {
        if self.tools.ask.is_empty() {
            return;
        }
        let mut args = json!({ "doc": self.doc, "thread": thread, "question": question });
        if let Some(q) = &quote {
            args["quote"] = q.json();
        }
        self.asking.insert(thread.clone(), Asking { question, quote, failed: None });
        self.open = Some(thread.clone());
        let call = self.call(&self.tools.ask.clone(), args, cx);
        cx.spawn(async move |this, cx| {
            let got = call.await;
            this.update(cx, |r, cx| {
                match got {
                    Ok(_) => {
                        r.asking.remove(&thread);
                    }
                    Err(e) => {
                        if let Some(a) = r.asking.get_mut(&thread) {
                            a.failed = Some(e);
                        }
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Highlights what's selected, or takes away the highlight it's in.
    fn highlight(&mut self, cx: &mut Context<Self>) {
        let Some(quote) = self.quote().or_else(|| self.pop.as_ref().and_then(|p| p.quote.clone())) else { return };
        if self.tools.highlight.is_empty() {
            return;
        }
        let call = self.call(&self.tools.highlight.clone(), json!({ "doc": self.doc, "quote": quote.json() }), cx);
        self.pop = None;
        self.sel.clear();
        // Shown at once; the data takes over when it comes.
        self.highlights.push((String::new(), quote));
        cx.spawn(async move |this, cx| {
            let got = call.await;
            this.update(cx, |r, cx| {
                r.note = got.err();
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    fn unhighlight(&mut self, id: &str, cx: &mut Context<Self>) {
        if self.tools.unhighlight.is_empty() || id.is_empty() {
            return;
        }
        let call = self.call(&self.tools.unhighlight.clone(), json!({ "doc": self.doc, "highlight": id }), cx);
        self.highlights.retain(|(h, _)| h != id);
        self.pop = None;
        cx.spawn(async move |this, cx| {
            let got = call.await;
            this.update(cx, |r, cx| {
                r.note = got.err();
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    fn open_thread(&mut self, id: &str, cx: &mut Context<Self>) {
        self.open = Some(id.to_string());
        self.reveal = Some(id.to_string());
        self.pop = None;
        cx.notify();
    }

    /// What's marked in a run of words: highlights in yellow, threads' passages in ink, the open
    /// one darker.
    fn marks(&self, l: &Look, mine: gpui::Hsla) -> markdown::Reading {
        let mut anchors: Vec<(String, Quote, gpui::Hsla, Anchor)> = vec![];
        // The passage of the note under the pointer, darker, as an open thread's is.
        let over = self.over_note.as_ref().and_then(|o| self.notes.iter().find(|n| n.id == *o)).map(|n| self.anchor_of(n));
        let wash_of = |id: &str, open: bool| l.ink3.opacity(if open || over.as_deref() == Some(id) { 0.34 } else if l.dark { 0.26 } else { 0.15 });
        // A note's own words first, so a highlight or a thread over them shows through.
        for n in &self.notes {
            let id = self.anchor_of(n);
            if id.starts_with("note:") {
                let wash = wash_of(&id, false);
                anchors.push((id, n.quote.clone(), wash, Anchor::Note));
            }
        }
        // Comments in their writer's ink, the open one or the one under the pointer darker; a
        // resolved one shown again unwashed, only placed. Before the highlights, so a highlighted
        // passage stays yellow under its comment.
        let over_remark = self.over_comment.as_ref().and_then(|c| self.remarks.iter().find(|r| r.comments.iter().any(|x| x.id == *c))).map(|r| r.id.clone());
        for r in self.shown_remarks().filter(|r| !r.lost) {
            let strong = self.open_remark.as_deref() == Some(r.id.as_str()) || over_remark.as_deref() == Some(r.id.as_str());
            let base = if r.mine() { mine } else { l.ink3 };
            let wash = if r.resolved { gpui::transparent_black() } else { base.opacity(if strong { 0.4 } else if l.dark { 0.28 } else { 0.2 }) };
            anchors.push((r.anchor(), r.quote.clone(), wash, Anchor::Comment));
        }
        let wash = if l.dark { l.yellow.opacity(0.28) } else { l.yellow.opacity(0.38) };
        for (id, q) in &self.highlights {
            anchors.push((id.clone(), q.clone(), wash, Anchor::Highlight));
        }
        let threads = self.threads.iter().filter_map(|t| Some((t.id.clone(), t.quote.clone()?))).chain(self.asking.iter().filter_map(|(id, a)| Some((id.clone(), a.quote.clone()?))));
        for (id, q) in threads {
            let open = self.open.as_deref() == Some(id.as_str());
            let wash = wash_of(&id, open);
            anchors.push((id, q, wash, Anchor::Thread));
        }
        let drawn = self.drawn.clone();
        let placed = self.placed.clone();
        markdown::Reading {
            marks: Box::new(move |key, text| {
                let mut out = vec![];
                for (id, q, wash, anchor) in &anchors {
                    if q.section != key.0 {
                        continue;
                    }
                    // A note's words are marked once: where they were first found.
                    let range = if *anchor == Anchor::Note {
                        if placed.borrow().get(id).is_some_and(|k| *k != key) {
                            continue;
                        }
                        place(text, q)
                    } else {
                        find(text, q)
                    };
                    if let Some(range) = range {
                        drawn.borrow_mut().insert(id.clone(), (key, range.clone()));
                        placed.borrow_mut().entry(id.clone()).or_insert(key);
                        let named = match anchor {
                            Anchor::Highlight => (!id.is_empty()).then(|| format!("hl:{id}")),
                            Anchor::Thread | Anchor::Note | Anchor::Comment => Some(id.clone()),
                        };
                        out.push(Mark { range, wash: *wash, id: named });
                    }
                }
                out
            }),
            on_mark: Rc::new(|_, _, _| {}),
            margin: None,
            spots: Some(self.spots.clone()),
            heads: (!self.outline.is_empty()).then(|| self.heads.clone()),
        }
    }

    /// What a note is drawn beside: its thread's passage when it's that, else its own words.
    fn anchor_of(&self, n: &Note) -> String {
        match &n.thread {
            Some(t) if n.from.is_none() && self.threads.iter().any(|th| th.id == *t && th.quote.as_ref() == Some(&n.quote)) => t.clone(),
            _ => format!("note:{}", n.id),
        }
    }

    /// Whether the margin has room beside the words, else notes go under their paragraph.
    fn margin_fits(&self, window: &Window) -> bool {
        let column = window.viewport_size().width - self.beside(window) - if self.toc_shown(window) { u(TOC).to_pixels(window.rem_size()) } else { px(0.) };
        column >= u(BESIDE * 0.9 + 64. + MARGIN + GUTTER).to_pixels(window.rem_size())
    }

    /// The threads' panel's width, when it's shown.
    fn beside(&self, window: &Window) -> Pixels {
        if self.panel_shown() { u(PANEL).to_pixels(window.rem_size()) } else { px(0.) }
    }

    /// Whether the contents are shown: as set by hand, else when the words keep a measure beside
    /// them (and their notes their margin).
    fn toc_shown(&self, window: &Window) -> bool {
        if self.outline.is_empty() {
            return false;
        }
        self.toc_open.unwrap_or_else(|| {
            let words = if !self.has_margin() { BESIDE + 64. } else { BESIDE * 0.9 + 64. + MARGIN + GUTTER };
            window.viewport_size().width - self.beside(window) >= u(TOC + words).to_pixels(window.rem_size())
        })
    }

    fn toggle_toc(&mut self, window: &Window, cx: &mut Context<Self>) {
        if self.outline.is_empty() {
            return;
        }
        self.toc_open = Some(!self.toc_shown(window));
        cx.notify();
    }

    /// Where an entry's heading was laid out last frame (`None` when it wasn't), and whether its
    /// section has it at all as far as it's been drawn.
    fn heading_at(&self, e: &Entry) -> (Option<Pixels>, bool) {
        let frame = self.heads.frame.get();
        let at = self.heads.at.borrow();
        let found = at.range((e.section as u64, 0)..=(e.section as u64, u32::MAX)).filter(|(_, (text, _, _))| heading_is(text, &e.title)).nth(e.nth).map(|(_, (_, y, f))| (*y, *f));
        match found {
            Some((y, f)) => ((f + 1 == frame).then_some(y), true),
            None => (None, false),
        }
    }

    /// Whether an entry's heading, found but not laid out last frame, left the column above it:
    /// it was last laid out in the column's upper half.
    fn went_above(&self, e: &Entry) -> bool {
        let view = self.list.viewport_bounds();
        let at = self.heads.at.borrow();
        at.range((e.section as u64, 0)..=(e.section as u64, u32::MAX)).filter(|(_, (text, _, _))| heading_is(text, &e.title)).nth(e.nth).is_some_and(|(_, (_, y, _))| *y < view.center().y)
    }

    /// Goes to an entry: its section first, then its heading once that's laid out.
    fn go_to(&mut self, i: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(e) = self.outline.get(i) else { return };
        self.list.scroll_to(ListOffset { item_ix: e.section, offset_in_item: px(0.) });
        self.jump = Some((i, 4));
        self.pinned = Some(i);
        self.pop = None;
        window.focus(&self.focus, cx);
        cx.notify();
    }

    /// A jump's next step, from where its heading was laid out last frame.
    fn jump_now(&mut self, window: &mut Window) {
        let Some((i, left)) = self.jump else { return };
        let Some(e) = self.outline.get(i).cloned() else {
            self.jump = None;
            return;
        };
        // Its heading; else, once its section's drawn, a line of its words alone (a PDF's heading
        // the size of its words).
        let y = match self.heading_at(&e) {
            (Some(y), _) => Some(y),
            (None, false) if left < 4 => self.line_at(&e),
            _ => None,
        };
        match y {
            Some(y) => {
                let view = self.list.viewport_bounds();
                crate::follow::scroll_by(&self.list, y - view.top() - u(16.).to_pixels(window.rem_size()));
                self.jump = None;
            }
            None if left == 0 => self.jump = None,
            None => self.jump = Some((i, left - 1)),
        }
        window.request_animation_frame();
    }

    /// Where a line that's only an entry's words was drawn in its section.
    fn line_at(&self, e: &Entry) -> Option<Pixels> {
        let s = e.section as u64;
        let (key, text) = self.sel.runs((s, 0)..=(s, u32::MAX)).into_iter().filter(|(_, t)| t.len() <= e.title.len() + 12 && heading_is(t, &e.title)).nth(e.nth)?;
        self.sel.rects(key, 0..text.len()).first().map(|r| r.top())
    }

    /// The entry being read: the last whose heading is above the column's top quarter (its
    /// section's top where the heading isn't found), the last at the end; the first above it, as a
    /// page's outline marks it.
    fn reading_at(&self, window: &Window) -> Option<usize> {
        if self.outline.is_empty() {
            return None;
        }
        if let Some(p) = self.pinned {
            return Some(p);
        }
        let max = self.list.max_offset_for_scrollbar().y;
        if max > px(0.) && -self.list.scroll_px_offset_for_scrollbar().y >= max - px(2.) {
            return Some(self.outline.len() - 1);
        }
        let top = self.list.logical_scroll_top().item_ix;
        let view = self.list.viewport_bounds();
        let line = view.top() + u(64.).to_pixels(window.rem_size()).min(view.size.height / 4.);
        let mut at = Some(0);
        for (i, e) in self.outline.iter().enumerate() {
            let passed = match self.heading_at(e) {
                (Some(y), _) => y <= line,
                (None, true) => e.section < top || (e.section == top && self.went_above(e)),
                // A bookmark on the page at the top: where its line is, when it's found.
                (None, false) if e.section == top => self.line_at(e).is_none_or(|y| y <= line),
                (None, false) => e.section < top,
            };
            if passed {
                at = Some(i);
            }
        }
        at
    }

    /// The contents scrolled so the entry being read stays in view, a third of the way down
    /// when it would leave the middle.
    fn toc_keep(&self, i: usize) {
        let h = &self.toc_scroll;
        let (Some(item), view) = (h.bounds_for_item(i), h.bounds()) else { return };
        let height = view.size.height;
        let at = item.top() - view.top();
        if at >= height * 0.15 && item.bottom() - view.top() <= height * 0.85 {
            return;
        }
        let content = at - h.offset().y;
        let to = (content - height / 3.).max(px(0.)).min(h.max_offset().y);
        h.set_offset(point(px(0.), -to));
    }

    /// The contents down the left: each entry a line or two (a level-3 one in from it), the one being read
    /// in ink on the track.
    fn contents(&self, at: Option<usize>, cx: &mut Context<Self>) -> AnyElement {
        let l = Look::get(cx);
        let me = cx.entity().downgrade();
        let rows = self.outline.iter().enumerate().map(|(i, e)| {
            let on = at == Some(i);
            let me = me.clone();
            div()
                .id(("reader-toc", i))
                .flex_none()
                .line_clamp(2)
                .text_ellipsis()
                .tooltip(switch_ui::kit::tip(e.title.clone()))
                .when(on, |d| d.font_weight(FontWeight::MEDIUM))
                .pl(u(if e.level == 3 { 20. } else { 10. }))
                .pr(u(12.))
                .py(u(4.))
                .border_l_2()
                .border_color(if on { l.ink } else { l.line1 })
                .text_size(u(13.))
                .line_height(u(18.))
                .text_color(if on { l.ink } else { l.ink2 })
                .cursor_pointer()
                .hover(switch_ui::kit::lit(&l))
                .on_click(move |_, window, cx| {
                    me.update(cx, |r, cx| r.go_to(i, window, cx)).ok();
                })
                .child(SharedString::from(e.title.clone()))
        });
        div()
            .id("reader-toc")
            .flex_none()
            .w(u(TOC))
            .h_full()
            .border_r(px(l.w1))
            .border_color(l.line1)
            .overflow_y_scroll()
            .track_scroll(&self.toc_scroll)
            .flex()
            .flex_col()
            .pl(u(12.))
            .pt(u(12.))
            .pb(u(40.))
            .children(rows)
            .into_any_element()
    }

    /// Whether anything goes in the margin: notes, or comment threads shown.
    fn has_margin(&self) -> bool {
        !self.notes.is_empty() || self.shown_remarks().next().is_some()
    }

    /// The comment threads shown: the open ones, and the resolved ones when they're asked for.
    fn shown_remarks(&self) -> impl Iterator<Item = &Remark> {
        self.remarks.iter().filter(|r| !r.resolved || self.show_resolved)
    }

    /// The user's ink: their space's, the document's.
    fn mine_ink(&self, cx: &App) -> gpui::Hsla {
        let l = Look::get(cx);
        let space = if self.data.space.is_empty() { crate::brain::HOME } else { self.data.space.as_str() };
        if space == crate::brain::HOME { l.home } else { l.ink_of(&crate::model::model(cx).read(cx).derived.station(space)) }
    }

    /// What goes beside each of a section's blocks: the notes and comment threads whose words are
    /// in it; a thread whose words are gone, beside its section's first.
    fn margin(&self, l: &Look, window: &Window, cx: &mut Context<Self>) -> markdown::Margin {
        let wide = self.margin_fits(window);
        let mut items: Vec<(String, Side)> = self.notes.iter().map(|n| (self.anchor_of(n), Side::Note(n.clone()))).collect();
        items.extend(self.shown_remarks().map(|r| (r.anchor(), Side::Remark(r.clone()))));
        let items = Rc::new(items);
        let placed = self.placed.clone();
        let shown = Rc::new(Shown {
            me: cx.entity().downgrade(),
            open: self.open.clone(),
            over: self.over_note.clone(),
            editing: self.editing.clone(),
            sel: self.note_sel.clone(),
            can_edit: !self.tools.edit_note.is_empty(),
            can_delete: !self.tools.delete_note.is_empty(),
            open_remark: self.open_remark.clone(),
            reply: self.reply.clone(),
            over_comment: self.over_comment.clone(),
            editing_comment: self.editing_comment.clone(),
            mine: self.mine_ink(cx),
            can_edit_comment: !self.tools.edit_comment.is_empty(),
            can_delete_comment: !self.tools.delete_comment.is_empty(),
            can_resolve: !self.tools.resolve.is_empty(),
        });
        let l = *l;
        let spots = self.spots.clone();
        // How far down the notes beside the words reach so far, each laid out below the last.
        let floor: Rc<std::cell::Cell<Option<Pixels>>> = Rc::default();
        let first = std::cell::Cell::new(true);
        Box::new(move |order, keys, above, block, window, cx| {
            let mut here: Vec<(Key, usize)> = items
                .iter()
                .enumerate()
                .filter_map(|(i, (anchor, side))| {
                    if let Side::Remark(r) = side
                        && r.lost
                    {
                        return (r.quote.section == order && keys.start == switch_ui::select::WORDS).then_some(((order, keys.start), i));
                    }
                    let k = *placed.borrow().get(anchor)?;
                    (k.0 == order && keys.contains(&k.1)).then_some((k, i))
                })
                .collect();
            if here.is_empty() && !wide {
                return block;
            }
            let _ = above;
            here.sort_by_key(|(k, i)| (k.1, *i));
            let views: Vec<AnyElement> = here
                .iter()
                .map(|(_, i)| match &items[*i].1 {
                    Side::Note(n) => note_view(n, *i as u64, &shown, &l, window, cx),
                    Side::Remark(r) => remark_view(r, *i as u64, &shown, &l, window, cx),
                })
                .collect();
            if wide {
                // The notes stand beside the words, out of their flow: a note never moves them.
                let row = div().relative().mr(u(MARGIN + GUTTER)).child(block);
                if views.is_empty() {
                    return row.into_any_element();
                }
                let pinned = Pinned {
                    notes: here.iter().map(|(_, i)| items[*i].0.clone()).zip(views).collect(),
                    spots: spots.clone(),
                    floor: floor.clone(),
                    reset: first.replace(false),
                    gap: u(12.),
                    head: u(8.),
                };
                row.child(div().absolute().top_0().left_full().w(u(MARGIN + GUTTER)).pl(u(GUTTER)).child(pinned)).into_any_element()
            } else {
                div().flex().flex_col().child(block).child(div().mt(u(10.)).flex().flex_col().gap(u(10.)).children(views)).into_any_element()
            }
        })
    }

    /// Opens a comment thread in the margin, its reply box ready; again, closes it.
    fn toggle_remark(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        if self.open_remark.as_deref() == Some(id) {
            self.close_remark(window, cx);
            return;
        }
        self.open_remark = Some(id.to_string());
        self.editing_comment = None;
        self.pop = None;
        let resolved = self.remarks.iter().find(|r| r.id == id).is_some_and(|r| r.resolved);
        self.reply = (!resolved && !self.tools.comment.is_empty()).then(|| {
            let me = cx.entity().downgrade();
            let thread = id.to_string();
            let options = TextareaOptions::default().placeholder("Reply…".to_string()).rows(1).auto_resize(true).submit_shortcut(TextareaSubmitShortcut::Enter).field_style(kit::field_style()).on_submit(
                move |value, _, window, cx| {
                    let text = value.trim().to_string();
                    if !text.is_empty() {
                        me.update(cx, |r, cx| r.reply_to(&thread, text, window, cx)).ok();
                    }
                },
            );
            let field = cx.new(|cx| Textarea::new(options, window, cx));
            field.update(cx, |t, cx| t.focus(window, cx));
            (id.to_string(), field)
        });
        cx.notify();
    }

    fn close_remark(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        self.editing_comment = None;
        self.reply = None;
        let had = self.open_remark.take().is_some();
        if had {
            window.focus(&self.focus, cx);
            cx.notify();
        }
        had
    }

    /// A tool's call, its failure shown.
    fn act(&mut self, tool: String, args: Value, cx: &mut Context<Self>) {
        if tool.is_empty() {
            return;
        }
        let call = self.call(&tool, args, cx);
        cx.spawn(async move |this, cx| {
            let got = call.await;
            this.update(cx, |r, cx| {
                r.note = got.err();
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    /// Starts writing a comment on the popover's passage.
    fn start_comment(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.tools.comment.is_empty() {
            return;
        }
        let Some(p) = self.pop.as_mut() else { return };
        if p.quote.is_none() {
            return;
        }
        let me = cx.entity().downgrade();
        let options = TextareaOptions::default().placeholder("Comment…".to_string()).rows(1).auto_resize(true).submit_shortcut(TextareaSubmitShortcut::Enter).field_style(kit::field_style()).on_submit(
            move |value, _, window, cx| {
                let text = value.trim().to_string();
                if !text.is_empty() {
                    me.update(cx, |r, cx| r.post_comment(text, window, cx)).ok();
                }
            },
        );
        let field = cx.new(|cx| Textarea::new(options, window, cx));
        field.update(cx, |t, cx| t.focus(window, cx));
        p.commenting = Some(field);
        p.looked = Looked::No;
        cx.notify();
    }

    /// A new comment thread on the popover's passage, shown at once.
    fn post_comment(&mut self, text: String, window: &mut Window, cx: &mut Context<Self>) {
        let Some(quote) = self.pop.as_ref().and_then(|p| p.quote.clone()) else { return };
        let id = format!("cm-{}", uuid::Uuid::new_v4().simple().to_string().chars().take(12).collect::<String>());
        self.remarks.push(Remark { id: id.clone(), quote: quote.clone(), lost: false, resolved: false, comments: vec![Comment { id: id.clone(), mine: true, text: text.clone() }] });
        self.pop = None;
        self.held = None;
        self.sel.clear();
        window.focus(&self.focus, cx);
        let args = json!({ "doc": self.doc, "text": text, "quote": quote.json(), "id": id });
        self.act(self.tools.comment.clone(), args, cx);
    }

    fn reply_to(&mut self, thread: &str, text: String, window: &mut Window, cx: &mut Context<Self>) {
        let id = format!("cm-{}", uuid::Uuid::new_v4().simple().to_string().chars().take(12).collect::<String>());
        if let Some(r) = self.remarks.iter_mut().find(|r| r.id == thread) {
            r.comments.push(Comment { id: id.clone(), mine: true, text: text.clone() });
        }
        if let Some((_, field)) = &self.reply {
            field.update(cx, |t, cx| t.clear(Default::default(), window, cx));
        }
        let args = json!({ "doc": self.doc, "text": text, "thread": thread, "id": id });
        self.act(self.tools.comment.clone(), args, cx);
    }

    fn resolve(&mut self, thread: &str, resolved: bool, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(r) = self.remarks.iter_mut().find(|r| r.id == thread) {
            r.resolved = resolved;
        }
        self.close_remark(window, cx);
        let args = json!({ "thread": thread, "resolved": resolved });
        self.act(self.tools.resolve.clone(), args, cx);
    }

    fn start_edit_comment(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(c) = self.remarks.iter().flat_map(|r| &r.comments).find(|c| c.id == id) else { return };
        let me = cx.entity().downgrade();
        let comment = id.to_string();
        let options = TextareaOptions::default().default_value(c.text.clone()).rows(1).auto_resize(true).submit_shortcut(TextareaSubmitShortcut::Enter).field_style(kit::field_style()).on_submit(
            move |value, _, window, cx| {
                let text = value.trim().to_string();
                me.update(cx, |r, cx| r.save_comment(&comment, text, window, cx)).ok();
            },
        );
        let field = cx.new(|cx| Textarea::new(options, window, cx));
        field.update(cx, |t, cx| t.focus(window, cx));
        self.editing_comment = Some((id.to_string(), field));
        cx.notify();
    }

    fn save_comment(&mut self, id: &str, text: String, window: &mut Window, cx: &mut Context<Self>) {
        self.editing_comment = None;
        window.focus(&self.focus, cx);
        cx.notify();
        let Some(c) = self.remarks.iter_mut().flat_map(|r| r.comments.iter_mut()).find(|c| c.id == id) else { return };
        if text.is_empty() || text == c.text {
            return;
        }
        c.text = text.clone();
        self.act(self.tools.edit_comment.clone(), json!({ "comment": id, "text": text }), cx);
    }

    /// Deletes one of the user's comments; the first of a thread takes its thread.
    fn delete_comment(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        if self.remarks.iter().any(|r| r.id == id) {
            self.remarks.retain(|r| r.id != id);
            self.close_remark(window, cx);
        } else {
            for r in &mut self.remarks {
                r.comments.retain(|c| c.id != id);
            }
        }
        self.over_comment = None;
        self.act(self.tools.delete_comment.clone(), json!({ "comment": id }), cx);
    }

    /// A note's click: the thread behind it, here or in its own document; else its link.
    fn click_note(&mut self, id: &str, _window: &mut Window, cx: &mut Context<Self>) {
        let Some(n) = self.notes.iter().find(|n| n.id == id).cloned() else { return };
        match (&n.from, &n.thread, &n.url) {
            (Some((doc, _)), thread, _) => {
                let mut input = json!({ "doc": doc });
                if let Some(t) = thread {
                    input["thread"] = json!(t);
                }
                crate::widgets::window::open(crate::widgets::window::View { app: self.app.clone(), name: self.data.widget.clone(), input: Some(input) }, cx).detach();
            }
            (None, Some(t), _) => self.open_thread(t, cx),
            (None, None, Some(url)) => cx.open_url(url),
            (None, None, None) => {}
        }
    }

    fn start_edit(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(n) = self.notes.iter().find(|n| n.id == id) else { return };
        let me = cx.entity().downgrade();
        let note = id.to_string();
        let options = TextareaOptions::default()
            .default_value(n.text.clone())
            .rows(1)
            .auto_resize(true)
            .submit_shortcut(TextareaSubmitShortcut::Enter)
            .field_style(kit::field_style())
            .on_submit(move |value, _, _, cx| {
                let text = value.trim().to_string();
                me.update(cx, |r, cx| r.save_note(&note, text, cx)).ok();
            });
        let field = cx.new(|cx| Textarea::new(options, window, cx));
        field.update(cx, |t, cx| t.focus(window, cx));
        self.editing = Some((id.to_string(), field));
        cx.notify();
    }

    fn save_note(&mut self, id: &str, text: String, cx: &mut Context<Self>) {
        self.editing = None;
        cx.notify();
        let Some(n) = self.notes.iter_mut().find(|n| n.id == id) else { return };
        if text.is_empty() || text == n.text || self.tools.edit_note.is_empty() {
            return;
        }
        // Shown at once; the data takes over when it comes.
        n.text = text.clone();
        let call = self.call(&self.tools.edit_note.clone(), json!({ "note": id, "text": text }), cx);
        cx.spawn(async move |this, cx| {
            let got = call.await;
            this.update(cx, |r, cx| {
                r.note = got.err();
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn delete_note(&mut self, id: &str, cx: &mut Context<Self>) {
        if self.tools.delete_note.is_empty() {
            return;
        }
        let call = self.call(&self.tools.delete_note.clone(), json!({ "note": id }), cx);
        self.notes.retain(|n| n.id != id);
        self.over_note = None;
        cx.spawn(async move |this, cx| {
            let got = call.await;
            this.update(cx, |r, cx| {
                r.note = got.err();
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    /// The passage of what's to be revealed, brought to the middle of the column once drawn.
    fn reveal_now(&mut self) {
        let Some(id) = self.reveal.clone() else { return };
        let quote = self.threads.iter().find(|t| t.id == id).and_then(|t| t.quote.clone()).or_else(|| self.asking.get(&id).and_then(|a| a.quote.clone()));
        let Some(quote) = quote else {
            self.reveal = None;
            return;
        };
        let at = self.drawn.borrow().get(&id).cloned();
        match at.and_then(|(key, range)| self.sel.rects(key, range).into_iter().next()) {
            Some(rect) => {
                let view = self.list.viewport_bounds();
                let middle = view.top() + view.size.height / 3.;
                crate::follow::scroll_by(&self.list, rect.top() - middle);
                self.reveal = None;
            }
            None => {
                let ix = quote.section as usize;
                if ix < self.sections.len() {
                    self.list.scroll_to(ListOffset { item_ix: ix, offset_in_item: px(0.) });
                }
            }
        }
    }

    fn section(&mut self, ix: usize, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let l = Look::get(cx);
        let Some(s) = self.sections.get(ix) else { return div().into_any_element() };
        let doc = s.doc.clone();
        let label = s.label.clone().filter(|_| self.data.paged);
        let me = cx.entity().downgrade();
        let me2 = me.clone();
        let mut reading = self.marks(&l, self.mine_ink(cx));
        reading.margin = self.has_margin().then(|| self.margin(&l, window, cx));
        reading.on_mark = Rc::new(move |id: &str, window: &mut Window, cx: &mut App| {
            let id = id.to_string();
            me2.update(cx, |r, cx| {
                if let Some(h) = id.strip_prefix("hl:") {
                    // A click on a highlight offers to take it away.
                    let at = point(r.last_mouse.x, r.last_mouse.y + px(14.));
                    r.pop_highlight(h.to_string(), at, r.last_mouse.y - px(14.), window, cx);
                } else if let Some(n) = id.strip_prefix("note:") {
                    r.click_note(n, window, cx);
                } else if let Some(c) = id.strip_prefix("cm:") {
                    r.toggle_remark(c, window, cx);
                } else {
                    r.open_thread(&id, cx);
                }
            })
            .ok();
        });
        let on_link: markdown::OnLink = Rc::new(move |url: &str, window: &mut Window, cx: &mut App| {
            let url = url.to_string();
            me.update(cx, |r, cx| r.link(&url, window, cx)).ok();
        });
        let ctx = markdown::Ctx {
            id: format!("reader.{ix}"),
            order: ix as u64,
            sel: self.sel.clone(),
            on_link,
            on_picture: crate::chat::on_picture(),
            ink: None,
            cell: false,
            pictures: Default::default(),
            formulas: Default::default(),
            reading: Some(Rc::new(reading)),
        };
        let words = markdown::render(&doc, &ctx, &l, window, cx);
        let resolved = self.remarks.iter().filter(|r| r.resolved).count();
        let resolved_key = (ix == 0 && resolved > 0).then(|| {
            let me = cx.entity().downgrade();
            let label = if self.show_resolved { "Hide resolved".to_string() } else { format!("{resolved} resolved") };
            kit::press(kit::button("reader-resolved", Btn::Flat, true, &l), true, move |_, _, cx| {
                me.update(cx, |r, cx| {
                    r.show_resolved = !r.show_resolved;
                    r.placed.borrow_mut().clear();
                    cx.notify();
                })
                .ok();
            })
            .h(u(20.))
            .px(u(4.))
            .text_size(u(12.))
            .text_color(l.ink3)
            .child(SharedString::from(label))
        });
        let wide = !self.has_margin() || self.margin_fits(window);
        // Beside the contents the words sit by them, the room left over to their right.
        let by_toc = self.toc_shown(window);
        div()
            .w_full()
            .flex()
            .when(by_toc, |d| d.pl(u(16.)))
            .when(!by_toc, |d| d.justify_center())
            .child(
                div()
                    .w_full()
                    // Beside notes the words keep one measure, the panel open or not.
                    .max_w(u(if !self.has_margin() || !wide { MEASURE + 64. } else { BESIDE + 64. + MARGIN + GUTTER }))
                    .relative()
                    // Resolved comment threads, folded away: how many, a click shows them.
                    .when_some(resolved_key, |d, k| d.child(div().absolute().top(u(10.)).right(u(28.)).child(k)))
                    .px(u(32.))
                    .pt(if ix == 0 { u(40.) } else if label.is_some() { u(24.) } else { u(36.) })
                    .when(ix + 1 == self.sections.len(), |d| d.pb(u(96.)))
                    // A PDF's page: its number over its words, on a hairline.
                    .when_some(label, |d, label| {
                        d.child(
                            div()
                                .flex()
                                .justify_end()
                                .mb(u(16.))
                                .when(ix > 0, |d| d.pt(u(8.)).border_t(px(l.w2)).border_color(l.line2))
                                .text_size(u(11.))
                                .line_height(u(14.))
                                .text_color(l.ink3)
                                .child(SharedString::from(label)),
                        )
                    })
                    .child(words),
            )
            .into_any_element()
    }

    /// The popover offering to take a highlight away.
    fn pop_highlight(&mut self, id: String, at: Point<Pixels>, top: Pixels, window: &mut Window, cx: &mut Context<Self>) {
        let quote = self.highlights.iter().find(|(h, _)| *h == id).map(|(_, q)| q.clone());
        self.open_pop(at, top, quote, None, window, cx);
        if let Some(p) = self.pop.as_mut() {
            p.looked = Looked::No;
        }
        self.held = Some(id);
    }
}

/// A block's notes in the margin, each level with its passage's first line (`spots`, drawn just
/// before), below the one above it when they'd meet.
struct Pinned {
    notes: Vec<(String, AnyElement)>,
    spots: switch_ui::select::Spots,
    floor: Rc<std::cell::Cell<Option<Pixels>>>,
    /// The first in its section: what's above it is another section's.
    reset: bool,
    gap: gpui::Rems,
    /// Half a note's first line.
    head: gpui::Rems,
}

impl gpui::Element for Pinned {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<gpui::ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(&mut self, _: Option<&gpui::GlobalElementId>, _: Option<&gpui::InspectorElementId>, window: &mut Window, cx: &mut App) -> (gpui::LayoutId, ()) {
        let mut style = gpui::Style::default();
        style.size.width = gpui::relative(1.).into();
        (window.request_layout(style, [], cx), ())
    }

    fn prepaint(&mut self, _: Option<&gpui::GlobalElementId>, _: Option<&gpui::InspectorElementId>, bounds: gpui::Bounds<Pixels>, _: &mut (), window: &mut Window, cx: &mut App) {
        if self.reset {
            self.floor.set(None);
        }
        let rem = window.rem_size();
        let (gap, head) = (self.gap.to_pixels(rem), self.head.to_pixels(rem));
        // Top to bottom as their passages are, two in one run of words too.
        {
            let spots = self.spots.borrow();
            self.notes.sort_by(|(a, _), (b, _)| spots.get(a).zip(spots.get(b)).map(|(x, y)| x.partial_cmp(y).unwrap_or(std::cmp::Ordering::Equal)).unwrap_or(std::cmp::Ordering::Equal));
        }
        for (anchor, el) in &mut self.notes {
            let size = el.layout_as_root(gpui::size(gpui::AvailableSpace::Definite(bounds.size.width), gpui::AvailableSpace::MinContent), window, cx);
            let mut y = self.spots.borrow().get(anchor).map(|m| *m - head).unwrap_or(bounds.origin.y);
            if let Some(f) = self.floor.get() {
                y = y.max(f + gap);
            }
            el.prepaint_at(point(bounds.origin.x, y), window, cx);
            self.floor.set(Some(y + size.height));
        }
    }

    fn paint(&mut self, _: Option<&gpui::GlobalElementId>, _: Option<&gpui::InspectorElementId>, _: gpui::Bounds<Pixels>, _: &mut (), _: &mut (), window: &mut Window, cx: &mut App) {
        for (_, el) in &mut self.notes {
            el.paint(window, cx);
        }
    }
}

/// What stands in the margin: a note, or a comment thread.
enum Side {
    Note(Note),
    Remark(Remark),
}

/// What a margin's notes are drawn with.
struct Shown {
    me: WeakEntity<Reader>,
    open: Option<String>,
    over: Option<String>,
    editing: Option<(String, Entity<Textarea>)>,
    sel: Sel,
    can_edit: bool,
    can_delete: bool,
    open_remark: Option<String>,
    reply: Option<(String, Entity<Textarea>)>,
    over_comment: Option<String>,
    editing_comment: Option<(String, Entity<Textarea>)>,
    /// The user's ink.
    mine: gpui::Hsla,
    can_edit_comment: bool,
    can_delete_comment: bool,
    can_resolve: bool,
}

/// A note in the margin: its term, its words (or the box editing them), and the title of the
/// document it's from when that's another; Edit and Delete under the pointer.
fn note_view(n: &Note, order: u64, shown: &Shown, l: &Look, window: &mut Window, cx: &mut App) -> AnyElement {
    let over = shown.over.as_deref() == Some(n.id.as_str());
    let field = shown.editing.as_ref().filter(|(e, _)| *e == n.id).map(|(_, t)| t.clone());
    let open = n.from.is_none() && n.thread.is_some() && shown.open == n.thread;
    let act = |label: &'static str, id: String, delete: bool| {
        let me = shown.me.clone();
        kit::press(kit::button(SharedString::from(format!("reader-note-{label}-{id}")), Btn::Flat, true, l), true, move |_, window, cx| {
            cx.stop_propagation();
            me.update(cx, |r, cx| if delete { r.delete_note(&id, cx) } else { r.start_edit(&id, window, cx) }).ok();
        })
        .h(u(16.))
        .px(u(4.))
        .text_size(u(11.))
        .line_height(u(14.))
        .text_color(l.ink3)
        .child(label)
        .into_any_element()
    };
    // The term, and the document it's from where that's another (edited there, not here).
    let acts = over && field.is_none() && n.from.is_none() && (shown.can_edit || shown.can_delete);
    let head = div()
        .flex()
        .items_center()
        .gap(u(4.))
        .h(u(16.))
        .text_size(u(12.))
        .line_height(u(16.))
        .child(div().flex_none().max_w_full().truncate().font_weight(FontWeight::SEMIBOLD).text_color(l.ink).child(SharedString::from(n.term.clone())))
        .when_some(n.from.as_ref(), |d, (_, title)| {
            d.child(div().flex_none().text_color(l.ink3).child("·")).child(div().flex_1().min_w_0().truncate().text_color(l.ink2).underline().child(SharedString::from(format!("{title} ↗"))))
        })
        .when(n.url.is_some() && n.thread.is_none(), |d| d.child(div().flex_none().text_size(u(11.)).text_color(l.ink3).child("↗")));
    let body = match field {
        Some(t) => Textarea::root(&t, cx).text_color(l.ink).aria_label("Note").w_full().min_w_0().text_size(u(13.)).line_height(u(19.)).into_any_element(),
        None => {
            let ctx = markdown::Ctx {
                id: format!("reader-note-{}", n.id),
                order,
                sel: shown.sel.clone(),
                on_link: crate::chat::reading_on_link(),
                on_picture: crate::chat::on_picture(),
                ink: Some(if l.dark { l.ink.opacity(0.8) } else { l.ink2 }),
                cell: false,
                pictures: Default::default(),
                formulas: Default::default(),
                reading: None,
            };
            // At most six lines beside the words; the thread behind it has the rest.
            div().text_size(u(13.)).line_height(u(19.)).max_h(u(19. * 6.)).overflow_hidden().child(markdown::render(&Doc::of(&n.text), &ctx, l, window, cx)).into_any_element()
        }
    };
    let me = shown.me.clone();
    let me2 = shown.me.clone();
    let (id, id2) = (n.id.clone(), n.id.clone());
    div()
        .id(SharedString::from(format!("reader-note-{}", n.id)))
        .w_full()
        .min_w_0()
        .flex()
        .flex_col()
        .gap(u(2.))
        .pl(u(10.))
        .border_l_2()
        .border_color(if open || over { l.ink } else { l.ink3.opacity(if l.dark { 0.7 } else { 0.45 }) })
        .when(n.thread.is_some() || n.url.is_some(), |d| d.cursor_pointer())
        .on_hover(move |h: &bool, _, cx| {
            let h = *h;
            me.update(cx, |r, cx| {
                if h {
                    r.over_note = Some(id.clone());
                } else if r.over_note.as_deref() == Some(id.as_str()) {
                    r.over_note = None;
                }
                cx.notify();
            })
            .ok();
        })
        .on_click(move |_, window, cx| {
            me2.update(cx, |r, cx| r.click_note(&id2, window, cx)).ok();
        })
        .child(head)
        .child(body)
        // Under the pointer, below its words: the term keeps its line.
        .when(acts, |d| {
            d.child(
                div()
                    .flex()
                    .gap(u(2.))
                    .ml(u(-4.))
                    .when(shown.can_edit, |d| d.child(act("Edit", n.id.clone(), false)))
                    .when(shown.can_delete, |d| d.child(act("Delete", n.id.clone(), true))),
            )
        })
        .into_any_element()
}

/// A small flat key in the margin: Edit, Delete, Resolve.
fn margin_key(id: String, label: &'static str, l: &Look, f: impl Fn(&mut Reader, &mut Window, &mut Context<Reader>) + 'static, me: WeakEntity<Reader>) -> AnyElement {
    kit::press(kit::button(SharedString::from(id), Btn::Flat, true, l), true, move |_, window, cx| {
        cx.stop_propagation();
        me.update(cx, |r, cx| f(r, window, cx)).ok();
    })
    .h(u(18.))
    .px(u(4.))
    .text_size(u(11.))
    .line_height(u(14.))
    .text_color(l.ink3)
    .child(label)
    .into_any_element()
}

/// A comment thread in the margin, on a bar in its writer's ink (the user's space's; Switch's
/// grey): who wrote it, its words, and how many replies. Open, every comment, the box to reply
/// and Resolve (Reopen once resolved); the user's own comments offer Edit and Delete under the
/// pointer. A thread whose words are gone shows them.
fn remark_view(r: &Remark, order: u64, shown: &Shown, l: &Look, window: &mut Window, cx: &mut App) -> AnyElement {
    let open = shown.open_remark.as_deref() == Some(r.id.as_str());
    let ink = if r.mine() { shown.mine } else { l.ink3 };
    let who = |mine: bool| {
        div()
            .flex_none()
            .text_size(u(11.))
            .line_height(u(16.))
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(if r.resolved { l.ink3 } else if mine { shown.mine } else { l.ink2 })
            .child(if mine { "YOU" } else { "SWITCH" })
    };
    let words = |c: &Comment, i: usize, clamp: bool, window: &mut Window, cx: &mut App| {
        let ctx = markdown::Ctx {
            id: format!("reader-comment-{}", c.id),
            // Apart from the notes' keys (their order in the margin).
            order: 1 << 20 | order << 6 | i as u64,
            sel: shown.sel.clone(),
            on_link: crate::chat::reading_on_link(),
            on_picture: crate::chat::on_picture(),
            ink: Some(if r.resolved { l.ink3 } else { l.ink }),
            cell: false,
            pictures: Default::default(),
            formulas: Default::default(),
            reading: None,
        };
        div().text_size(u(13.)).line_height(u(19.)).when(clamp, |d| d.max_h(u(19. * 4.)).overflow_hidden()).child(markdown::render(&Doc::of(&c.text), &ctx, l, window, cx)).into_any_element()
    };
    let lost = r.lost.then(|| div().text_size(u(12.)).line_height(u(16.)).text_color(l.ink3).line_through().line_clamp(2).child(SharedString::from(r.quote.exact.replace(['\n', '\t'], " "))));
    let me = shown.me.clone();
    let id = r.id.clone();
    // Ink means who: the user's on a bar in their space's ink, Switch's on the agent's bubble, as
    // in a chat; a note (Switch's too, but settled) on a plain grey bar.
    let card = div()
        .id(SharedString::from(format!("reader-remark-{}", r.id)))
        .w_full()
        .min_w_0()
        .flex()
        .flex_col()
        .when(r.mine(), |d| d.pl(u(10.)).border_l_2().border_color(if r.resolved { l.line1 } else { ink }))
        .when(!r.mine(), |d| d.px(u(10.)).py(u(8.)).rounded(u(6.)).when(!r.resolved, |d| d.bg(l.bubble)).when(r.resolved, |d| d.border_1().border_color(l.line2)))
        .children(lost);
    if !open {
        let replies = r.comments.len().saturating_sub(1);
        let Some(first) = r.comments.first() else { return div().into_any_element() };
        let me2 = me.clone();
        let over = first.id.clone();
        return card
            .gap(u(2.))
            .cursor_pointer()
            .on_hover(move |h: &bool, _, cx| {
                let h = *h;
                me2.update(cx, |r, cx| {
                    if h {
                        r.over_comment = Some(over.clone());
                    } else if r.over_comment.as_deref() == Some(over.as_str()) {
                        r.over_comment = None;
                    }
                    cx.notify();
                })
                .ok();
            })
            .on_click(move |_, window, cx| {
                me.update(cx, |r, cx| r.toggle_remark(&id, window, cx)).ok();
            })
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(u(6.))
                    .child(who(first.mine))
                    .when(replies > 1, |d| d.child(div().text_size(u(11.)).line_height(u(16.)).text_color(l.ink3).child(SharedString::from(format!("{replies} replies"))))),
            )
            .child(words(first, 0, true, window, cx))
            // The latest reply, a line of it: who answered, and what.
            .when_some(r.comments.last().filter(|_| replies > 0), |d, c| {
                d.child(
                    div()
                        .mt(u(4.))
                        .flex()
                        .gap(u(6.))
                        .min_w_0()
                        .text_size(u(12.))
                        .line_height(u(16.))
                        .child(div().flex_none().font_weight(FontWeight::SEMIBOLD).text_color(if r.resolved { l.ink3 } else if c.mine { shown.mine } else { l.ink2 }).child(if c.mine { "YOU" } else { "SWITCH" }))
                        .child(div().flex_1().min_w_0().truncate().text_color(l.ink3).child(SharedString::from(c.text.lines().next().unwrap_or_default().replace(['*', '_', '`'], "")))),
                )
            })
            .into_any_element();
    }
    let mut out = card.gap(u(10.));
    for (i, c) in r.comments.iter().enumerate() {
        let field = shown.editing_comment.as_ref().filter(|(e, _)| *e == c.id).map(|(_, t)| t.clone());
        let hovered = shown.over_comment.as_deref() == Some(c.id.as_str());
        let acts = c.mine && hovered && field.is_none() && !r.resolved;
        let me2 = me.clone();
        let over = c.id.clone();
        let body = match field {
            Some(t) => Textarea::root(&t, cx).text_color(l.ink).aria_label("Comment").w_full().min_w_0().text_size(u(13.)).line_height(u(19.)).into_any_element(),
            None => words(c, i, false, window, cx),
        };
        let (edit, delete) = (c.id.clone(), c.id.clone());
        out = out.child(
            div()
                .id(SharedString::from(format!("reader-comment-{}", c.id)))
                .flex()
                .flex_col()
                .gap(u(2.))
                .on_hover(move |h: &bool, _, cx| {
                    let h = *h;
                    me2.update(cx, |r, cx| {
                        if h {
                            r.over_comment = Some(over.clone());
                        } else if r.over_comment.as_deref() == Some(over.as_str()) {
                            r.over_comment = None;
                        }
                        cx.notify();
                    })
                    .ok();
                })
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .h(u(18.))
                        .child(who(c.mine))
                        .when(acts, |d| {
                            d.child(
                                div()
                                    .flex()
                                    .mr(u(-4.))
                                    .when(shown.can_edit_comment, |d| d.child(margin_key(format!("reader-comment-edit-{edit}"), "Edit", l, move |r, window, cx| r.start_edit_comment(&edit, window, cx), me.clone())))
                                    .when(shown.can_delete_comment, |d| d.child(margin_key(format!("reader-comment-delete-{delete}"), "Delete", l, move |r, window, cx| r.delete_comment(&delete, window, cx), me.clone()))),
                            )
                        }),
                )
                .child(body),
        );
    }
    let reply = shown.reply.as_ref().filter(|(t, _)| *t == r.id).map(|(_, t)| Textarea::root(t, cx).text_color(l.ink).aria_label("Reply").flex_1().min_w_0().text_size(u(13.)).line_height(u(18.)));
    let (thread, resolved) = (r.id.clone(), r.resolved);
    let key = shown.can_resolve.then(|| margin_key(format!("reader-resolve-{}", r.id), if resolved { "Reopen" } else { "Resolve" }, l, move |r, window, cx| r.resolve(&thread, !resolved, window, cx), me.clone()));
    out.child(div().flex().items_center().gap(u(4.)).when(reply.is_none(), |d| d.ml(u(-4.))).children(reply).children(key)).into_any_element()
}

/// Whole sentences of `text`, as many as fit in about `most` characters (always the first).
fn sentences(text: &str, most: usize) -> String {
    let mut out = String::new();
    for s in text.split_inclusive(". ") {
        if !out.is_empty() && out.chars().count() + s.chars().count() > most {
            break;
        }
        out.push_str(s);
    }
    out.trim().to_string()
}

/// A lookup's answer, as `define` gives it.
fn found_of(v: &Value) -> Found {
    let d = v.get("dictionary").filter(|d| !d.is_null());
    let w = v.get("wikipedia").filter(|w| !w.is_null());
    Found {
        word: d.map(|d| str_of(d, "word").to_string()).unwrap_or_else(|| str_of(v, "term").to_string()),
        senses: d
            .and_then(|d| d.get("senses"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(|s| (str_of(s, "pos").to_string(), str_of(s, "text").to_string()))
            .collect(),
        dictionary: d.map(|d| str_of(d, "url").to_string()).filter(|u| !u.is_empty()),
        article: w.map(|w| Article {
            title: str_of(w, "title").to_string(),
            description: str_of(w, "description").to_string(),
            extract: sentences(str_of(w, "extract"), 360),
            url: str_of(w, "url").to_string(),
            thumbnail: w.get("thumbnail").and_then(Value::as_str).map(str::to_string),
        }),
    }
}

/// A key that opens an address in the browser: its words and ↗.
fn link_key(id: impl Into<SharedString>, label: &'static str, url: String, l: &Look) -> AnyElement {
    let id: SharedString = id.into();
    kit::press(kit::button(id, Btn::Flat, true, l), true, move |_, _, cx| cx.open_url(&url)).child(label).child(div().text_color(l.ink3).child("↗")).into_any_element()
}

impl Reader {
    /// What the popover shows: the word's senses, the article, and Ask with Highlight.
    fn popover(&self, window: &mut Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let l = Look::get(cx);
        let p = self.pop.as_ref()?;
        let mut parts: Vec<AnyElement> = vec![];
        match &p.looked {
            Looked::Looking => parts.push(div().h(u(40.)).flex().items_center().px(u(12.)).child(kit::spin(crate::nav::Beat::step(cx), &l)).into_any_element()),
            Looked::Found(f) => {
                if !f.senses.is_empty() {
                    let mut senses = div().flex().flex_col().gap(u(6.)).px(u(12.)).pb(u(10.));
                    let mut last_pos = String::new();
                    for (i, (pos, text)) in f.senses.iter().enumerate() {
                        let shown_pos = (*pos != last_pos).then(|| pos.clone());
                        last_pos = pos.clone();
                        senses = senses.child(
                            div()
                                .flex()
                                .flex_col()
                                .when_some(shown_pos.filter(|p| !p.is_empty()), |d, pos| d.when(i > 0, |d| d.mt(u(4.))).child(div().text_size(u(11.)).line_height(u(14.)).italic().text_color(l.ink3).child(SharedString::from(pos))))
                                .child(div().text_size(u(13.)).line_height(u(18.)).text_color(l.ink).child(SharedString::from(text.clone()))),
                        );
                    }
                    parts.push(
                        div()
                            .flex()
                            .flex_col()
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .h(u(32.))
                                    .pl(u(12.))
                                    .pr(u(4.))
                                    .child(div().text_size(u(15.)).line_height(u(20.)).font_weight(FontWeight::SEMIBOLD).child(SharedString::from(f.word.clone())))
                                    .children(f.dictionary.clone().map(|u| link_key("reader-wiktionary", "Wiktionary", u, &l))),
                            )
                            .child(senses)
                            .into_any_element(),
                    );
                }
                if let Some(a) = &f.article {
                    let thumb = a.thumbnail.as_ref().and_then(|t| crate::widgets::media::WebPictures::get(t, cx));
                    parts.push(
                        div()
                            .flex()
                            .flex_col()
                            .when(!parts.is_empty(), |d| d.border_t(px(l.w2)).border_color(l.line2))
                            // Its title and its source on one row, as the dictionary's.
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .gap(u(8.))
                                    .h(u(32.))
                                    .pl(u(12.))
                                    .pr(u(4.))
                                    .child(div().min_w_0().truncate().text_size(u(15.)).line_height(u(20.)).font_weight(FontWeight::SEMIBOLD).child(SharedString::from(a.title.clone())))
                                    .child(link_key("reader-wikipedia", "Wikipedia", a.url.clone(), &l)),
                            )
                            .child(
                                div()
                                    .flex()
                                    .gap(u(10.))
                                    .px(u(12.))
                                    .pb(u(10.))
                                    .child(
                                        div()
                                            .flex_1()
                                            .min_w_0()
                                            .flex()
                                            .flex_col()
                                            .gap(u(4.))
                                            .when(!a.description.is_empty(), |d| d.child(div().text_size(u(12.)).line_height(u(16.)).text_color(l.ink2).child(SharedString::from(a.description.clone()))))
                                            .child(div().text_size(u(13.)).line_height(u(18.)).text_color(l.ink).child(SharedString::from(a.extract.clone()))),
                                    )
                                    .children(thumb.map(|t| img(t).flex_none().size(u(56.)).rounded(u(4.)).object_fit(gpui::ObjectFit::Cover))),
                            )
                            .into_any_element(),
                    );
                }
            }
            Looked::No | Looked::Failed => {}
        }
        let me = cx.entity().downgrade();
        let me2 = me.clone();
        let held = self.held.clone();
        let mark = match held {
            Some(id) => kit::press(kit::button("reader-unhighlight", Btn::Flat, true, &l), true, move |_, _, cx| {
                me2.update(cx, |r, cx| r.unhighlight(&id, cx)).ok();
            })
            .child("Remove highlight")
            .into_any_element(),
            None => kit::press(kit::button("reader-highlight", Btn::Flat, true, &l), true, move |_, _, cx| {
                me2.update(cx, |r, cx| r.highlight(cx)).ok();
            })
            .child("Highlight")
            .into_any_element(),
        };
        let has_quote = p.quote.is_some();
        let ask = match &p.commenting {
            Some(t) => Textarea::root(t, cx).text_color(l.ink).aria_label("Comment").flex_1().min_w_0().text_size(u(13.)).line_height(u(18.)),
            None => Textarea::root(&p.ask, cx).text_color(l.ink).aria_label("Ask").flex_1().min_w_0().text_size(u(13.)).line_height(u(18.)),
        };
        let me3 = me.clone();
        let comment = (has_quote && p.commenting.is_none() && !self.tools.comment.is_empty()).then(|| {
            kit::press(kit::button("reader-comment", Btn::Flat, true, &l), true, move |_, window, cx| {
                me3.update(cx, |r, cx| r.start_comment(window, cx)).ok();
            })
            .child("Comment")
        });
        // A link's card has no passage to ask about or mark: no row for them.
        if has_quote || self.held.is_some() {
        parts.push(
            div()
                .flex()
                .items_center()
                .gap(u(4.))
                .min_h(u(36.))
                .pl(u(12.))
                .pr(u(4.))
                .when(!parts.is_empty(), |d| d.border_t(px(l.w2)).border_color(l.line2))
                .when(has_quote, |d| d.child(ask))
                .children(comment)
                .when(p.commenting.is_none(), |d| d.child(mark))
                .into_any_element(),
        );
        }
        if parts.is_empty() {
            return None;
        }
        let body = kit::float(&l)
            .id("reader-pop")
            .w(l.z(360.))
            .flex()
            .flex_col()
            .font_family(SANS)
            .occlude()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .children(parts);
        // Under what it's about, or over it when the window has more room there.
        let room_under = window.viewport_size().height - p.at.y;
        let place = if room_under < px(320.) && p.top > room_under {
            anchored().anchor(gpui::Anchor::BottomLeft).position(point(p.at.x, p.top))
        } else {
            anchored().position(p.at)
        };
        Some(deferred(place.snap_to_window_with_margin(px(8.)).child(body)).with_priority(2).into_any_element())
    }

    /// The threads down the right: the list, or one open, and the box under them.
    fn panel(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let l = Look::get(cx);
        self.panel_sel.frame();
        let me = cx.entity().downgrade();
        let open = self.open.clone();
        let body: AnyElement = match open {
            Some(id) => self.thread_view(&id, window, cx),
            None => {
                let rows: Vec<AnyElement> = self
                    .threads
                    .iter()
                    .map(|t| {
                        let id = t.id.clone();
                        let me = me.clone();
                        let first = t.messages.iter().find(|m| m.user).map(|m| m.text.clone()).unwrap_or_default();
                        let replies = t.messages.iter().filter(|m| !m.user && m.failed.is_none()).count();
                        div()
                            .id(SharedString::from(format!("reader-thread-{id}")))
                            .flex()
                            .flex_col()
                            .gap(u(4.))
                            .px(u(12.))
                            .py(u(10.))
                            .border_b(px(l.w2))
                            .border_color(l.line2)
                            .cursor_pointer()
                            .hover(switch_ui::kit::lit(&l))
                            .on_click(move |_, _, cx| {
                                me.update(cx, |r, cx| r.open_thread(&id, cx)).ok();
                            })
                            .when_some(t.quote.as_ref(), |d, q| d.child(div().pl(u(8.)).border_l_2().border_color(l.line1).text_size(u(12.)).line_height(u(16.)).text_color(l.ink2).line_clamp(2).child(SharedString::from(q.exact.replace(['\n', '\t'], " ")))))
                            .child(
                                div()
                                    .flex()
                                    .items_baseline()
                                    .gap(u(8.))
                                    .child(div().flex_1().min_w_0().truncate().text_size(u(13.)).line_height(u(18.)).text_color(l.ink).child(SharedString::from(first)))
                                    .when(t.waiting, |d| d.child(kit::spin(crate::nav::Beat::step(cx), &l)))
                                    .when(!t.waiting && replies > 1, |d| d.child(div().flex_none().text_size(u(11.)).text_color(l.ink3).child(SharedString::from(replies.to_string())))),
                            )
                            .into_any_element()
                    })
                    .collect();
                div().id("reader-threads").flex().flex_col().size_full().overflow_y_scroll().children(rows).into_any_element()
            }
        };
        let head = match &self.open {
            Some(_) => {
                let me = me.clone();
                div()
                    .flex()
                    .flex_none()
                    .items_center()
                    .h(u(24.))
                    .px(u(4.))
                    .border_b(px(l.w2))
                    .border_color(l.line2)
                    .child(
                        kit::press(kit::button("reader-back", Btn::Flat, true, &l).aria_label("Threads"), true, move |_, _, cx| {
                            me.update(cx, |r, cx| {
                                r.open = None;
                                cx.notify();
                            })
                            .ok();
                        })
                        .text_size(u(11.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .child("‹ THREADS"),
                    )
                    .into_any_element()
            }
            None => div()
                .flex()
                .flex_none()
                .items_center()
                .justify_between()
                .h(u(24.))
                .px(u(12.))
                .border_b(px(l.w2))
                .border_color(l.line2)
                .text_size(u(11.))
                .line_height(u(14.))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(l.ink2)
                .child("THREADS")
                .child(div().text_color(l.ink3).child(SharedString::from(self.threads.len().to_string())))
                .into_any_element(),
        };
        let composer = Textarea::root(&self.composer, cx).text_color(l.ink).aria_label("Ask").w_full().min_w_0().text_size(u(13.)).line_height(u(18.));
        div()
            .flex()
            .flex_col()
            .flex_none()
            .w(u(PANEL))
            .h_full()
            .border_l(px(l.w1))
            .border_color(l.line1)
            .child(head)
            .child(div().flex_1().min_h_0().child(body))
            .child(div().flex_none().px(u(12.)).py(u(8.)).border_t(px(l.w2)).border_color(l.line2).child(composer))
            .into_any_element()
    }

    /// One thread: its passage (a click brings it into view), then each question and its answer.
    fn thread_view(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let l = Look::get(cx);
        let t = self.threads.iter().find(|t| t.id == id).cloned();
        let asking = self.asking.get(id).cloned();
        let quote = t.as_ref().and_then(|t| t.quote.clone()).or_else(|| asking.as_ref().and_then(|a| a.quote.clone()));
        let mut messages = t.as_ref().map(|t| t.messages.clone()).unwrap_or_default();
        let mut waiting = t.as_ref().is_some_and(|t| t.waiting);
        let mut failed = None;
        if let Some(a) = &asking {
            if !messages.iter().any(|m| m.user && m.text == a.question) {
                messages.push(Message { user: true, text: a.question.clone(), failed: None });
            }
            match &a.failed {
                Some(e) => failed = Some(e.clone()),
                None => waiting = true,
            }
        }
        let me = cx.entity().downgrade();
        let reveal_id = id.to_string();
        let mut out = div().flex().flex_col().px(u(12.)).pt(u(12.)).pb(u(16.)).gap(u(4.));
        if let Some(q) = quote {
            out = out.child(
                div()
                    .id("reader-thread-quote")
                    .pl(u(8.))
                    .mb(u(8.))
                    .border_l_2()
                    .border_color(l.line1)
                    .cursor_pointer()
                    .hover(switch_ui::kit::lit(&l))
                    .text_size(u(13.))
                    .line_height(u(18.))
                    .text_color(l.ink2)
                    .line_clamp(6)
                    .on_click(move |_, _, cx| {
                        let id = reveal_id.clone();
                        me.update(cx, |r, cx| {
                            r.reveal = Some(id);
                            cx.notify();
                        })
                        .ok();
                    })
                    .child(SharedString::from(q.exact.replace(['\n', '\t'], " "))),
            );
        }
        for (i, m) in messages.iter().enumerate() {
            let key_order = i as u64;
            if m.user {
                out = out.child(
                    div()
                        .when(i > 0, |d| d.mt(u(12.)))
                        .text_size(u(13.))
                        .line_height(u(18.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(markdown::plain(&m.text, format!("reader-q-{id}-{i}"), (key_order, 0), &self.panel_sel)),
                );
            } else if let Some(e) = &m.failed {
                out = out.child(div().mt(u(4.)).text_size(u(13.)).line_height(u(18.)).text_color(l.ink2).child(SharedString::from(format!("Can't answer: {e}"))));
            } else {
                let doc = Doc::of(&m.text);
                let ctx = markdown::Ctx {
                    id: format!("reader-a-{id}-{i}"),
                    order: key_order,
                    sel: self.panel_sel.clone(),
                    on_link: crate::chat::reading_on_link(),
                    on_picture: crate::chat::on_picture(),
                    ink: None,
                    cell: false,
                    pictures: Default::default(),
                    formulas: Default::default(),
                    reading: None,
                };
                out = out.child(div().mt(u(4.)).text_size(u(13.)).line_height(u(20.)).child(markdown::render(&doc, &ctx, &l, window, cx)));
            }
        }
        if waiting {
            out = out.child(div().mt(u(8.)).child(kit::spin(crate::nav::Beat::step(cx), &l)));
        }
        if let Some(e) = failed {
            out = out.child(div().mt(u(8.)).text_size(u(13.)).line_height(u(18.)).text_color(l.ink2).child(SharedString::from(e)));
        }
        let sel = self.panel_sel.clone();
        let (down, moved) = (sel.clone(), sel.clone());
        div()
            .id("reader-thread")
            .size_full()
            .overflow_y_scroll()
            .track_scroll(&self.panel_scroll)
            .capture_any_mouse_down(move |e: &gpui::MouseDownEvent, _, _| {
                if e.button == MouseButton::Left && !e.modifiers.shift && e.click_count == 1 {
                    down.clear();
                }
            })
            .on_mouse_move(move |e: &gpui::MouseMoveEvent, window, _| {
                if moved.drag_to(e.position) {
                    window.refresh();
                }
            })
            .child(out)
            .into_any_element()
    }

    fn panel_shown(&self) -> bool {
        !self.threads.is_empty() || self.open.is_some() || !self.asking.is_empty()
    }

    fn on_key(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let k = &e.keystroke;
        let m = &k.modifiers;
        if k.key == "escape" {
            if self.editing.take().is_some() || self.editing_comment.take().is_some() {
                window.focus(&self.focus, cx);
                cx.stop_propagation();
                cx.notify();
                return;
            }
            if self.close_pop(cx) {
                cx.stop_propagation();
                return;
            }
            if !self.sel.is_empty() {
                self.sel.clear();
                cx.stop_propagation();
                cx.notify();
                return;
            }
            if self.close_remark(window, cx) {
                cx.stop_propagation();
                return;
            }
            if self.open.take().is_some() {
                cx.stop_propagation();
                cx.notify();
            }
            return;
        }
        if crate::follow::in_field(window) {
            return;
        }
        if crate::commands::primary(m) && !m.shift && k.key == "d" {
            self.pop_selection(window, cx);
            cx.stop_propagation();
            return;
        }
        if crate::commands::primary(m) && m.alt && k.key == "m" {
            if self.pop.is_none() {
                self.pop_selection(window, cx);
            }
            self.start_comment(window, cx);
            cx.stop_propagation();
            return;
        }
        if crate::commands::primary(m) && m.shift && k.key == "h" {
            self.highlight(cx);
            cx.stop_propagation();
            return;
        }
        if k.key == "enter" && !crate::commands::primary(m) && !m.shift {
            if self.pop.is_none() {
                self.pop_selection(window, cx);
            }
            if let Some(p) = &self.pop {
                let ask = p.ask.clone();
                ask.update(cx, |t, cx| t.focus(window, cx));
                cx.stop_propagation();
            }
            return;
        }
        // The scroll keys, as a column's.
        let back = m.shift && k.key == "space";
        if m.platform || m.control || m.alt || (m.shift && !back) {
            return;
        }
        let page = self.list.viewport_bounds().size.height * 0.9;
        let by = match k.key.as_str() {
            "space" if back => -page,
            "pageup" => -page,
            "pagedown" | "space" => page,
            "up" => px(-40.),
            "down" => px(40.),
            "home" => px(-1e7),
            "end" => px(1e7),
            _ => return,
        };
        self.pop = None;
        crate::follow::scroll_by(&self.list, by);
        cx.stop_propagation();
        cx.notify();
    }
}

impl Focusable for Reader {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl Render for Reader {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let l = Look::get(cx);
        self.sel.frame();
        self.note_sel.frame();
        self.heads.frame.set(self.heads.frame.get() + 1);
        self.reveal_now();
        // The words scrolled since the last frame: by hand, unless going to an entry; a frame more
        // once they stop, so the mark reads where they came to rest.
        let top = -self.list.scroll_px_offset_for_scrollbar().y;
        if top != self.last_top && !self.outline.is_empty() {
            if self.jump.is_none() {
                self.pinned = None;
            }
            window.request_animation_frame();
        }
        self.jump_now(window);
        self.last_top = -self.list.scroll_px_offset_for_scrollbar().y;
        let toc = self.toc_shown(window).then(|| {
            let at = self.reading_at(window);
            if at != self.toc_at {
                self.toc_at = at;
                if let Some(i) = at {
                    self.toc_keep(i);
                }
            }
            self.contents(at, cx)
        });
        let column: AnyElement = if !self.sections.is_empty() {
            let sel = self.sel.clone();
            let sel_up = self.sel.clone();
            let me = cx.entity().downgrade();
            let (view, by_list) = (self.list.clone(), self.list.clone());
            let words = list(self.list.clone(), cx.processor(|this: &mut Reader, ix, window, cx| this.section(ix, window, cx))).size_full();
            let thumb = self.hovered || self.list.is_scrollbar_dragging();
            div()
                .id("reader-column")
                .relative()
                .size_full()
                .on_hover(cx.listener(|this, h: &bool, _, cx| {
                    this.hovered = *h;
                    cx.notify();
                }))
                .on_mouse_move(cx.listener(|this, e: &gpui::MouseMoveEvent, _, _| this.last_mouse = e.position))
                .capture_any_mouse_down(cx.listener(move |this, e: &gpui::MouseDownEvent, _, cx| {
                    this.last_mouse = e.position;
                    if e.button == MouseButton::Left && !e.modifiers.shift && e.click_count == 1 {
                        sel.clear();
                        this.close_pop(cx);
                    }
                }))
                .on_scroll(cx.listener(|this, _: &gpui::ScrollEvent, _, cx| {
                    this.close_pop(cx);
                    if !this.outline.is_empty() {
                        cx.notify();
                    }
                }))
                .child(words)
                .child(switch_ui::select::drag_anywhere(
                    &sel_up,
                    move || view.viewport_bounds(),
                    move |by, window, _| {
                        crate::follow::scroll_by(&by_list, by);
                        window.refresh();
                    },
                    move |window, cx| {
                        me.update(cx, |r, cx| {
                            if !r.sel.is_empty() {
                                r.pop_selection(window, cx);
                            }
                        })
                        .ok();
                    },
                ))
                .when(thumb, |d| d.child(crate::follow::thumb(&self.list, &l)))
                .into_any_element()
        } else if let Some(e) = self.failed.clone() {
            let me = cx.entity().downgrade();
            div()
                .size_full()
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .gap(u(8.))
                .text_color(l.ink2)
                .child(SharedString::from(e))
                .child(
                    kit::press(kit::button("reader-retry", Btn::Key, true, &l), true, move |_, _, cx| {
                        me.update(cx, |r, cx| {
                            r.failed = None;
                            r.load(cx);
                            cx.notify();
                        })
                        .ok();
                    })
                    .child("Retry"),
                )
                .into_any_element()
        } else {
            div().size_full().flex().items_center().justify_center().child(kit::spin(crate::nav::Beat::step(cx), &l)).into_any_element()
        };
        let panel = self.panel_shown().then(|| self.panel(window, cx));
        let pop = self.popover(window, cx);
        div()
            .key_context("Reader")
            .track_focus(&self.focus)
            .on_action(cx.listener(|this, _: &ui_sdk::native::text_field::SelectAll, window, _| {
                if !crate::follow::in_field(window) {
                    this.sel.select_all();
                    window.refresh();
                }
            }))
            .on_action(cx.listener(|this, _: &ui_sdk::native::text_field::Copy, _, cx| {
                let t = [&this.sel, &this.panel_sel, &this.note_sel].into_iter().find(|s| !s.is_empty()).map(|s| s.text()).unwrap_or_default();
                if !t.is_empty() {
                    crate::platform::watch::copy_text(cx, t);
                }
            }))
            .on_action(cx.listener(|this, _: &Contents, window, cx| this.toggle_toc(window, cx)))
            .on_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| this.on_key(e, window, cx)))
            .size_full()
            .flex()
            .bg(l.bg)
            .text_color(l.ink)
            .font_family(SANS)
            .children(toc)
            .child(div().flex_1().min_w_0().h_full().text_size(u(16.)).line_height(u(26.)).child(column))
            .children(panel)
            .children(pop)
    }
}
