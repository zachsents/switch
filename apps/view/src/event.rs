//! What a client tells a widget happened (`Event`, by a view's id), and what the widget asks of its
//! client in return (`Effect`).

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "event", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Event {
    /// A click, a tap, Enter or Space. `mods` when a pointer's click had them ("shift", "mod", "alt").
    Press {
        #[serde(default)]
        mods: Vec<String>,
    },
    Double,
    Hold,
    /// A control's new value, as it changes: a switch's bool, a slider's number, a field's words, a
    /// choice's value.
    Change { value: Value },
    /// Where the caret is in a field that `tells`, in characters from its start: before its Change, and
    /// when it moves.
    Caret { at: u32 },
    /// It's settled: a slider let go, a field's submit key, a Pick's Set, an Entry's Enter.
    Commit { value: Value },
    /// A menu's or a swipe's item.
    Choose { id: String },
    /// A popup's `hover`: a pointer came to rest on its first kid.
    Open,
    /// Escape, a press outside, a toast's time up, a sheet pulled down.
    Dismiss,
    Hover { on: bool },
    /// The keyboard came to it, or left it.
    Focus { on: bool },
    /// A key named in `on.keys`, or a letter when it takes `letters`.
    Key { key: String },
    /// A drag: where it is in the view's own box, how far it's come, how fast it goes (points a
    /// second), and the box's size.
    Drag { phase: Phase, x: f32, y: f32, dx: f32, dy: f32, #[serde(default)] vx: f32, #[serde(default)] vy: f32, w: f32, h: f32, #[serde(default)] mods: Vec<String> },
    /// The pointer on a Canvas or a Shader, in its box: `down`, `move` (pressed or not), `up`, `leave`.
    Pointer { kind: String, x: f32, y: f32 },
    /// A pinch: `by` times larger since the last, about a point in the view's box.
    Zoom { by: f32, x: f32, y: f32 },
    /// The wheel, or two fingers on a trackpad: how far what's in it goes, in points.
    Wheel { dx: f32, dy: f32 },
    /// How far a Scroll is scrolled, the size of what it shows, and of what it holds.
    Scroll { x: f32, y: f32, w: f32, h: f32, inner_w: f32, inner_h: f32 },
    /// Its box, from the widget's own top left.
    Size { x: f32, y: f32, w: f32, h: f32 },
    /// A picture that's told its `size` has loaded: its own size, in pixels, before it's turned.
    Loaded { w: f32, h: f32 },
    /// `item` dropped in the list this is sent to, before the one now at `index` (as the list is
    /// without it); `from` the view id of the list it came from.
    Moved { item: String, from: String, index: usize },
    /// `item` dropped on `into`, another of the list this is sent to, which `nest`s.
    Into { item: String, from: String, into: String },
    /// The items a rectangle touches; `add` keeps those picked already.
    Lasso { items: Vec<String>, #[serde(default)] add: bool },
    Files { files: Vec<Dropped> },
    /// A press, the wheel or a key on a feed with `inputs`: `{kind, x, y, dx, dy, text, key, …}` in the
    /// picture's pixels, with what the last frame said of itself (a session).
    Input { value: Value },
    /// A video or sound started, or ended.
    Played { on: bool },
    /// What a client couldn't draw, in words for whoever wrote it: a shader that doesn't compile, a
    /// video that doesn't load. `line` is in the block.
    Fault { message: String, #[serde(default)] line: Option<u32> },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    Start,
    Move,
    End,
    /// Escape, or the system took it.
    Cancel,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Dropped {
    pub name: String,
    pub size: f64,
    #[serde(rename = "type")]
    pub kind: String,
}

/// What the widget asks of its client.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "effect", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Effect {
    /// An `!action` of `view`. In an extension's widget, call its tool `action` with `args`, then say
    /// how it went (`Ui::settled` with `call`); in a view an agent made, post it to the core, which
    /// wakes the agent, and settle it as the core answers. `call` names it anywhere (`Env::me`), so a
    /// request sent twice is taken once. A `private` one has what a person typed where it's seen by nobody
    /// else (a password in a live tab, a widget's `meta private`): never write it down, to send later or at all.
    Act { call: String, view: String, action: String, args: Value, #[serde(skip_serializing_if = "Value::is_null")] value: Value, #[serde(skip_serializing_if = "Value::is_null")] item: Value, state: Value, #[serde(skip_serializing_if = "std::ops::Not::not")] private: bool },
    /// A `?action`: post it to the core and wait for the agent's yes or no (`Ui::answered`).
    Ask { call: String, view: String, action: String, args: Value, #[serde(skip_serializing_if = "Value::is_null")] value: Value, #[serde(skip_serializing_if = "Value::is_null")] item: Value, state: Value, #[serde(skip_serializing_if = "std::ops::Not::not")] private: bool },
    /// `#id`s a person or a script changed: post them to the core (the last of them, once they rest),
    /// so the widget reads the same everywhere it's shown.
    State { values: Value },
    /// A Vega-Lite chart the chart parts can't draw: ask the core for its picture (`{svg, w, h}`), and
    /// settle it with that. `spec` holds its data; `w` and `h` are the room it has.
    Plot { call: String, spec: Value, dark: bool, w: f32, h: f32 },
    /// Open another widget in a window of its own.
    Widget { widget: String, input: Value },
    /// Open an address.
    Open { href: String },
    Copy { text: String },
    /// The keyboard goes to a view (once it's drawn).
    Focus { view: String },
    /// A view comes into sight in whatever scrolls it.
    Reveal { view: String },
    /// Say it to a screen reader.
    Say { text: String, now: bool },
    /// Scroll a Scroll to its end (`stick`'s Latest).
    End { view: String },
    /// A block of the widget failed: post it to the core, which tells the agent that wrote it and
    /// answers whether it's being fixed (`Ui::fixing`).
    Fault { block: String, node: String, #[serde(skip_serializing_if = "Option::is_none")] line: Option<u32>, node_line: u32, message: String },
}
