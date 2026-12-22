//! From a widget's Jot to what a client draws: each component of the vocabulary as the house makes it,
//! from today's values. Nothing here is kept: `Ui` asks again whenever something changed.

mod blocks;
mod charts;
mod controls;
mod data;
mod forms;
mod groups;
mod layout;
mod lists;
mod live;
mod moves;
mod overlays;
mod traits;
mod wires;
mod words;

pub(crate) use traits::recall;

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::rc::Rc;

use jot_blocks::shader::Shader;
use jot_runtime::store::Item;
use jot_runtime::value::{blank, number, same, text, truthy};
use jot_runtime::{At, Expr, Node, Style as Tokened};
use serde_json::Value;

use crate::color::Tone;
use crate::env::{Look, Spot};
use crate::event::{Event, Phase};
use crate::look::{Sizes, Tokens, Type, ratio};
use crate::ui::{Drawing, Frame, Hand, Meta, Painter, Press, Then, Ui};
use crate::view::*;

/// Something in the widget that can't be drawn, in words for whoever wrote it.
pub(crate) struct Fault {
    pub block: String,
    pub node: String,
    pub line: Option<u32>,
    pub node_line: u32,
    pub message: String,
}

/// A `live` model: its element, and the body its tool is called with as things are.
pub(crate) struct Build {
    pub node: Rc<Node>,
    pub at: At,
    pub args: Value,
}

/// A canvas or a shader it draws, by its view.
pub(crate) struct Drawn {
    pub id: String,
    pub node: Rc<Node>,
    pub shader: Option<Rc<Shader>>,
}

/// A chart only Vega draws: its view, its spec with its data in it, and how tall it's to be.
pub(crate) struct Picture {
    pub id: String,
    pub node: Rc<Node>,
    pub spec: Value,
    pub h: f32,
}

/// What's done once, because of what was drawn.
pub(crate) type Soon = Box<dyn FnOnce(&mut Ui)>;

/// What drawing it found beside the tree.
#[derive(Default)]
pub(crate) struct Out {
    pub hands: HashMap<String, Vec<Hand>>,
    pub painters: HashMap<String, Painter>,
    /// When something in it next changes by itself.
    pub due: Option<f64>,
    /// `#id`s a component starts somewhere when nothing says where.
    pub seeds: Vec<(String, Value)>,
    /// Views whose `focus:` holds.
    pub keen: BTreeSet<String>,
    pub faults: Vec<Fault>,
    /// What's missing, but may still come.
    pub late: Vec<Fault>,
    /// What each field was given to show, and its `seq`.
    pub wrote: Vec<(String, String, u32)>,
    /// What was first seen as it is just now, by a name for how it is (`Cx::since`).
    pub seen: Vec<(String, String)>,
    /// `live` models, with what each is built from now.
    pub builds: Vec<Build>,
    pub drawn: Vec<Drawn>,
    pub pictures: Vec<Picture>,
    /// What's shut once a key in it has done what it does, by the key's name.
    pub shuts: HashMap<String, Then>,
    /// Done before it's drawn again: a toast takes its `#id` back, a page turns.
    pub soon: Vec<Soon>,
    /// It has more to show than headings, captions and lines.
    pub shows: bool,
}

/// How a node's parent lays it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum Lay {
    /// Down a column.
    #[default]
    Down,
    /// Along a line.
    Line,
}

/// Where a node is drawn.
#[derive(Clone, Debug, Default)]
pub(crate) struct In {
    /// Its row.
    pub at: At,
    pub lay: Lay,
    /// Its column runs to the widget's edges, so what's in it keeps its own room from them.
    pub flush: bool,
    /// In something that's off.
    pub off: bool,
    /// Laid on a picture.
    pub over: bool,
    /// Its item is picked, or lit by the keys, in the list it's in.
    pub picked: bool,
    pub lit: bool,
    /// Already pressed by what it's in.
    pub held: bool,
    /// Its column says where its kids sit across it (`align:`), so none places itself.
    pub set: bool,
    /// In a `field`, which says its label and what's wrong with it.
    pub fielded: bool,
    /// In a row whose `swipe` keys it slides aside to, so they aren't drawn in it.
    pub slides: bool,
    /// In a frame that floats, which is as wide as what's in it says.
    pub framed: bool,
}

impl In {
    /// The same for another row.
    pub fn at(&self, at: &At) -> In {
        In { at: at.clone(), ..self.clone() }
    }

    /// Along a line in it.
    pub fn line(&self) -> In {
        In { lay: Lay::Line, flush: false, set: false, ..self.clone() }
    }

    /// Down a column in it that keeps its own room.
    pub fn boxed(&self) -> In {
        In { lay: Lay::Down, flush: false, set: false, ..self.clone() }
    }

    /// In a frame of its own that floats (a popup, a sheet): the frame has no room inside, so its lines run
    /// to its edges.
    pub fn framed(&self) -> In {
        In { at: self.at.clone(), off: self.off, flush: true, framed: true, ..In::default() }
    }

    /// On a line of its own, from edge to edge.
    pub fn alone(&self) -> bool {
        self.flush && self.lay == Lay::Down
    }
}

/// States data turns on: a prop of the same name that holds.
const STATES: [&str; 8] = ["running", "ringing", "paused", "alert", "needs", "conflict", "pending", "failed"];

/// What a style says of these states.
fn in_states<'s>(s: &'s Tokened, on: &'s [&str]) -> impl Iterator<Item = &'s BTreeMap<String, Expr>> {
    s.states.iter().filter(|(name, _)| on.contains(&name.as_str())).map(|(_, m)| m)
}

/// Whether what's done in it stays where it's done (`meta private`): the core isn't told, so another copy has its own.
pub(crate) fn private(ui: &Ui) -> bool {
    let mut any = false;
    if let Some(root) = &ui.tree.root {
        root.each(&mut |n| any |= n.kind == "meta" && (n.options.iter().any(|o| o == "private") || truthy(&ui.store.prop(n, "private", &At::default()))));
    }
    any
}

/// What the widget says of itself (`meta`).
pub(crate) fn meta(ui: &Ui) -> Meta {
    let mut out = Meta::default();
    let Some(root) = &ui.tree.root else { return out };
    let at = At::default();
    root.each(&mut |n| {
        if n.kind != "meta" {
            return;
        }
        out.title = ui.store.said(n, "title", &at);
        out.ratio = number(&ui.store.prop(n, "ratio", &at)).map(|r| r as f32).filter(|r| *r > 0.).or_else(|| {
            let said = n.style.get("aspect").map(|e| text(&ui.store.eval(e, &at)).into_owned()).unwrap_or_else(|| ui.store.said(n, "aspect", &at));
            ratio(&said)
        });
    });
    // One thing that's a page of its own: a document, or what changed in one.
    let drawn: Vec<_> = root.kids.iter().filter(|k| !matches!(k.kind.as_str(), "meta" | "data" | "logic" | "style" | "def")).collect();
    let fills = |n: &Node| matches!(n.kind.as_str(), "diff" | "markdown");
    let page = match drawn.as_slice() {
        _ if fills(root) => Some(root),
        [one] if fills(one) => Some(*one),
        _ => None,
    };
    out.fills = page.is_some() || ui.document().is_some();
    if out.fills && out.title.is_empty() {
        let said = page.filter(|n| n.kind == "diff").map(|n| ui.store.label(n, &at)).filter(|t| !t.is_empty());
        out.title = said.unwrap_or_else(|| text(&ui.store.read("title")).into_owned());
    }
    out
}

pub(crate) struct Cx<'u> {
    pub ui: &'u Ui,
    pub out: Out,
    /// What each `#id` is declared by.
    ids: HashMap<String, Rc<Node>>,
    /// What's drawn at the key that opens it, not in its own place, by its `#id`; none once it has been.
    floated: HashMap<String, Option<Rc<Node>>>,
    /// The colors where it's drawing now: the app's, or a picture's.
    look: Rc<Look>,
    /// Views that are regions of their own: a line after each, or before it.
    regions: HashMap<String, Region>,
    /// The one element that holds all the rest, by its key.
    outer: Option<String>,
    /// How large gauges of cells are drawn, and with them the plates that name them and the room between: with the
    /// room the widget has, as a machine's face is. None in a widget without any.
    gauges: Option<f32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Region {
    /// A line parts it from what follows.
    Card,
    /// A line parts it from what's before it.
    Section,
}

impl<'u> Cx<'u> {
    pub fn new(ui: &'u Ui) -> Cx<'u> {
        let mut ids = HashMap::new();
        let mut gauged = false;
        if let Some(root) = &ui.tree.root {
            root.each(&mut |n| {
                if let Some(id) = &n.id {
                    ids.entry(id.clone()).or_insert_with(|| n.clone());
                }
                gauged |= n.kind == "meter" && n.prop("segments").is_some();
            });
        }
        let gauges = gauged.then(|| ui.env.width.map_or(1., |w| (w / 400.).clamp(0.65, 3.)));
        let mut cx = Cx { ui, out: Out::default(), ids, floated: HashMap::new(), look: Rc::new(ui.env.look.clone()), regions: HashMap::new(), outer: None, gauges };
        cx.floated = cx.floating();
        cx
    }

    /// The whole widget; none when nothing in it draws.
    pub fn root(&mut self, n: &Rc<Node>) -> Option<View> {
        let i = In { flush: self.ui.env.spot != Spot::Tile || n.kind != "text", ..In::default() };
        // What's written at the top may be held by one that isn't.
        let mut tops = n.kids.iter().filter(|k| self.drawn(k));
        let top = if n.key == "root" { tops.next().filter(|_| tops.next().is_none()) } else { Some(n) };
        self.outer = top.filter(|n| matches!(n.kind.as_str(), "col" | "list" | "row" | "wrap" | "grid" | "scroll" | "split" | "fieldset")).map(|n| n.key.clone());
        let mut v = self.node(n, &i)?;
        // What lies along a line at the root is a line of its own.
        if matches!(n.kind.as_str(), "stack") {
            v.style.w = v.style.w.or(Some(Len::Of { of: 1. }));
        }
        Some(v)
    }

    pub fn look(&self) -> Rc<Look> {
        self.look.clone()
    }

    pub fn sizes(&self) -> &'static Sizes {
        self.ui.env.sizes()
    }

    pub fn phone(&self) -> bool {
        self.ui.env.phone()
    }

    pub fn id(&self, n: &Node, i: &In) -> String {
        i.at.name(&n.key)
    }

    /// The room its `gap:` puts between its parts.
    pub fn gap(&self, t: &Tokens) -> Option<f32> {
        t.space("gap").map(|g| g * self.gauges.unwrap_or(1.))
    }

    // ---------------------------------------------------------------- values

    pub fn prop(&self, n: &Node, name: &str, i: &In) -> Value {
        self.ui.store.prop(n, name, &i.at).into_owned()
    }

    /// A prop's words; empty when it isn't there.
    pub fn said(&self, n: &Node, name: &str, i: &In) -> String {
        match self.ui.store.prop(n, name, &i.at).as_ref() {
            Value::Bool(false) => String::new(),
            v => text(v).into_owned(),
        }
    }

    pub fn num(&self, n: &Node, name: &str, i: &In) -> Option<f64> {
        number(&self.ui.store.prop(n, name, &i.at))
    }

    /// A flag: a word on its line, or a prop that holds.
    pub fn on(&self, n: &Node, name: &str, i: &In) -> bool {
        n.options.iter().any(|o| o == name) || truthy(&self.ui.store.prop(n, name, &i.at))
    }

    pub fn label(&self, n: &Node, i: &In) -> String {
        self.ui.store.label(n, &i.at)
    }

    /// Its second string, its figures in its `fmt:` as those in its words are.
    pub fn second(&self, n: &Node, i: &In) -> String {
        match n.sub() {
            Some(e) if matches!(*self.ui.store.eval(e, &i.at), Value::Bool(false)) => String::new(),
            _ => self.ui.store.second(n, &i.at),
        }
    }

    /// What a screen reader calls it: `label:`, its words, those of its `label for:`, its `#id`.
    pub fn name(&self, n: &Node, i: &In) -> String {
        [self.said(n, "label", i), self.label(n, i)].into_iter().find(|s| !s.trim().is_empty()).or_else(|| self.labelled_by(n, i)).or_else(|| n.id.clone()).unwrap_or_default()
    }

    /// What a control holds.
    pub fn value(&self, n: &Node, i: &In) -> Value {
        self.ui.value(n, &i.at).into_owned()
    }

    /// The same; the first, when it's a list.
    pub fn first(&self, n: &Node, i: &In) -> Value {
        match self.value(n, i) {
            Value::Array(a) => a.into_iter().next().unwrap_or_default(),
            v => v,
        }
    }

    /// What an element shows that isn't a control: its value, else its string.
    pub fn shows(&self, n: &Node, i: &In) -> Value {
        n.value.as_ref().or(n.text.as_ref()).map(|e| self.ui.store.eval(e, &i.at).into_owned()).unwrap_or_else(|| match &n.id {
            Some(id) => self.ui.store.get(id).clone(),
            None => Value::Null,
        })
    }

    pub fn off(&self, n: &Node, i: &In) -> bool {
        i.off || self.on(n, "disabled", i)
    }

    /// Whether `when:`, `unless:` and its behaviors let it draw.
    pub fn there(&self, n: &Node, i: &In) -> bool {
        n.prop("when").is_none_or(|e| truthy(&self.ui.store.eval(e, &i.at))) && !n.prop("unless").is_some_and(|e| truthy(&self.ui.store.eval(e, &i.at))) && (self.floats(n) || !self.shut(n, i))
    }

    // ---------------------------------------------------------------- style

    /// The states it's in, by the names its style knows them by.
    fn states(&self, n: &Node, i: &In) -> Vec<&'static str> {
        let mut on: Vec<&'static str> = STATES.into_iter().filter(|s| n.prop(s).is_some() && self.on(n, s, i)).collect();
        let id = self.id(n, i);
        if self.ui.pending(&id) {
            on.push("pending");
        } else if !self.ui.error(&id).is_empty() {
            on.push("failed");
        }
        if self.off(n, i) {
            on.push("disabled");
        }
        if i.picked {
            on.extend(["selected", "checked"]);
        }
        if i.lit {
            on.push("highlighted");
        }
        match n.kind.as_str() {
            "switch" | "checkbox" => on.push(if truthy(&self.value(n, i)) { "checked" } else { "unchecked" }),
            "toggle" if truthy(&self.value(n, i)) => on.push("pressed"),
            "popover" | "menu" | "panel" | "dialog" | "drawer" | "alert" | "collapsible" if truthy(&self.value(n, i)) => on.push("open"),
            "text" | "input" | "textarea" if blank(&self.shows(n, i)) => on.push("empty"),
            _ => {}
        }
        on
    }

    /// Its style tokens as they hold now.
    pub fn tokens(&self, n: &Node, i: &In) -> Tokens {
        if n.style.is_empty() {
            return Tokens::default();
        }
        self.styled(&n.style, i, &if n.style.states.is_empty() { vec![] } else { self.states(n, i) })
    }

    /// What its style says of one of its choices: only what it says of the state that one is in.
    pub fn chosen_look(&self, n: &Node, i: &In, on: bool) -> Tokens {
        self.evaled(in_states(&n.style, if on { &["checked", "selected"] } else { &["unchecked"] }), i)
    }

    /// A part's tokens (`> popup w:80`), in the states it's in.
    pub fn part(&self, n: &Node, name: &str, i: &In, on: &[&'static str]) -> Tokens {
        n.part(name).map(|p| self.styled(&p.style, i, on)).unwrap_or_default()
    }

    fn styled(&self, s: &Tokened, i: &In, on: &[&str]) -> Tokens {
        self.evaled(std::iter::once(&s.base).chain(in_states(s, on)), i)
    }

    fn evaled<'s>(&self, said: impl Iterator<Item = &'s BTreeMap<String, Expr>>, i: &In) -> Tokens {
        Tokens(said.flatten().map(|(k, e)| (k.clone(), self.ui.store.eval(e, &i.at).into_owned())).collect())
    }

    /// What the pointer, a press and the keyboard's focus paint over it.
    fn touched(&self, n: &Node, i: &In, s: &mut Style) {
        for (state, at) in [("hover", &mut s.hover), ("pressed", &mut s.pressed), ("focus", &mut s.focused)] {
            for (_, m) in n.style.states.iter().filter(|(name, _)| name == state) {
                let t = Tokens(m.iter().map(|(k, e)| (k.clone(), self.ui.store.eval(e, &i.at).into_owned())).collect());
                let mut p = t.paint(&self.look, Paint::default());
                if let Some(tone) = t.tone() {
                    p.bg = p.bg.or_else(|| Some(tone.soft(&self.look)));
                }
                *at = Some(p);
            }
        }
    }

    // ---------------------------------------------------------------- nodes

    /// A node as it is now; none while it isn't to be drawn, or has nothing to draw.
    pub fn node(&mut self, n: &Rc<Node>, i: &In) -> Option<View> {
        if self.floats(n) || !self.there(n, i) || i.slides && groups::slides(n) {
            return None;
        }
        let t = self.tokens(n, i);
        let mut v = self.make(n, i, &t)?;
        self.finish(n, i, &t, &mut v);
        Some(v)
    }

    fn make(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        match n.kind.as_str() {
            // Words for the host, for the engine, or for no one.
            "meta" | "data" | "def" | "style" | "logic" => None,

            "col" | "tab" | "pane" | "list" => self.col(n, i, t),
            "row" => self.row(n, i, t),
            "wrap" => self.wrap(n, i, t),
            "grid" => self.grid(n, i, t),
            "stack" => self.stack(n, i, t),
            "card" => self.card(n, i, t),
            "section" => self.section(n, i, t),
            "divider" => Some(self.divider(n, i)),
            "spacer" => Some(View::down(self.id(n, i), 0., vec![]).style(|s| s.grow = 1.)),
            "scroll" => self.scroll(n, i, t),
            "split" => self.split(n, i, t),

            "text" => self.text(n, i, t),
            "title" => self.title(n, i, t),
            "heading" => self.heading(n, i, t),
            "caption" => self.caption(n, i, t),
            "code" => self.code(n, i, t),
            "kbd" => self.kbd(n, i, t),
            "badge" => self.badge(n, i, t),
            "icon" => self.icon(n, i, t),
            "avatar" => self.avatar(n, i, t),
            "avatars" => self.avatars(n, i, t),
            "image" => self.image(n, i, t),
            "stat" => self.stat(n, i, t),
            "link" => self.link(n, i, t),
            "item" => self.item(n, i, t),
            "markdown" => self.markdown(n, i),
            "diff" => self.diff(n, i),
            "kv" => self.kv(n, i, t),
            "empty" => self.nothing(n, i, t),

            "button" => self.button(n, i, t),
            "toggle" => self.toggle(n, i, t),
            "toggles" => self.toggles(n, i, t),
            "switch" | "checkbox" => self.check(n, i, t),
            "slider" => self.slider(n, i, t),
            "segmented" => self.segmented(n, i, t),
            "select" => self.select(n, i, t),
            "input" => self.input(n, i, t),
            "rating" => self.rating(n, i, t),
            "meter" | "progress" => self.meter(n, i, t),
            "tabs" => self.tabs(n, i, t),

            "textarea" => self.textarea(n, i, t),
            "password" => self.password(n, i, t),
            "number" => self.number(n, i, t),
            "otp" => self.otp(n, i, t),
            "tokens" => self.tags(n, i, t),
            "file" => self.file(n, i, t),
            "color" => self.color(n, i, t),
            "cropper" => self.cropper(n, i, t),
            "field" => self.field(n, i, t),
            "fieldset" => self.fieldset(n, i, t),
            "label" => self.label_for(n, i, t),
            "radio" => self.radio(n, i, t),
            "checks" => self.checks(n, i, t),
            "date" | "dateinput" | "time" => self.when(n, i, t),
            "calendar" => self.calendar(n, i, t),

            "status" => self.status(n, i),
            "mark" => self.mark(n, i),
            "timer" => self.timer(n, i, t),
            "feed" => self.feed(n, i, t),
            "model" => self.model(n, i, t),
            "pick" => self.pick(n, i),
            "swatch" => self.swatch(n, i, t),
            "widget" => self.widget(n, i),
            "gallery" => self.gallery(n, i, t),
            "video" => self.video(n, i, t),
            "audio" => self.audio(n, i),

            "bars" | "lines" | "area" | "scatter" | "donut" | "histogram" | "sparkline" | "heatmap" => self.plot(n, i, t),
            "chart" => self.vega(n, i, t),

            "table" => self.table(n, i, t),
            "column" => None,
            "waterfall" => self.waterfall(n, i, t),
            "timeline" => self.timeline(n, i, t),
            "event" => self.timeline_event(n, i, t),
            "pagination" => self.pagination(n, i, t),
            "stepper" => self.stepper(n, i, t),
            "step" => self.col(n, i, t),

            "combobox" | "autocomplete" => self.combobox(n, i, t),
            "listbox" => self.listbox(n, i, t),
            "command" => self.command(n, i, t),
            "tree" => self.tree(n, i, t),
            "mention" => self.mention(n, i, t),

            "popover" => self.popover(n, i, t),
            "hovercard" => self.hovercard(n, i, t),
            "menu" => self.menu(n, i, t),
            "menubar" | "toolbar" => self.toolbar(n, i, t),
            "nav" => self.nav(n, i, t),
            "panel" => self.panel(n, i, t),
            "dialog" | "alert" | "drawer" => self.modal(n, i, t),
            "tooltip" => self.tooltip(n, i),
            "toast" => self.toast(n, i, t),
            "accordion" => self.accordion(n, i, t),
            "collapsible" => self.collapsible(n, i, t),
            "carousel" => self.carousel(n, i, t),

            "canvas" => self.canvas(n, i, t),
            "shader" => self.shader(n, i, t),
            "html" => self.html(n, i, t),
            "json" => self.col(n, i, t),
            _ => self.unknown(n, i, t),
        }
    }

    /// What any component takes: the box its style asks for, its tip, what's off, where the keyboard goes,
    /// and what its behaviors add. The box is the whole's; the rest is its own control's, when that's a part
    /// of what it draws (the field on a labelled line).
    fn finish(&mut self, n: &Rc<Node>, i: &In, t: &Tokens, v: &mut View) {
        if !t.0.is_empty() {
            t.frame(&mut v.style, &self.look);
            self.widths(n, i, v);
            if matches!(t.said("w").trim_matches(['[', ']']), "fit-content" | "max-content" | "fit" | "auto") && i.lay == Lay::Down {
                v.style.align = Some(Align::Start);
            }
            match n.kind.as_str() {
                // A cropper's `aspect:` is its cut's, a gallery's its frame's.
                "cropper" | "gallery" => v.style.aspect = None,
                // A film's shape is its own, not that of the words under it too.
                "video" if !v.kids.is_empty() => (v.style.h, v.style.aspect) = (None, None),
                // A chart is as tall as it says without what's over it and the room round it.
                "bars" | "lines" | "area" | "scatter" | "donut" | "histogram" | "heatmap" | "chart" => v.style.h = None,
                // A drawing with a shape keeps it: as tall as it says at most, across the middle.
                "canvas" | "shader" => {
                    if let (Some(shape), Some(Len::Pt(h))) = (v.style.aspect, v.style.h) {
                        (v.style.h, v.style.max_w, v.style.align) = (None, Some(Len::Pt(h * shape)), Some(Align::Center));
                        v.style.w = v.style.w.or(Some(Len::Of { of: 1. }));
                    }
                }
                // What a box says of its words holds for all in it that don't say otherwise.
                "col" | "row" | "wrap" | "grid" | "stack" | "card" | "section" | "list" | "scroll" => {
                    if t.has("mono") {
                        v.kids.iter_mut().for_each(coded);
                    }
                    v.style.paint.fg = v.style.paint.fg.take().or_else(|| self.toned(t));
                }
                _ => {}
            }
            // One as wide as it says is never wider than its room.
            if matches!(v.style.w, Some(Len::Pt(_))) {
                v.style.max_w = v.style.max_w.or(Some(Len::Of { of: 1. }));
            }
        }
        if !n.style.states.is_empty() {
            self.touched(n, i, &mut v.style);
        }
        let id = self.id(n, i);
        let tip = self.said(n, "tip", i);
        let wrong = self.ui.error(&id).to_string();
        let off = self.off(n, i);
        {
            let own = own(v, &id);
            if !tip.is_empty() {
                own.tip = Some(tip);
            } else if !wrong.is_empty() && !matches!(own.part, Part::Tick { .. } | Part::Entry { .. } | Part::Pick(_) | Part::Model(_)) {
                own.tip = Some(wrong);
            }
            own.said.off |= off;
        }
        if n.prop("focus").is_some() && self.on(n, "focus", i) {
            self.out.keen.insert(id);
        }
        self.behave(n, i, t, v);
        self.out.shows |= match n.kind.as_str() {
            "col" | "row" | "wrap" | "grid" | "stack" | "card" | "section" | "list" | "scroll" | "split" | "tab" | "tabs" | "pane" | "fieldset" | "divider" | "spacer" | "heading" | "caption" | "label" | "step" | "json" | "dialog" | "alert" | "drawer" | "toast" => false,
            // One that says what goes in it is there to be filled in; a bare one adds to a list or searches it.
            "field" | "input" => !self.label(n, i).is_empty(),
            _ => true,
        };
    }

    /// What a width said in points comes to where it's drawn.
    fn widths(&self, n: &Node, i: &In, v: &mut View) {
        let s = self.sizes();
        let points = |w: Option<Len>| if let Some(Len::Pt(w)) = w { Some(w) } else { None };
        // A column of words is wide enough for them: a phone's are larger.
        if self.phone() && let Part::Text(t) = &v.part {
            let more = s.larger(t.size);
            for w in [&mut v.style.w, &mut v.style.min_w, &mut v.style.max_w] {
                *w = points(*w).map(|w| Len::Pt((w * more).round())).or(*w);
            }
        }
        if !i.alone() || i.framed {
            return;
        }
        match n.kind.as_str() {
            // Where Jot's own page puts a card on it, or one box round it all, here that's the cell: it's as wide.
            kind if (matches!(kind, "card" | "section") || self.outer.as_ref() == Some(&n.key)) && !n.has("resizable") => {
                v.style.w = v.style.w.filter(|w| matches!(w, Len::Of { .. }));
                v.style.max_w = v.style.max_w.filter(|w| matches!(w, Len::Of { .. }));
                v.style.keep = false;
            }
            // A picture that isn't as wide as its cell starts where words do.
            "stack" | "image" | "canvas" | "shader" | "model" | "video" | "html" | "feed" | "gallery" if v.style.align.is_none() => {
                let wide = points(v.style.w).or(points(v.style.max_w));
                if wide.zip(self.ui.env.width).is_some_and(|(w, room)| w + 2. * s.inset <= room) {
                    v.style.margin[3] += s.inset;
                }
            }
            _ => {}
        }
    }

    /// The kids a container draws, for each of its rows when it repeats: as items to pick, move and go
    /// through when its behaviors say so.
    pub fn kids(&mut self, n: &Rc<Node>, i: &In) -> Vec<View> {
        let (mut kids, items) = match self.group(n, i) {
            Some(kids) => (kids, !["pad", "spans", "preview", "grid", "spatial"].iter().any(|b| n.has(b))),
            None => match self.repeats(n, i) {
                Some(items) => (items.iter().filter_map(|it| self.repeated(n, it, i)).collect(), true),
                None => (self.each(&n.kids, i), n.kind == "list"),
            },
        };
        let down = matches!(n.kind.as_str(), "col" | "list" | "card" | "section" | "scroll" | "tab" | "pane" | "step");
        // Close (`gap:1`) is what a list's lines are; more sets its items apart, and none at all makes them one thing.
        let close = |e: &Expr| number(&self.ui.store.eval(e, &i.at)) == Some(1.);
        if items && down && self.phone() && i.alone() && n.style.get("gap").is_none_or(close) {
            self.lines_of(&mut kids);
        }
        kids
    }

    pub fn each(&mut self, kids: &[Rc<Node>], i: &In) -> Vec<View> {
        kids.iter().filter_map(|k| self.node(k, i)).collect()
    }

    /// The elements a container that draws its own lines lists (tabs, events, steps): its kids, each for every one of
    /// its rows when it repeats, with where they read from.
    pub fn listed(&self, n: &Node, i: &In, what: impl Fn(&Node) -> bool) -> Vec<(Rc<Node>, In)> {
        let places = self.repeats(n, i).map_or_else(|| vec![i.clone()], |rows| rows.iter().map(|it| i.at(&it.at)).collect());
        let mut out = vec![];
        for i in places {
            out.extend(n.kids.iter().filter(|k| self.drawn(k) && what(k) && self.there(k, &i)).map(|k| (k.clone(), i.clone())));
        }
        out
    }

    /// What one of those is called: its string, else its value's words.
    pub fn worded(&self, n: &Node, i: &In) -> String {
        match &n.value {
            Some(e) if n.text.is_none() => self.ui.store.shown(&self.ui.store.eval(e, &i.at), &self.said(n, "fmt", i)),
            _ => self.label(n, i),
        }
    }

    /// What one of those is known by in the `#id` of what lists it: its `value:`, its id, what it's called. The one
    /// written for every row has an id that doesn't say which.
    pub fn known(&self, n: &Node, i: &In, repeats: bool) -> String {
        let id = n.id.clone().filter(|_| !repeats).unwrap_or_default();
        [self.said(n, "value", i), id, self.said(n, "id", i), self.worded(n, i)].into_iter().find(|w| !w.is_empty()).unwrap_or_else(|| self.id(n, i))
    }

    /// Its kids along a bar, each of a row's on its own.
    pub fn spread(&mut self, n: &Rc<Node>, i: &In) -> Vec<View> {
        if let Some(kids) = self.group(n, i) {
            return kids;
        }
        self.listed(n, i, |_| true).iter().filter_map(|(k, i)| self.node(k, i)).collect()
    }

    /// The rows it draws its kids for; none when it draws them once.
    pub fn repeats(&self, n: &Node, i: &In) -> Option<Vec<Item>> {
        self.ui.store.items(n, &i.at)
    }

    /// One row's kids: the one as it is, several down a column of their own.
    pub fn repeated(&mut self, n: &Rc<Node>, it: &Item, i: &In) -> Option<View> {
        let several = n.kids.iter().filter(|k| self.drawn(k)).count() > 1;
        let inner = if several && i.lay == Lay::Line { In { lay: Lay::Down, ..i.at(&it.at) } } else { i.at(&it.at) };
        let mut kids = self.each(&n.kids, &inner);
        match kids.len() {
            0 => None,
            1 if !several => kids.pop(),
            _ => Some(View::down(it.at.prefix(), 0., kids)),
        }
    }

    /// Whether a kind of node ever draws in its place.
    pub fn drawn(&self, n: &Node) -> bool {
        !matches!(n.kind.as_str(), "meta" | "data" | "def" | "style" | "logic")
    }

    // ---------------------------------------------------------------- hands

    /// What a view does with what happens to it.
    pub fn hand(&mut self, id: &str, f: impl Fn(&mut Ui, &Event) + 'static) {
        self.out.hands.entry(id.into()).or_default().push(Rc::new(f));
    }

    /// What a component draws itself, in a Canvas of its own (a color's area, a crop's shade): asked for the
    /// drawing again whenever `seq` moves or its box changes.
    pub fn painted(&mut self, id: &str, seq: u32, f: impl Fn(&Ui, &Frame) -> Drawing + 'static) -> View {
        self.out.painters.insert(id.into(), Rc::new(f));
        View::new(id, Part::Canvas { seq })
    }

    /// Does it on a press.
    pub fn on_press(&mut self, id: &str, f: impl Fn(&mut Ui) + 'static) {
        self.hand(id, move |ui, e| {
            if matches!(e, Event::Press { .. }) {
                f(ui);
            }
        });
    }

    /// Whether a press on it does anything.
    pub fn acts(&self, n: &Node, i: &In) -> bool {
        does(self.ui, n, &i.at)
    }

    /// Makes an element that isn't a control take the press its line says it does.
    pub fn pressable(&mut self, n: &Rc<Node>, i: &In, v: &mut View) {
        if i.held || !self.acts(n, i) || self.off(n, i) {
            return;
        }
        v.on.press = true;
        v.said.role.get_or_insert(Role::Button);
        let id = v.id.clone();
        let (n, at) = (n.clone(), i.at.clone());
        self.on_press(&id, move |ui| press(ui, &n, &at));
    }

    /// How many times a field's words were set by something other than the person typing them: it takes them
    /// as this moves.
    pub fn seq(&mut self, id: &str, words: &str) -> u32 {
        let h = self.ui.held(id);
        let seq = if h.words == words { h.seq } else { h.seq + 1 };
        self.out.wrote.push((id.into(), words.into(), seq));
        seq
    }

    // ---------------------------------------------------------------- time

    /// Draw again at a moment (ms since 1970).
    pub fn again(&mut self, at: f64) {
        self.out.due = Some(self.out.due.map_or(at, |d| d.min(at)));
    }

    // ---------------------------------------------------------------- what's wrong

    pub fn fault(&mut self, n: &Node, message: impl Into<String>) {
        self.fault_at(n, None, message);
    }

    pub fn fault_at(&mut self, n: &Node, line: Option<u32>, message: impl Into<String>) {
        self.out.faults.push(Fault { block: n.kind.clone(), node: n.key.clone(), line, node_line: n.line(), message: message.into() });
    }

    /// What's missing but may still come: said only once it hasn't.
    pub fn fault_later(&mut self, n: &Node, message: impl Into<String>) {
        self.out.late.push(Fault { block: n.kind.clone(), node: n.key.clone(), line: None, node_line: n.line(), message: message.into() });
    }

    // ---------------------------------------------------------------- pieces every family uses

    /// Room round what's on a line of its own: the cell's inset across, `y` above and below.
    pub fn inset(&self, i: &In, v: View, y: f32) -> View {
        if !i.alone() {
            return v;
        }
        let x = self.sizes().inset;
        v.style(|s| s.pad = [y, x, y, x])
    }

    /// Room above and below what's `tall` so it makes a line.
    pub fn room(&self, tall: f32) -> f32 {
        ((self.sizes().row - tall) / 2.).max(0.)
    }

    /// A control and its label on a line: the label first, quiet, in a column of its own so one under another
    /// lines up; the control after it, across what's left when it `fills`, else at the line's end. Down the
    /// widget it's one of the house's lines, a hairline under it. The control keeps the element's name, the line
    /// is `<name>.line`; with no label, and not on a line of its own, it's the control alone.
    pub fn labelled(&self, i: &In, label: &str, control: View, fills: bool) -> View {
        // A phone has no room beside what fills its line.
        if self.phone() && fills && i.alone() {
            return self.beneath(i, label, control);
        }
        let s = self.sizes();
        let id = control.id.clone();
        if label.is_empty() && !i.alone() {
            return control;
        }
        let mut kids = vec![];
        if !label.is_empty() {
            kids.push(self.words(format!("{id}.label"), label, s.body, Some(&self.look.ink2)).style(|st| {
                st.min_w = Some(Len::Pt(if self.phone() { 72. } else { 64. }));
                st.keep = fills;
                st.grow = if fills { 0. } else { 1. };
            }));
        }
        kids.push(control.style(|st| if fills && st.w.is_none() { st.grow = 1. } else { st.keep = true }));
        let line = View::across(format!("{id}.line"), s.gap, kids).style(|st| st.min_h = Some(Len::Pt(s.row)));
        self.lined_off(i, line)
    }

    /// One of the house's lines a control is on: in from the cell's edges, a hairline under it.
    pub fn lined_off(&self, i: &In, v: View) -> View {
        if !i.alone() {
            return v;
        }
        let x = self.sizes().inset;
        let y = if self.phone() { 6. } else { 2. };
        self.line_under(i, v.style(|s| s.pad = [y, x, y, x]))
    }

    /// The hairline under a control on a line of its own. A phone's has room round it, and no line.
    pub fn line_under(&self, i: &In, v: View) -> View {
        if i.alone() && !self.phone() { v.edge(2, Weight::Hair) } else { v }
    }

    /// Whether a field here is its whole line, with no box: on a phone it always has one.
    pub fn bare(&self, i: &In) -> bool {
        i.alone() && !self.phone()
    }

    /// The words that name a control from over it, and their ink.
    pub fn named_over(&self) -> (Type, &str) {
        if self.phone() { (self.sizes().xs, &self.look.ink3) } else { (self.sizes().body, &self.look.ink2) }
    }

    /// The box a phone draws round a field, round what's in it with the field: its glyph, its key, words already in.
    pub fn in_a_box(&self, v: View) -> View {
        let ink = if self.look.dark { "#333333" } else { "#9c9c9c" };
        v.style(|st| {
            (st.min_h, st.radius, st.pad) = (Some(Len::Pt(self.sizes().field)), 9., [0., 12., 0., 12.]);
            st.paint.lines = round(ink);
        })
    }

    /// A field with its glyph before it: on a phone, in its box.
    pub fn glyphed(&self, id: &str, glyph: &str, mut field: View) -> View {
        if glyph.is_empty() {
            return field;
        }
        field.style.grow = 1.;
        if self.phone() && let Part::Field(f) = &mut field.part {
            f.bare = true;
        }
        let v = View::across(format!("{id}.glyphed"), if self.phone() { 10. } else { 6. }, vec![self.glyph(format!("{id}.i"), glyph, Some(&self.look.ink2)), field]);
        if self.phone() { self.in_a_box(v) } else { v }
    }

    /// A key with words among others along a bar. A phone's flat one is underlined, as a link: there it's words alone,
    /// with room to press them.
    pub fn barred(&self, mut key: View) -> View {
        if !self.phone() || !key.kids.iter().any(|k| matches!(k.part, Part::Text(_))) {
            return key;
        }
        if let Part::Key { look, .. } = &mut key.part {
            *look = KeyLook::Bare;
        }
        for kid in &mut key.kids {
            if let Part::Text(t) = &mut kid.part {
                t.weight = 500;
            }
        }
        key.style(|st| (st.pad, st.min_h, st.radius) = ([0., 8., 0., 8.], Some(Len::Pt(self.sizes().key)), 6.))
    }

    /// Words that are kept with others, in a small box with a key that takes them out: `<id>.x`.
    pub fn chip(&self, id: &str, words: &str, still: bool) -> View {
        let mut line = self.words(format!("{id}.t"), words, self.sizes().small, None);
        if let Part::Text(t) = &mut line.part {
            t.lines = 1;
        }
        let mut kids = vec![line];
        if !still {
            let mut key = self.only(&format!("{id}.x"), "x", &format!("Remove {words}")).style(|s| s.keep = true);
            if self.phone() {
                // Among words, a glyph no larger than they are.
                if let Part::Key { size, .. } = &mut key.part {
                    *size = KeySize::Small;
                }
                if let Some(Part::Icon { size, .. }) = key.kids.first_mut().map(|k| &mut k.part) {
                    *size -= 4.;
                }
            }
            kids.push(key);
        }
        View::across(id, 2., kids)
            .style(|st| {
                st.pad = [1., if still { 6. } else { 0. }, 1., 6.];
                (st.radius, st.keep, st.max_w) = (4., true, Some(Len::Of { of: 1. }));
                st.paint.lines = std::array::from_fn(|_| Some(Edge { weight: Weight::Section, ink: None }));
            })
            .said(|a| a.role = Some(Role::ListItem))
    }

    /// What's wrong with a control, said under it as the house says it: small, in red.
    pub fn wrong(&self, id: &str, words: &str, i: &In) -> View {
        let s = self.sizes();
        let v = self.words(format!("{id}.wrong"), words, s.small, Some(&Tone::Danger.ink(&self.look))).said(|s| (s.role, s.live) = (Some(Role::Alert), Some(false)));
        if i.alone() { v.style(|st| st.pad = [0., s.inset, 4., s.inset]) } else { v }
    }

    /// Plain words.
    pub fn words(&self, id: impl Into<String>, words: impl Into<String>, t: Type, ink: Option<&str>) -> View {
        View::new(id, Part::Text(Text { runs: vec![Run { t: words.into(), ..Run::default() }], size: t.size, line: t.line, weight: t.weight, ink: ink.map(str::to_string), ..Text::default() }))
    }

    /// A glyph of Jot's set, at the size of the house's marks.
    pub fn glyph(&self, id: impl Into<String>, name: &str, ink: Option<&str>) -> View {
        self.glyph_at(id, name, self.sizes().glyph, ink)
    }

    pub fn glyph_at(&self, id: impl Into<String>, name: &str, size: f32, ink: Option<&str>) -> View {
        let (name, path) = icon(name);
        View::new(id, Part::Icon { name, path, size, ink: ink.map(str::to_string), solid: false }).style(|s| s.keep = true).said(|s| s.hidden = true)
    }

    /// A key: its words, and its glyph before them.
    pub fn key(&self, id: &str, look: KeyLook, words: &str, glyph: &str) -> View {
        let mut v = View::new(id, Part::Key { look, size: KeySize::Regular, latched: false, busy: false });
        if !glyph.is_empty() {
            v.kids.push(self.glyph(format!("{id}.i"), glyph, None));
        }
        if words.is_empty() {
            v.said.label = glyph.replace('-', " ");
        } else {
            v.kids.push(self.words(format!("{id}.t"), words, self.sizes().body, None));
        }
        v
    }

    /// A key of a glyph alone, named by its tip.
    pub fn only(&self, id: &str, glyph: &str, name: &str) -> View {
        let mut v = self.key(id, KeyLook::Flat, "", glyph).said(|s| s.label = name.into());
        v.tip = Some(name.into());
        v
    }

    /// Each of its lines a line of the house's below it, but the last.
    pub fn ruled(&self, kids: &mut [View], weight: Weight) {
        let last = kids.len().saturating_sub(1);
        for v in &mut kids[..last] {
            v.style.paint.lines[2] = Some(Edge { weight, ink: None });
        }
    }

    /// A tone's ink for words, or none for the ink they're in.
    pub fn toned(&self, t: &Tokens) -> Option<String> {
        t.get("fg").and_then(|v| t.paint(&self.look, Paint::default()).fg.filter(|_| !v.is_null())).or_else(|| t.tone().filter(|t| *t != Tone::Neutral).map(|t| t.ink(&self.look)))
    }
}

/// A line of `ink` all round.
fn round(ink: &str) -> [Option<Edge>; 4] {
    std::array::from_fn(|_| Some(Edge { weight: Weight::Section, ink: Some(ink.into()) }))
}

/// Draws a field's box in `ink`: its own, or the one it's in with something else. Answers whether it's in none yet.
fn boxed_in(v: &mut View, field: &str, ink: &str) -> bool {
    let own = matches!(&v.part, Part::Field(f) if !f.bare);
    let bare = if v.id == field { !own } else { v.kids.iter_mut().any(|k| boxed_in(k, field, ink)) };
    if v.id == field && own || bare && v.style.radius > 0. && v.style.paint.lines[0].is_some() {
        v.style.paint.lines = round(ink);
        return false;
    }
    bare
}

/// A component's own control in what it drew: the view with its name, else the whole.
pub(crate) fn own<'v>(v: &'v mut View, id: &str) -> &'v mut View {
    fn way(v: &View, id: &str, deep: u8) -> Option<Vec<usize>> {
        if v.id == id {
            return Some(vec![]);
        }
        if deep == 0 {
            return None;
        }
        v.kids.iter().enumerate().find_map(|(k, kid)| {
            let mut w = way(kid, id, deep - 1)?;
            w.insert(0, k);
            Some(w)
        })
    }
    let path = way(v, id, 3).unwrap_or_default();
    path.into_iter().fold(v, |v, k| &mut v.kids[k])
}

/// Its words, and those of what it holds, in the face for code; a key's and a plate's stay their own.
fn coded(v: &mut View) {
    match &mut v.part {
        Part::Text(t) if t.face == Face::Sans => t.face = Face::Mono,
        Part::Key { .. } => return,
        _ => {}
    }
    v.kids.iter_mut().for_each(coded);
}

/// A glyph's name and its strokes; one Jot doesn't have is its sparkle, as everywhere.
pub(crate) fn icon(name: &str) -> (String, String) {
    let path = jot_runtime::icons::icon(name);
    (if path.is_some() { name } else { "sparkle" }.into(), path.or_else(|| jot_runtime::icons::icon("sparkle")).unwrap_or_default().into())
}

/// Whether a press on an element does anything.
pub(crate) fn does(ui: &Ui, n: &Node, at: &At) -> bool {
    let says = |k: &str| !matches!(*ui.store.prop(n, k, at), Value::Bool(false)) && !ui.store.said(n, k, at).trim().is_empty();
    !n.events.is_empty() || ["open", "copy", "toggles", "opens", "set", "inc", "dec"].iter().any(|k| n.prop(k).is_some()) || says("href") || says("action")
}

/// A press of an element: asked again first when it says `confirm:`, then what it copies, opens, flips
/// and steps, then its actions.
pub(crate) fn press(ui: &mut Ui, n: &Rc<Node>, at: &At) {
    let name = at.name(&n.key);
    if ui.pending(&name) || stuck(ui, n, at) {
        return;
    }
    if n.prop("confirm").is_some() && !ui.held(&name).open {
        let said = ui.store.said(n, "confirm", at);
        ui.hold(&name).open = true;
        ui.say(&format!("{}? Press again", if said.is_empty() || said == "true" { "Confirm" } else { &said }), false);
        let key = name.clone();
        ui.later(&format!("confirm {name}"), 3000., move |ui| ui.hold(&key).open = false);
        return;
    }
    if ui.held(&name).open && n.prop("confirm").is_some() {
        ui.hold(&name).open = false;
        ui.cancel(&format!("confirm {name}"));
    }
    if n.prop("copy").is_some() {
        ui.copy(n, at);
        let key = name.clone();
        ui.hold(&name).at = Some("copied".into());
        ui.later(&format!("copied {name}"), 1600., move |ui| ui.hold(&key).at = None);
    }
    let href = ui.store.said(n, "href", at);
    if !href.is_empty() {
        ui.open(&href);
    }
    writes(ui, n, at);
    let then = ui.shuts.get(&name).cloned();
    ui.fire(n, at, Press { then, ..Press::default() });
}

/// A control's new value: written, and its actions told; when they ask the agent first, only once it says yes.
pub(crate) fn choose(ui: &mut Ui, n: &Rc<Node>, at: &At, value: Value) {
    if n.before() {
        let (k, a, v) = (n.clone(), at.clone(), value.clone());
        let then = when_done(move |ui, _| ui.put(&k, &a, v.clone()));
        return ui.fire(n, at, Press { value, then: Some(then), ..Press::default() });
    }
    ui.put(n, at, value.clone());
    ui.fire(n, at, Press { value, ..Press::default() });
}

/// The same for one that offers choices: the one that's put in, or taken out, does what it does of its own first.
pub(crate) fn elect(ui: &mut Ui, n: &Rc<Node>, at: &At, value: Value) {
    let next = match &value {
        Value::Array(a) => a.clone(),
        v if blank(v) => vec![],
        v => vec![v.clone()],
    };
    let now = lists::chosen(ui, n, at, value.is_array());
    let changed = next.iter().find(|v| !lists::among(&now, v)).or_else(|| now.iter().find(|v| !lists::among(&next, v))).cloned();
    let own = changed.as_ref().and_then(|v| ui.store.offers(n, at).into_iter().find(|o| same(&o.opt.value, v))).and_then(|o| Some((o.node?, o.at)));
    match own.filter(|(k, place)| does(ui, k, place)) {
        Some((k, place)) => {
            let (n, at) = (n.clone(), at.clone());
            own_first(ui, &k, &place, changed.unwrap_or_default(), move |ui| choose(ui, &n, &at, value.clone()));
        }
        None => choose(ui, n, at, value),
    }
}

/// What one of a list does of its own when it's picked: its actions, asked first when they ask, then what it copies,
/// opens and writes, and after that the rest.
pub(crate) fn own_first(ui: &mut Ui, n: &Rc<Node>, at: &At, value: Value, rest: impl Fn(&mut Ui) + 'static) {
    if ui.pending(&at.name(&n.key)) {
        return;
    }
    let (k, place) = (n.clone(), at.clone());
    let rest = move |ui: &mut Ui| {
        if k.prop("copy").is_some() {
            ui.copy(&k, &place);
        }
        let href = ui.store.said(&k, "href", &place);
        if !href.is_empty() {
            ui.open(&href);
        }
        writes(ui, &k, &place);
        rest(ui);
    };
    if n.before() {
        ui.fire(n, at, Press { value, then: Some(when_done(move |ui, _| rest(ui))), ..Press::default() });
    } else {
        ui.fire(n, at, Press { value, ..Press::default() });
        rest(ui);
    }
}

/// What a press writes: `toggles:` flips, `set:` writes `to:`, `inc:` and `dec:` step between `min:` and `max:`.
pub(crate) fn writes(ui: &mut Ui, n: &Node, at: &At) {
    let target = |k: &str| n.prop(k).and_then(Expr::data).map(str::to_string);
    if let Some(id) = target("toggles").or_else(|| target("opens")) {
        let now = truthy(&ui.store.read(&id));
        // The press that's on its key may be what just put it away.
        if now || !traits::just_gone(ui, &id) {
            overlays::turned(ui, &id, Value::Bool(!now));
        }
    }
    if let Some(id) = target("set") {
        let v = ["to", "value"].iter().find(|k| n.prop(k).is_some()).map_or(Value::Bool(true), |k| ui.store.prop(n, k, at).into_owned());
        ui.set(&id, v);
    }
    let step = number(&ui.store.prop(n, "step", at)).filter(|s| *s != 0.).unwrap_or(1.);
    for (key, by) in [("inc", step), ("dec", -step)] {
        if let Some(id) = target(key) {
            let (lo, hi) = bounds(ui, n, at);
            let now = number(&ui.store.read(&id)).unwrap_or(0.);
            // To the step's own places: 0.1 + 0.2 is 0.3.
            let places = decimals(step);
            let next = ((now + by) * 10f64.powi(places)).round() / 10f64.powi(places);
            ui.set(&id, jot_runtime::value::num(next.clamp(lo, hi.max(lo))));
        }
    }
}

/// How many places a step has after its point.
pub(crate) fn decimals(step: f64) -> i32 {
    (0..=6).find(|p| ((step * 10f64.powi(*p)).round() - step * 10f64.powi(*p)).abs() < 1e-9).unwrap_or(6)
}

fn bounds(ui: &Ui, n: &Node, at: &At) -> (f64, f64) {
    let of = |k: &str| n.prop(k).and_then(|e| number(&ui.store.eval(e, at)));
    (of("min").unwrap_or(f64::NEG_INFINITY), of("max").unwrap_or(f64::INFINITY))
}

/// Whether a stepper is at its end.
pub(crate) fn stuck(ui: &Ui, n: &Node, at: &At) -> bool {
    let (lo, hi) = bounds(ui, n, at);
    let now = |k: &str| n.prop(k).and_then(Expr::data).map(|id| number(&ui.store.read(id)).unwrap_or(0.));
    now("inc").is_some_and(|v| v >= hi) || now("dec").is_some_and(|v| v <= lo)
}

/// What follows a call only when it went well.
pub(crate) fn when_done(f: impl Fn(&mut Ui, &Value) + 'static) -> Then {
    Rc::new(move |ui, got| {
        if let Ok(v) = got {
            f(ui, v);
        }
    })
}
