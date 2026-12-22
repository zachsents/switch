//! What a hot patch never replaces. `sh scripts/dev.sh` runs the app hot-reloading (UI SDK for
//! gpui's, on Subsecond): a saved change rebuilds the app crate and patches it into the running
//! app, and each patch brings its own copy of every `static` and thread-local the app crate
//! defines, starting from its initial value. So what has to last lives here, in a crate a patch
//! only calls into: the app's Objective-C classes (a class is registered once, and its ivars are
//! found through statics), and the app's state (`kept!`, `kept_local!`). A change to this crate
//! is a rebuild, not a patch.

#[cfg(target_os = "macos")]
pub mod color_panel;
mod kept;
#[cfg(target_os = "macos")]
pub mod native_menu;
#[cfg(target_os = "macos")]
pub mod notify;
#[cfg(target_os = "macos")]
pub mod webview;
#[cfg(any(target_os = "macos", windows))]
mod webview_health;

// Elsewhere (Windows): the same calls, without AppKit's panels; pages in WebView2 on Windows.
#[cfg(not(target_os = "macos"))]
mod elsewhere;
#[cfg(not(target_os = "macos"))]
pub use elsewhere::{color_panel, native_menu};
#[cfg(not(any(target_os = "macos", windows)))]
pub use elsewhere::webview;
#[cfg(windows)]
#[path = "webview_windows.rs"]
pub mod webview;
#[cfg(windows)]
mod webview_prompt;

pub use kept::{Kept, KeptLocal};
