//! One widget as a client holds it: its compiled Jot, its data and what's been done in it. The client
//! draws `view`, tells it what happened (`event`, `settled`, `answered`, `tick`), does what it asks
//! (`Effect`), and draws again when `rev` has moved.

use std::rc::Rc;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::env::Env;
use crate::event::{Effect, Event};
use crate::view::{TextAlign, View};

/// What the widget says of itself to what holds it (Jot's `meta`): drawn nowhere.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Meta {
    pub title: String,
    /// Width over height it asks for in a window of its own.
    pub ratio: Option<f32>,
    /// Its root fills its window (a document, a diff), rather than being as tall as it is.
    pub fills: bool,
}

/// What a Canvas or a Shader is drawn for: how long it's run (seconds), its box in points, and the
/// pixels in one.
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Frame {
    pub t: f64,
    pub w: f32,
    pub h: f32,
    pub scale: f32,
}

/// A canvas's drawing: its ops, back to front, in points from its box's top left, every shape and
/// stroke an outline to fill. `again`: ms until its next frame (0: the next one the screen has); none,
/// it's still.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Drawing {
    pub ops: Vec<Op>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub again: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Op {
    /// An outline, filled where it winds (non-zero). `d` is its steps in a row: 0 x y moves, 1 x y a
    /// line, 2 x1 y1 x2 y2 x y a curve, 3 closes.
    Fill { d: Vec<f32>, ink: Ink, #[serde(skip_serializing_if = "Option::is_none")] alpha: Option<f32> },
    /// A line of words at (0, 0) of `m`, as `[a, b, c, d, e, f]` (x' = a x + c y + e): `align` says
    /// which part of it is at x 0, `base` at y 0. `width` stretches it to be just that wide.
    Text {
        t: String,
        size: f32,
        weight: u16,
        family: Family,
        align: TextAlign,
        base: Base,
        #[serde(skip_serializing_if = "Option::is_none")]
        width: Option<f32>,
        m: [f32; 6],
        ink: Ink,
        #[serde(skip_serializing_if = "Option::is_none")]
        alpha: Option<f32>,
    },
}

/// A color, or colors over a distance: stops are 0 to 1, and `m` takes the gradient's own points to
/// the canvas's.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Ink {
    Flat(String),
    Linear { linear: [f32; 4], stops: Vec<(f32, String)>, m: [f32; 6] },
    /// From a circle (`fx`, `fy`, `fr`) out to another: `[cx, cy, r, fx, fy, fr]`.
    Radial { radial: [f32; 6], stops: Vec<(f32, String)>, m: [f32; 6] },
    /// Round a point, clockwise from an angle in radians: `[cx, cy, angle]`.
    Conic { conic: [f32; 3], stops: Vec<(f32, String)>, m: [f32; 6] },
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Family {
    #[default]
    Sans,
    Serif,
    Mono,
    Rounded,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Base {
    #[default]
    Middle,
    Alphabetic,
    Top,
    Bottom,
}

pub struct Ui {
    env: Env,
    view: Rc<View>,
    rev: u64,
}

impl Ui {
    pub fn new(env: Env) -> Ui {
        Ui { env, view: Rc::new(crate::sample::all()), rev: 0 }
    }

    /// The widget as the core sends it: its messages, in order (`createSurface` with its components and
    /// data, `updateDataModel`). Loaded again as it's refreshed, it keeps what was done in it, and
    /// `rev` moves only if something in it changed.
    pub fn load(&mut self, _messages: &Value) -> Vec<Effect> {
        vec![]
    }

    /// Its data changed at the source: the value at a path (`/rows`), or all of it at `/`.
    pub fn data(&mut self, _path: &str, _value: Value) -> Vec<Effect> {
        vec![]
    }

    /// `#id`s changed in another place it's shown.
    pub fn state(&mut self, _values: Value) -> Vec<Effect> {
        vec![]
    }

    /// The window, the theme, the room it has: what it's drawn with now.
    pub fn env(&mut self, env: Env) {
        if env != self.env {
            self.env = env;
            self.rev += 1;
        }
    }

    /// What to draw now. The same tree (the same `Rc`) until something changes it.
    pub fn view(&mut self) -> Rc<View> {
        self.view.clone()
    }

    /// Moves when `view` would be another tree.
    pub fn rev(&self) -> u64 {
        self.rev
    }

    /// Whether there's nothing in it to show (an empty state in a column): what holds it hides it.
    pub fn empty(&mut self) -> bool {
        false
    }

    pub fn meta(&self) -> Meta {
        Meta::default()
    }

    pub fn event(&mut self, _view: &str, _event: Event) -> Vec<Effect> {
        vec![]
    }

    /// How an `Effect::Act` went: what the tool answered, or what it said went wrong.
    pub fn settled(&mut self, _call: &str, _got: Result<Value, String>) -> Vec<Effect> {
        vec![]
    }

    /// What the agent said to an `Effect::Ask`, this copy's or another's (nothing, when it isn't this
    /// widget's).
    pub fn answered(&mut self, _call: &str, _yes: bool) -> Vec<Effect> {
        vec![]
    }

    /// Whether the agent is fixing the block an `Effect::Fault` named: it's drawn quietly meanwhile,
    /// not with what went wrong.
    pub fn fixing(&mut self, _node: &str, _on: bool) {}

    /// When it next wants a `tick` (ms since 1970): a countdown's next second, a script's timer.
    pub fn wake(&self) -> Option<f64> {
        None
    }

    pub fn tick(&mut self, _now: f64) -> Vec<Effect> {
        vec![]
    }

    pub fn canvas(&mut self, _view: &str, frame: Frame) -> Drawing {
        crate::sample::drawing(&frame)
    }

    /// The shader's uniform buffer, whole, as its struct lays it out.
    pub fn shader(&mut self, _view: &str, frame: Frame) -> Vec<f32> {
        vec![frame.w * frame.scale, frame.h * frame.scale, 0.5, 0.5, frame.t as f32, 0., 0., 0.]
    }
}
