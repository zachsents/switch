//! Terminals in a browser: there's no shell here to run one in, so no terminal is ever this
//! machine's. A pinned one is another machine's, which a space's column leaves out as it leaves
//! out any other Mac's; opening one does nothing. The calls are terminal/mod.rs's.

use std::collections::HashSet;

use gpui::{App, AppContext, Entity, Global};
use serde_json::Value;

use crate::items::Placed;
use session::Start;
use view::TerminalView;

/// The widget a pinned terminal is a placement of.
pub const NAME: &str = "terminal";

pub mod session {
    use std::path::PathBuf;

    /// What starts a terminal: where, what it runs, and where it's shown.
    #[derive(Clone, Debug, Default)]
    pub struct Start {
        pub cwd: Option<PathBuf>,
        pub command: Option<String>,
        pub space: Option<String>,
    }

    pub fn folder(p: &str) -> PathBuf {
        PathBuf::from(p.trim())
    }

    /// A shell, which a browser never has.
    pub struct Session;
}

pub mod view {
    use gpui::{Context, IntoElement, Pixels, Render, Window, div, px};
    use switch_ui::look::{Look, u};

    pub struct TerminalView;

    impl Render for TerminalView {
        fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
            div()
        }
    }

    /// How tall a pinned terminal of `rows` rows would be: its lines at the mono size.
    pub fn height(rows: usize, _l: &Look, _window: &Window) -> Pixels {
        (u(13.) * 1.35).round() * rows as f32 + px(16.)
    }
}

/// No machine of its own: none of the user's terminals runs here.
pub fn mac() -> &'static str {
    ""
}

pub fn is_terminal(p: &Placed) -> bool {
    p.name == NAME && p.app.starts_with("desktop-")
}

pub fn is_here(_p: &Placed) -> bool {
    false
}

#[derive(Default)]
pub struct Terminals {
    pub windowed: HashSet<String>,
}
impl Global for Terminals {}

pub fn init(cx: &mut App) {
    cx.set_global(Terminals::default());
}

pub fn session(_id: &str, _cx: &App) -> Option<Entity<session::Session>> {
    None
}

pub fn view_of(_id: &str, _start: impl FnOnce() -> Start, cx: &mut App) -> Entity<TerminalView> {
    cx.new(|_| TerminalView)
}

pub fn start_of(p: &Placed) -> Start {
    let s = |k: &str| p.input.as_ref().and_then(|i| i.get(k)).and_then(Value::as_str).map(str::to_string);
    Start { cwd: s("cwd").map(|c| session::folder(&c)), command: s("command"), space: Some(p.space.clone()) }
}

pub fn rows_of(p: &Placed) -> usize {
    p.input.as_ref().and_then(|i| i.get("rows")).and_then(Value::as_u64).map_or(18, |r| r.clamp(4, 80) as usize)
}

pub fn open(_start: Start, _cx: &mut App) -> String {
    String::new()
}

pub fn pin(_space: &str, _start: Start, _rows: Option<usize>, _cx: &mut App) -> String {
    String::new()
}

pub fn close(_id: &str, _cx: &mut App) {}

pub fn list(_cx: &App) -> Vec<Value> {
    vec![]
}
