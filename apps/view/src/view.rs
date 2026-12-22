//! What a client draws: one tree of parts for a widget, every value worked out, every color picked.
//! `Ui` (`ui.rs`) makes it from the widget's Jot and makes it again whenever something changed; the
//! desktop draws it in gpui, the iPhone in SwiftUI. A client keeps nothing about a widget but what
//! only it can know (a scroll's place, a field's caret, what the pointer is over), under each view's
//! `id`, which stays the same from one tree to the next.
//!
//! Lengths are points at the standard text size: a client scales every one with the person's text
//! size. A color is "#rrggbb" or "#rrggbbaa". What a view answers to is in its `on`; the client
//! sends what happened as an `Event` (`event.rs`) with the view's id.
//!
//! In JSON (the iPhone), a view is its part's fields, `part` naming it, beside `id`, `style`, `on`,
//! `said`, `tip` and `kids`; what's at its default is left out.

use serde::Serialize;
use serde_json::Value;

fn no(b: &bool) -> bool {
    !*b
}

fn zero(n: &f32) -> bool {
    *n == 0.
}

fn plain<T: Default + PartialEq>(v: &T) -> bool {
    *v == T::default()
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct View {
    pub id: String,
    #[serde(flatten)]
    pub part: Part,
    #[serde(skip_serializing_if = "plain")]
    pub style: Style,
    #[serde(skip_serializing_if = "plain")]
    pub on: On,
    #[serde(skip_serializing_if = "plain")]
    pub said: Said,
    /// Words shown by it while the pointer rests on it (a long press on a phone).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tip: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub kids: Vec<View>,
}

/// What a view is. Those from `Pair` on are the house's own parts, each drawn as its app draws it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "part", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Part {
    // ---------------------------------------------------------------- layout
    /// Kids along a line (flexbox): `gap` between them along it and `line_gap` between lines when
    /// they `wrap`. A kid takes its own size plus its `grow` share of what's left; one that doesn't
    /// `keep` gives way (its words shorten or wrap) when there's too little room.
    Flow {
        dir: Dir,
        #[serde(skip_serializing_if = "zero")]
        gap: f32,
        #[serde(skip_serializing_if = "zero")]
        line_gap: f32,
        align: Align,
        justify: Justify,
        #[serde(skip_serializing_if = "no")]
        wrap: bool,
    },
    /// Kids in equal columns, row after row: at most `most`, each never narrower than `least`. A last
    /// row with fewer stretches to fill. `ruled` draws the cell hairline between cells, never round them.
    Grid {
        most: u32,
        #[serde(skip_serializing_if = "zero")]
        least: f32,
        #[serde(skip_serializing_if = "zero")]
        gap: f32,
        #[serde(skip_serializing_if = "no")]
        ruled: bool,
    },
    /// Kids one over another, the last on top, all in the first one's box (or the style's size). A
    /// kid with a `place` sits there; one without fills.
    Over,
    /// Its one kid, scrolled. `stick` keeps the end in sight as it grows, until the person scrolls up.
    Scroll {
        axis: Axis,
        #[serde(skip_serializing_if = "no")]
        stick: bool,
    },
    /// A line across (or `down`).
    Rule { weight: Weight, #[serde(skip_serializing_if = "no")] down: bool },

    // ---------------------------------------------------------------- words and pictures
    Text(Text),
    /// A glyph from Jot's icon set (`name`), its strokes also as an SVG `path` on a 24 box for a
    /// client without its own.
    Icon { name: String, path: String, size: f32, #[serde(skip_serializing_if = "Option::is_none")] ink: Option<String>, #[serde(skip_serializing_if = "no")] solid: bool },
    /// One of the house's marks (`ui/marks.rs`, `Look/Marks.swift`).
    Mark { mark: Mark, size: f32 },
    /// A picture: its address (http(s), a blob's or a file's route, `data:`), how it fits its box.
    /// With no height or aspect in its style it takes the picture's own shape at its width.
    Image { src: String, fit: Fit, #[serde(skip_serializing_if = "String::is_empty")] alt: String },
    /// A color, as a dot hairlined so black and white both show; `chosen` rings it. None: an empty one.
    Swatch { color: Option<String>, size: f32, #[serde(skip_serializing_if = "no")] chosen: bool, #[serde(skip_serializing_if = "no")] square: bool },
    /// A document's Markdown, drawn as the app draws Markdown (its chat's), selectable.
    Markdown { md: String },
    /// Code in a block, in its language's colors where the app has them.
    Code { code: String, #[serde(skip_serializing_if = "String::is_empty")] lang: String },

    // ---------------------------------------------------------------- controls, in each app's own kit
    /// A key: its kids are its words and glyphs. Off (`said.off`), it's dimmed and takes no press.
    Key {
        look: KeyLook,
        size: KeySize,
        /// Held down: a chosen chip, a toggle that's on.
        #[serde(skip_serializing_if = "no")]
        latched: bool,
        /// Its call is out: a spinner where its glyph is, no press.
        #[serde(skip_serializing_if = "no")]
        busy: bool,
    },
    /// Its `Change` is the new bool. The words beside it are other views.
    Switch { value: bool },
    /// A tick box, or a round one. Its `Change` is the new bool.
    Check { value: bool, #[serde(skip_serializing_if = "no")] mixed: bool, #[serde(skip_serializing_if = "no")] round: bool },
    /// A value on a track. `figure` is the value in words. `Change` as it moves, `Commit` let go.
    Slider {
        #[serde(skip_serializing_if = "String::is_empty")]
        label: String,
        #[serde(skip_serializing_if = "String::is_empty")]
        figure: String,
        min: f64,
        max: f64,
        #[serde(skip_serializing_if = "Option::is_none")]
        step: Option<f64>,
        value: f64,
        /// Words under the track, each at its value.
        #[serde(skip_serializing_if = "Vec::is_empty")]
        ticks: Vec<(f64, String)>,
    },
    /// One of a few, side by side. `strip` is a tab list. Its `Change` is the option's value.
    Segmented { options: Vec<Opt>, value: String, #[serde(skip_serializing_if = "no")] strip: bool },
    /// One of a list (or several, when `many`), its words and a ⌃⌄. `find` puts a search on its list.
    /// Its `Change` is the value, or the list of them.
    Select {
        options: Vec<Opt>,
        value: Vec<String>,
        #[serde(skip_serializing_if = "String::is_empty")]
        placeholder: String,
        #[serde(skip_serializing_if = "no")]
        many: bool,
        #[serde(skip_serializing_if = "no")]
        find: bool,
    },
    Field(Field),
    /// A day, a time, or both. Its `Change` is ISO: "2026-12-24", "09:30", "2026-12-24T09:30".
    When { value: String, date: bool, time: bool, #[serde(skip_serializing_if = "String::is_empty")] min: String, #[serde(skip_serializing_if = "String::is_empty")] max: String },
    /// Rows on a wheel, the middle one chosen (a phone's own wheel). Its `Change` is the value.
    Wheel { options: Vec<Opt>, value: String },

    // ---------------------------------------------------------------- what opens
    /// Its first kid, and while `open` its second, floating by it. `Dismiss` when the person presses
    /// away or Escape. `hover`: it opens under a resting pointer (the client sends `Open`).
    Popup { open: bool, side: Side, align: Align, #[serde(skip_serializing_if = "no")] hover: bool, #[serde(skip_serializing_if = "no")] match_width: bool },
    /// Its first kid; pressed (or, when `context`, right-pressed or held), a menu of `items`. The
    /// chosen one is `Choose` with its id.
    Menu { items: Vec<MenuItem>, #[serde(skip_serializing_if = "no")] context: bool },
    /// While `open`, its one kid over the window. An `alert` stays until answered.
    Modal { open: bool, kind: ModalKind, #[serde(skip_serializing_if = "String::is_empty")] title: String, #[serde(skip_serializing_if = "String::is_empty")] detail: String, #[serde(skip_serializing_if = "Vec::is_empty")] snap: Vec<f32> },
    /// While `open`, its one kid along the window's (the screen's) foot for `ms` (0: until dismissed),
    /// then `Dismiss`.
    Toast { open: bool, ms: u32 },
    /// A row (its first kid) that slides aside to show what it does: keys at its end (and its start).
    /// Pressed, one is `Choose` with its id; a full slide is the first.
    Swipe { end: Vec<MenuItem>, #[serde(skip_serializing_if = "Vec::is_empty")] start: Vec<MenuItem> },
    /// Kids side by side, one page (`per` of them) in sight, slid with a finger or a trackpad. Its
    /// `Change` is the page's index.
    Pager { index: usize, per: u32 },

    // ---------------------------------------------------------------- live
    Feed(Feed),
    Model(Model),
    Video { src: String, #[serde(skip_serializing_if = "String::is_empty")] poster: String, #[serde(skip_serializing_if = "String::is_empty")] captions: String, #[serde(skip_serializing_if = "String::is_empty")] title: String, #[serde(skip_serializing_if = "no")] autoplay: bool, #[serde(skip_serializing_if = "no")] muted: bool, #[serde(skip_serializing_if = "no")] again: bool },
    Audio { src: String, #[serde(skip_serializing_if = "String::is_empty")] title: String, #[serde(skip_serializing_if = "String::is_empty")] by: String },
    /// What `Ui::canvas` draws in its box, transparent where nothing's painted: once, again when `seq`
    /// moves or its box changes, and when the last `Drawing` said to. It's sent `Pointer`.
    Canvas { seq: u32 },
    /// A fragment shader over its box, a frame at a time while it's in sight: a whole module in `wgsl`,
    /// and the same as `msl` for Metal, its entries `sh_vs` (three vertices, no buffers) and `sh_fs`,
    /// one uniform buffer at 0 holding what `Ui::shader` answers. It's sent `Pointer`.
    Shader { wgsl: String, #[serde(skip_serializing_if = "String::is_empty")] msl: String },
    /// HTML an agent wrote, sanitized, in a page of its own that's as tall as it says it is.
    Html { html: String },
    /// Another widget in its place: an app's (`app`, `name`, `input`) or one the agent made (`brain`).
    Widget { app: String, name: String, input: Value },

    // ---------------------------------------------------------------- the house's parts
    /// A label and its value, with a red triangle when it's worth a look.
    Pair { label: String, value: String, #[serde(skip_serializing_if = "no")] alert: bool },
    Row(Row),
    Pick(Pick),
    /// A line that ticks off: its ring is pressed, and only what comes back ticks it.
    Tick { label: String, #[serde(skip_serializing_if = "String::is_empty")] detail: String, done: bool, #[serde(skip_serializing_if = "no")] busy: bool, #[serde(skip_serializing_if = "String::is_empty")] error: String },
    /// A line to write in: `Commit` is its words on Enter. It holds them until `seq` moves (the call
    /// they were sent with was taken), then clears.
    Entry { placeholder: String, #[serde(skip_serializing_if = "no")] busy: bool, #[serde(skip_serializing_if = "String::is_empty")] error: String, seq: u32 },
    /// What changed between two versions: `rows` as `{k, t, p, s, a, b, m}`.
    Diff { title: String, #[serde(skip_serializing_if = "String::is_empty")] before: String, #[serde(skip_serializing_if = "String::is_empty")] after: String, #[serde(skip_serializing_if = "Option::is_none")] added: Option<f64>, #[serde(skip_serializing_if = "Option::is_none")] removed: Option<f64>, #[serde(skip_serializing_if = "no")] prose: bool, rows: Value },
    /// Pictures (or any views) edge to edge: a strip that scrolls sideways, or a `slider`, one at a
    /// time with a track to scrub (`index`, its `Change`). A picture pressed opens full screen.
    Gallery { #[serde(skip_serializing_if = "no")] slider: bool, index: usize },
    /// How full something is: its label, a track filled to `fill` (0 to 1), in `cells` when it has
    /// some, and its figure (`unit` smaller after it).
    Meter { #[serde(skip_serializing_if = "String::is_empty")] label: String, fill: f32, #[serde(skip_serializing_if = "String::is_empty")] figure: String, #[serde(skip_serializing_if = "String::is_empty")] unit: String, #[serde(skip_serializing_if = "plain")] cells: u32, #[serde(skip_serializing_if = "no")] alert: bool, #[serde(skip_serializing_if = "Option::is_none")] ink: Option<String>, #[serde(skip_serializing_if = "no")] waiting: bool },
    Chart(Chart),
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Dir {
    #[default]
    Down,
    Across,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Axis {
    Down,
    Across,
    Both,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Align {
    #[default]
    Stretch,
    Start,
    Center,
    End,
    Baseline,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Justify {
    #[default]
    Start,
    Center,
    End,
    Between,
    Around,
    Evenly,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Side {
    Top,
    Bottom,
    Left,
    Right,
}

/// The house's three lines (DESIGN.md 2): `Hair` between rows, `Section` between sections and
/// widgets, `Strong` between panes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Weight {
    #[default]
    Hair,
    Section,
    Strong,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Fit {
    Cover,
    Contain,
    Fill,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Mark {
    /// The orange runner, on the beat.
    Running,
    /// The yellow hand.
    Needs,
    /// The red octagon.
    Stop,
    /// The red triangle.
    Warn,
    /// A check.
    Done,
    /// The grey spinner: loading, or a call that's out.
    Spin,
    /// Paused.
    Paused,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum KeyLook {
    /// Raised on its ledge.
    Key,
    /// The green one that acts.
    Go,
    /// Bare words, lit under the pointer.
    Flat,
    /// Its words in the danger color.
    Danger,
    /// Nothing of its own: its kids, lit under the pointer.
    Bare,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum KeySize {
    Small,
    #[default]
    Regular,
    Large,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ModalKind {
    /// A dialog: centred near the top on a desktop, a sheet on a phone.
    Dialog,
    /// A question: it stays until one of its keys answers.
    Alert,
    /// From an edge.
    Bottom,
    Top,
    Left,
    Right,
}

/// Words. A run without its own `ink`, `size` or `weight` takes the text's, and a text without an
/// `ink` takes the nearest `style.fg` above it (the app's ink at the root).
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Text {
    pub runs: Vec<Run>,
    pub size: f32,
    /// The height of a line.
    pub line: f32,
    /// 400 regular, 500 medium, 600 semibold, 700 bold.
    pub weight: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ink: Option<String>,
    #[serde(skip_serializing_if = "plain")]
    pub face: Face,
    #[serde(skip_serializing_if = "plain")]
    pub align: TextAlign,
    /// At most this many lines, the last ending in … (0: as many as it takes).
    #[serde(skip_serializing_if = "plain")]
    pub lines: u16,
    /// Can be selected and copied.
    #[serde(skip_serializing_if = "no")]
    pub select: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Face {
    /// The system's, its figures all one width.
    #[default]
    Sans,
    /// For code only.
    Mono,
    /// Names on a plate: condensed capitals.
    Sign,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TextAlign {
    #[default]
    Start,
    Center,
    End,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub t: String,
    #[serde(skip_serializing_if = "no")]
    pub bold: bool,
    #[serde(skip_serializing_if = "no")]
    pub italic: bool,
    #[serde(skip_serializing_if = "no")]
    pub strike: bool,
    /// Highlighted.
    #[serde(skip_serializing_if = "no")]
    pub mark: bool,
    /// Code inside words.
    #[serde(skip_serializing_if = "no")]
    pub code: bool,
    /// An address it opens (the client opens it itself), underlined.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub href: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ink: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub weight: Option<u16>,
}

/// A choice: what choosing it says, its words, and its group's heading in a list.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opt {
    pub value: String,
    pub label: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub sub: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub group: String,
    /// A glyph before its words (`Icon`'s name and path).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<(String, String)>,
    /// Drawn as this color, its words for a screen reader.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub swatch: Option<String>,
    #[serde(skip_serializing_if = "no")]
    pub off: bool,
}

/// A field to type in: `Change` as its words change, `Commit` on its submit key, `Focus` in and out.
/// The client holds the words while the person types; it takes `value` when `seq` moves or while it
/// isn't focused.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Field {
    pub value: String,
    pub seq: u32,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub placeholder: String,
    #[serde(skip_serializing_if = "plain")]
    pub kind: FieldKind,
    /// Least and most lines: (1, 1) one line, (3, 8) a box that grows with its words; most 0, no end.
    pub lines: (u16, u16),
    /// ⌘Enter (Ctrl+Enter) commits it, Enter breaking the line.
    #[serde(skip_serializing_if = "no")]
    pub long: bool,
    #[serde(skip_serializing_if = "plain")]
    pub align: TextAlign,
    #[serde(skip_serializing_if = "no")]
    pub mono: bool,
    /// Bare in its cell: no box of its own.
    #[serde(skip_serializing_if = "no")]
    pub bare: bool,
    /// At most this many characters.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub most: Option<u32>,
    /// Takes the keys as it appears.
    #[serde(skip_serializing_if = "no")]
    pub first: bool,
    /// What the system may fill in: "email", "url", "tel", "username", "new-password", "one-time-code"…
    #[serde(skip_serializing_if = "String::is_empty")]
    pub fills: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FieldKind {
    #[default]
    Words,
    Email,
    Url,
    Tel,
    Search,
    Number,
    /// Drawn as dots.
    Secret,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuItem {
    /// What `Choose` says; empty for a line between items.
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<(String, String)>,
    /// Its keys in words ("⌘K").
    #[serde(skip_serializing_if = "String::is_empty")]
    pub keys: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub on: Option<bool>,
    #[serde(skip_serializing_if = "no")]
    pub danger: bool,
    #[serde(skip_serializing_if = "no")]
    pub off: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub items: Vec<MenuItem>,
}

/// The house's Row: a line with its mark, name and what's under it, figures at its end, a progress
/// rule along its foot (`progress`, 0 to 100) and a countdown to `ends` (ms); its kids under it, each
/// at least `least` wide, a line's worth side by side. With an `href`, the whole line opens it.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mark: Option<Mark>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub detail: String,
    /// The detail in full, shown over it.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub note: String,
    /// The detail is what's wrong.
    #[serde(skip_serializing_if = "no")]
    pub alert: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub values: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ends: Option<f64>,
    #[serde(skip_serializing_if = "zero")]
    pub least: f32,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub href: String,
}

/// The house's Pick: a key with its swatch and label; it opens its groups of choices, and Set is
/// `Commit` with an object of what's chosen in each. It closes once `busy` ends with no `error`.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pick {
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub swatch: Option<String>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub title: String,
    /// In use now.
    #[serde(skip_serializing_if = "no")]
    pub strong: bool,
    /// An action, not a reading: drawn as a key. With no groups, a press is the `Commit`.
    #[serde(skip_serializing_if = "no")]
    pub press: bool,
    pub groups: Vec<PickGroup>,
    #[serde(skip_serializing_if = "no")]
    pub busy: bool,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub error: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickGroup {
    pub key: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub label: String,
    pub choices: Vec<Opt>,
    /// Drawn as colors.
    #[serde(skip_serializing_if = "no")]
    pub swatches: bool,
    /// A hex of the person's own too.
    #[serde(skip_serializing_if = "no")]
    pub custom: bool,
    /// What it holds now.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub now: String,
}

/// A live picture, edge to edge at `ratio`: a frame of the extension's `tool` with `args` every
/// `every` ms (the core's picture route), or a stream at `src`. Its first kid is the plate near its
/// top, the rest the band along its foot. `inputs` sends the person's presses, wheel and keys on it
/// as `Input`.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Feed {
    #[serde(skip_serializing_if = "String::is_empty")]
    pub tool: String,
    #[serde(skip_serializing_if = "Value::is_null")]
    pub args: Value,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub src: String,
    /// `mjpeg`, `still`, `hls`, `whep`; empty: by its address.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub kind: String,
    pub every: u32,
    pub ratio: f32,
    #[serde(skip_serializing_if = "no")]
    pub inputs: bool,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub label: String,
}

/// A 3D model turned with a drag, edge to edge at the shape it takes (or the style's). While `busy`
/// a build of it is out.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub src: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub name: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub material: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub layer: Option<f32>,
    /// `y` or `z`; empty: by its format.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub up: String,
    #[serde(skip_serializing_if = "no")]
    pub spin: bool,
    #[serde(skip_serializing_if = "no")]
    pub busy: bool,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub error: String,
}

/// A chart, its data ready to draw in the house's palette, in order, never cycled. Its figures are in
/// words already where they're shown (`ticks`, `Mark.said`), so both apps read the same.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "chart", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Chart {
    /// Bars for each label: a series each, side by side or stacked; columns, or rows when horizontal.
    Bars { labels: Vec<String>, series: Vec<Series>, #[serde(skip_serializing_if = "no")] stacked: bool, #[serde(skip_serializing_if = "no")] horizontal: bool, #[serde(flatten)] shown: Shown },
    /// A line per series over labels evenly spaced, or over `at` (a number for each label) to scale.
    /// `filled` washes under each line, `stacked` sets them on one another.
    Lines { labels: Vec<String>, #[serde(skip_serializing_if = "Vec::is_empty")] at: Vec<f64>, #[serde(skip_serializing_if = "Option::is_none")] ticks: Option<Vec<String>>, series: Vec<Series>, #[serde(skip_serializing_if = "no")] filled: bool, #[serde(skip_serializing_if = "no")] stacked: bool, #[serde(flatten)] shown: Shown },
    /// One small line, its latest point marked.
    Spark { values: Vec<Option<f64>>, #[serde(skip_serializing_if = "Option::is_none")] ink: Option<String>, #[serde(skip_serializing_if = "no")] filled: bool },
    /// Parts of a whole round a ring, the total in it.
    Donut { slices: Vec<Slice>, #[serde(flatten)] shown: Shown },
    /// Points by two measures.
    Points { series: Vec<Points>, #[serde(skip_serializing_if = "String::is_empty")] x_label: String, #[serde(skip_serializing_if = "String::is_empty")] y_label: String, #[serde(flatten)] shown: Shown },
    /// How raw values spread, counted into bars.
    Histogram { values: Vec<f64>, #[serde(skip_serializing_if = "Option::is_none")] bins: Option<u32>, #[serde(flatten)] shown: Shown },
    /// A value per day, as weeks of squares, darker for more.
    Days { days: Vec<Day>, #[serde(flatten)] shown: Shown },
    /// What the chart parts can't draw, drawn already: an SVG at its own size.
    Svg { svg: String, w: f32, h: f32 },
}

/// What every chart may take: how its figures read, how high its scale goes, a red line across, the
/// label its highlighted mark is at, and whether each mark says its value.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Shown {
    #[serde(skip_serializing_if = "String::is_empty")]
    pub prefix: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub suffix: String,
    /// Jot's `fmt:` for its figures ("usd", "pct", "mmss", "2"…).
    #[serde(skip_serializing_if = "String::is_empty")]
    pub fmt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<f64>,
    /// The index of the label (or the point of the first series) that's lit.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lit: Option<usize>,
    #[serde(skip_serializing_if = "no")]
    pub said: bool,
    /// Its height, axes in it; none, its own.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<f32>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Series {
    pub name: String,
    /// A value for each label, or none.
    pub values: Vec<Option<f64>>,
    /// Its own color, when it's given one; none, by its place.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ink: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Slice {
    pub label: String,
    pub value: f64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Points {
    pub name: String,
    /// `x`, `y` and a size (1: the standard dot).
    pub points: Vec<(f64, f64, f32)>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Day {
    /// `YYYY-MM-DD`.
    pub date: String,
    pub value: f64,
}

/// How a view is sized, placed and painted.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Style {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub w: Option<Len>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub h: Option<Len>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_w: Option<Len>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_w: Option<Len>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_h: Option<Len>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_h: Option<Len>,
    /// Its share of the room left along its parent's line, from nothing (`flex: grow 1 0`).
    #[serde(skip_serializing_if = "zero")]
    pub grow: f32,
    /// It never gives way.
    #[serde(skip_serializing_if = "no")]
    pub keep: bool,
    /// How it sits across its parent's line, when not as the parent says.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub align: Option<Align>,
    /// Width over height.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aspect: Option<f32>,
    /// Inside its edges: top, right, bottom, left.
    #[serde(skip_serializing_if = "plain")]
    pub pad: [f32; 4],
    /// Outside them; a negative one pulls what's beside it over.
    #[serde(skip_serializing_if = "plain")]
    pub margin: [f32; 4],
    /// Where it sits over its parent's box, out of its line: from the top, right, bottom and left, in
    /// points or shares of the parent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub place: Option<Place>,
    #[serde(flatten)]
    pub paint: Paint,
    /// Corners' radius.
    #[serde(skip_serializing_if = "zero")]
    pub radius: f32,
    /// What it holds is cut at its edges.
    #[serde(skip_serializing_if = "no")]
    pub clip: bool,
    /// Painted over the rest while the pointer is on it (a client lights what takes a press by itself:
    /// this is what Jot's `:hover` adds), held down, and focused by the keyboard.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hover: Option<Paint>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pressed: Option<Paint>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focused: Option<Paint>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Paint {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bg: Option<String>,
    /// The ink of the words in it that have none of their own.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fg: Option<String>,
    /// Lines just inside its edges: top, right, bottom, left.
    #[serde(skip_serializing_if = "plain")]
    pub lines: [Option<Edge>; 4],
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opacity: Option<f32>,
}

/// A line along an edge: one of the house's by weight, or a color of its own.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Edge {
    pub weight: Weight,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ink: Option<String>,
}

/// A length: points, or a share of the parent's (`Of(0.5)` is half). In JSON a number, or `{of: 0.5}`.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Len {
    Pt(f32),
    Of { of: f32 },
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top: Option<Len>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub right: Option<Len>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bottom: Option<Len>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub left: Option<Len>,
}

/// What a view answers to. A control (`Key`, `Field`, `Slider`…) answers to its own use without it.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct On {
    /// `Press`: a click, a tap, Enter or Space on it. It lights under the pointer, unless `quiet`.
    #[serde(skip_serializing_if = "no")]
    pub press: bool,
    #[serde(skip_serializing_if = "no")]
    pub quiet: bool,
    /// `Double`.
    #[serde(skip_serializing_if = "no")]
    pub double: bool,
    /// `Hover` in and out.
    #[serde(skip_serializing_if = "no")]
    pub hover: bool,
    /// `Hold` once it's been held this long, in ms (its fill shows how far).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hold: Option<u32>,
    /// `Press` again and again while it's held.
    #[serde(skip_serializing_if = "no")]
    pub again: bool,
    /// `Drag` along an axis, from 3 points on; its keys send `Key`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub drag: Option<Axis>,
    /// `Zoom`: a pinch, or ⌘ (Ctrl) and the wheel.
    #[serde(skip_serializing_if = "no")]
    pub zoom: bool,
    /// Keys it hears while it, or something in it, is focused, as the web names them, with any
    /// modifiers before ("ArrowDown", "mod+a", "shift+Tab"); a key named here goes no further.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub keys: Vec<String>,
    /// Every key that types a letter too (a list's typeahead).
    #[serde(skip_serializing_if = "no")]
    pub letters: bool,
    /// Keys that press it from anywhere in the window ("mod+k").
    #[serde(skip_serializing_if = "String::is_empty")]
    pub shortcut: String,
    /// It takes the keyboard: `Tab` is a stop, `Quiet` only when it's told to (`Effect::Focus`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focus: Option<Focus>,
    /// `Scroll` as it (a `Scroll`) moves, and once as it's laid out.
    #[serde(skip_serializing_if = "no")]
    pub scroll: bool,
    /// `Size` as it's laid out, and when its box moves or changes.
    #[serde(skip_serializing_if = "no")]
    pub size: bool,
    /// `Dismiss` on Escape while the keyboard is in the widget, or a press outside this view (the last
    /// one drawn first). A Popup, a Modal and a Toast need no asking.
    #[serde(skip_serializing_if = "no")]
    pub dismiss: bool,
    /// Tab goes round inside it, never out.
    #[serde(skip_serializing_if = "no")]
    pub trap: bool,
    /// Files dropped on it, pasted into it or picked for it: `Files`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Files>,
    /// Its kids with an `item` can be moved by hand among themselves, and to any list of the same
    /// `group`: `Moved`, once dropped.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sort: Option<Sort>,
    /// This kid's name in its parent's `sort`, `Lasso` and `Moved`.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub item: String,
    /// A rectangle dragged from empty room picks the items it touches: `Lasso`.
    #[serde(skip_serializing_if = "no")]
    pub lasso: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Focus {
    Tab,
    Quiet,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Files {
    /// As HTML's `accept`: ".pdf,image/*".
    #[serde(skip_serializing_if = "String::is_empty")]
    pub accept: String,
    #[serde(skip_serializing_if = "no")]
    pub many: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sort {
    pub axis: Axis,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub group: String,
}

/// What a screen reader says of it. A part that says itself (a Key with words, a Slider) needs none.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Said {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<Role>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub label: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub value: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub hint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub open: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub picked: Option<bool>,
    /// Off: dimmed (for a control), and it answers to nothing.
    #[serde(skip_serializing_if = "no")]
    pub off: bool,
    #[serde(skip_serializing_if = "no")]
    pub busy: bool,
    /// Said as it changes: `Some(true)` at once.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub live: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level: Option<u8>,
    /// Not said at all.
    #[serde(skip_serializing_if = "no")]
    pub hidden: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Role {
    Button,
    Link,
    Heading,
    List,
    ListItem,
    ListBox,
    Option,
    Tree,
    TreeItem,
    Table,
    Row,
    Cell,
    ColumnHeader,
    Tab,
    TabList,
    TabPanel,
    Toolbar,
    Menu,
    MenuItem,
    CheckBox,
    Radio,
    RadioGroup,
    Slider,
    Progress,
    Image,
    Group,
    Status,
    Alert,
    Dialog,
}
