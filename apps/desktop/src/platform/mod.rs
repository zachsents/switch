//! What the old app's bun process and native helpers did (its src/bun and src/native), in the
//! app: its life and windows, the menu bar, pairing (auth.rs), updates, files and Quick Look,
//! dictation, notifications, the desktop extension, reports, and what's this Mac's own. PORTING.md's
//! parity table says which file each came from.

// Much here is what the views call (files, dictation, windows of one thing, Connections' sign-in),
// some not yet ported.
#![allow(dead_code)]

#[cfg(target_os = "macos")]
pub mod appkit;
// Windows' counterpart of the same calls.
#[cfg(windows)]
#[path = "win32.rs"]
pub mod appkit;
// A browser's: the page is the one window.
#[cfg(target_family = "wasm")]
#[path = "appkit_web.rs"]
pub mod appkit;
pub mod dictation;
#[cfg(windows)]
pub mod dictation_windows;
#[cfg(not(target_family = "wasm"))]
pub mod extension;
pub mod files;
pub mod helpers;
#[cfg(not(target_family = "wasm"))]
pub mod hotkey;
#[cfg(windows)]
pub mod instance;
pub mod lifecycle;
#[cfg(windows)]
pub mod media_engine;
pub mod mesh;
pub mod notify;
#[cfg(not(target_family = "wasm"))]
pub mod oauth;
#[cfg(target_os = "macos")]
pub mod pasteboard;
// The clipboard and Windows' share window.
#[cfg(windows)]
#[path = "clipboard_win.rs"]
pub mod pasteboard;
#[cfg(windows)]
#[path = "icu_win.rs"]
pub mod icu;
#[cfg(windows)]
#[path = "menus_win.rs"]
pub mod menus;
#[cfg(windows)]
pub mod preview_win;
#[cfg(not(windows))]
pub mod quicklook;
/// Windows' Quick Look is the app's own preview window (`preview.rs`).
#[cfg(windows)]
pub mod quicklook {
    pub fn show(files: &[std::path::PathBuf], at: usize) -> Result<(), String> {
        crate::preview::send(files.to_vec(), at)
    }
}
pub mod snapshot;
#[cfg(windows)]
pub mod keeper;
#[cfg(not(windows))]
pub mod standalone;
/// A PC of its own: its core kept by `switch-keeper.exe`, as launchd keeps a Mac's.
#[cfg(windows)]
#[path = "standalone_windows.rs"]
pub mod standalone;
#[cfg(target_os = "macos")]
pub mod tapbacks;
/// Messages' tapbacks are the Mac's: elsewhere `tapback.rs` draws its own.
#[cfg(not(target_os = "macos"))]
pub mod tapbacks {
    pub const GLYPH: f32 = 0.55;
    pub fn glyph(_t: &str) -> Option<std::sync::Arc<gpui::Image>> {
        None
    }
}
pub mod timing;
#[cfg(not(target_family = "wasm"))]
pub mod update;
// What a browser can't do, as the same calls doing nothing (web.rs).
#[cfg(target_family = "wasm")]
mod web;
#[cfg(target_family = "wasm")]
pub use web::{extension, hotkey, oauth, pasteboard, update};
pub mod watch;
pub mod windows;
pub mod words;

use gpui::{App, Application, Window};

/// Before the app runs: what macOS hands it as it launches (links, the Dock's reopen).
pub fn before_run(app: &Application) {
    // TLS (an https or wss core) through rustls with ring, the one provider in the app; a browser
    // has its own.
    #[cfg(not(target_family = "wasm"))]
    let _ = rustls::crypto::ring::default_provider().install_default();
    // A panic from here on is a report, the main window or not.
    watch::hook();
    lifecycle::before_run(app);
}

/// As the app starts, before its window: the services every window shares.
pub fn start(cx: &mut App) {
    #[cfg(not(target_os = "macos"))]
    {
        let fonts: Vec<std::borrow::Cow<'static, [u8]>> = vec![include_bytes!("../../fonts/SwitchSign-Regular.otf").as_slice().into(), include_bytes!("../../fonts/SwitchSign-Bold.otf").as_slice().into()];
        // A page's canvas has no system fonts: the sans and mono the web build carries.
        #[cfg(target_family = "wasm")]
        let fonts: Vec<std::borrow::Cow<'static, [u8]>> = fonts
            .into_iter()
            .chain(
                [
                    include_bytes!("../../fonts/web/IBMPlexSans-Regular.ttf").as_slice(),
                    include_bytes!("../../fonts/web/IBMPlexSans-SemiBold.ttf").as_slice(),
                    include_bytes!("../../fonts/web/Lilex-Regular.ttf").as_slice(),
                    include_bytes!("../../fonts/web/Lilex-Bold.ttf").as_slice(),
                ]
                .map(Into::into),
            )
            .collect();
        if let Err(e) = cx.text_system().add_fonts(fonts) {
            log::warn!("fonts: {e}");
        }
    }
    sweep_quiet_folders();
    crate::auth::keep_paired(cx.global::<crate::net::Net>().clone());
    dictation::init(cx);
    files::init(cx);
    #[cfg(windows)]
    crate::preview::init(cx);
    windows::init(cx);
    notify::start(cx);
    lifecycle::start(cx);
    hotkey::start(cx);
    #[cfg(windows)]
    instance::register(cx);
}

/// The main window is open: the watch, updates and the desktop extension, which need it and the
/// brain.
pub fn opened(window: &mut Window, cx: &mut App) {
    lifecycle::opened(window, cx);
    watch::start(cx);
    update::start(cx);
    extension::start(cx);
    // A first run of a Mac of its own: Setup comes up beside the window.
    crate::settings::setup::open_if_new(cx);
}

/// A quiet copy's data folder lasts its run: those of copies no longer running are removed.
fn sweep_quiet_folders() {
    if !crate::outbox::quiet() {
        return;
    }
    let Some(base) = dirs::data_dir() else { return };
    let Ok(all) = std::fs::read_dir(&base) else { return };
    for d in all.flatten() {
        let name = d.file_name().to_string_lossy().to_string();
        let Some(pid) = name.strip_prefix("switch-gpui-quiet-").and_then(|p| p.parse::<i32>().ok()) else { continue };
        let alive = running(pid);
        if !alive {
            let _ = std::fs::remove_dir_all(d.path());
        }
    }
}

/// Whether process `pid` runs.
#[cfg(unix)]
fn running(pid: i32) -> bool {
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    // SAFETY: kill with signal 0 only asks whether the process is there.
    unsafe { kill(pid, 0) == 0 }
}

/// No other copies run in a browser.
#[cfg(target_family = "wasm")]
fn running(_pid: i32) -> bool {
    false
}

#[cfg(windows)]
fn running(pid: i32) -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    // SAFETY: opens the process only to see that it's there, and closes it.
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid as u32);
        if h.is_null() {
            return false;
        }
        CloseHandle(h);
        true
    }
}
