//! What a Mac or a PC does here that a browser can't, as the same calls doing nothing: the desktop
//! extension (an MCP server on a socket), a provider's sign-in (a local server for its redirect),
//! the composer's key from any app, the pasteboard's files, and updates (the page is the newest
//! there is each time it loads).

pub mod extension {
    use gpui::App;
    use serde_json::Value;

    pub fn emit(_name: &str, _data: Value) {}

    pub fn start(_cx: &mut App) {}
}

pub mod oauth {
    use gpui::{App, Task};
    use serde_json::Value;

    /// A connection's start: `tool` is `connect` or `oauth`.
    #[derive(Clone, Debug)]
    pub struct ConnectionStart {
        pub tool: String,
        pub provider: String,
        pub account: Option<String>,
        pub scopes: Option<Vec<String>>,
    }

    pub type ConnectionResult = Result<Value, String>;

    pub fn connect(_input: ConnectionStart, _cx: &mut App) -> Task<ConnectionResult> {
        Task::ready(Err("Connect it from the app on a Mac or a PC.".into()))
    }

    pub fn cancel(_provider: &str, _cx: &App) {}

    pub fn close_window(_id: gpui::WindowId) {}

    pub fn close() {}
}

pub mod hotkey {
    use gpui::App;

    /// The composer's key, as the app's key bindings write it: in the page only.
    pub const KEY: &str = "cmd-/";

    pub fn start(_cx: &mut App) {}
}

pub mod pasteboard {
    use std::path::{Path, PathBuf};

    pub fn copy(_at: &Path) -> bool {
        false
    }

    pub fn pointer() -> Option<(f64, f64)> {
        None
    }

    pub fn share(_at: &Path, _at_point: Option<(f64, f64)>) -> bool {
        false
    }

    pub fn pasted_paths() -> Vec<PathBuf> {
        vec![]
    }

    pub fn pasted_picture() -> Option<Vec<u8>> {
        None
    }

    /// Words pasted come through gpui's own reading of the clipboard.
    pub fn has_words() -> bool {
        true
    }
}

pub mod update {
    use gpui::App;

    pub const FEED: Option<&str> = None;
    pub const VERSION: &str = match option_env!("SWITCH_APP_VERSION") {
        Some(v) if !v.is_empty() => v,
        _ => "0.0.1",
    };
    pub const HASH: &str = match option_env!("SWITCH_BUILD_HASH") {
        Some(h) => h,
        None => "",
    };

    pub fn start(_cx: &mut App) {}

    pub fn focus(_on: bool, _cx: &mut App) {}
}
