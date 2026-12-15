//! An app outside the desktop in the user's Switch theme: the one the desktop keeps on this Mac
//! (`theme::kept_path`), Default's while there's none, read again whenever the desktop changes it,
//! in each window's appearance when it follows the system. Read only: the desktop alone writes it.
//!
//! At startup `follow::init(cx)`, then `follow::window(window, cx)` as each window opens.

use std::path::{Path, PathBuf};

use futures::StreamExt;
use futures::channel::mpsc::{UnboundedSender, unbounded};
use gpui::{App, Global, Window, WindowAppearance, px};
use notify::{RecursiveMode, Watcher};

use crate::look::Look;
use crate::theme::{self, Theme};

/// The theme followed, and the watch on its file.
pub struct Followed {
    pub theme: Theme,
    path: PathBuf,
    /// The folder watched: the file's own, else the nearest one there until it's made.
    watching: Option<PathBuf>,
    watcher: Option<notify::RecommendedWatcher>,
    tx: UnboundedSender<()>,
}

impl Global for Followed {}

fn dark(a: WindowAppearance) -> bool {
    matches!(a, WindowAppearance::Dark | WindowAppearance::VibrantDark)
}

/// Follows the theme the desktop keeps: sets the look from it now and again as it changes.
pub fn init(cx: &mut App) {
    init_at(theme::kept_path(), cx);
}

/// Follows the theme kept in `path`.
pub fn init_at(path: PathBuf, cx: &mut App) {
    let t = theme::read(&path).unwrap_or_else(theme::first);
    cx.set_global(Look::of(&t, dark(cx.window_appearance())));
    let (tx, mut rx) = unbounded::<()>();
    cx.set_global(Followed { theme: t, path, watching: None, watcher: None, tx });
    rewatch(cx);
    cx.spawn(async move |cx| {
        while rx.next().await.is_some() {
            // A burst of events (a write, then its close) reads once.
            while rx.try_recv().is_ok() {}
            cx.update(|cx| {
                rewatch(cx);
                reread(cx);
            });
        }
    })
    .detach();
}

/// The theme followed now.
pub fn theme(cx: &App) -> Theme {
    cx.try_global::<Followed>().map(|f| f.theme.clone()).unwrap_or_else(theme::first)
}

/// A window opened: in the theme, in its appearance, and again whenever its appearance changes.
pub fn window(window: &mut Window, cx: &mut App) {
    restyle(window, cx);
    window.observe_window_appearance(|window, cx| restyle(window, cx)).detach();
}

/// The look for this window's appearance, its text size as the theme sets it.
pub fn restyle(window: &mut Window, cx: &mut App) {
    let look = Look::of(&theme(cx), dark(window.appearance()));
    cx.set_global(look);
    window.set_rem_size(px(16. * look.zoom));
    cx.refresh_windows();
}

/// The file read again: a change shows in every window.
fn reread(cx: &mut App) {
    let Some(f) = cx.try_global::<Followed>() else { return };
    let t = theme::read(&f.path).unwrap_or_else(theme::first);
    if t == f.theme {
        return;
    }
    cx.global_mut::<Followed>().theme = t;
    for handle in cx.windows() {
        let _ = handle.update(cx, |_, window, cx| restyle(window, cx));
    }
}

/// The nearest folder of the file's that's there.
fn nearest(path: &Path) -> Option<PathBuf> {
    path.ancestors().skip(1).find(|d| d.is_dir()).map(Path::to_path_buf)
}

/// Watches the file's folder, or the nearest one there until it's made.
fn rewatch(cx: &mut App) {
    let f = cx.global::<Followed>();
    let want = nearest(&f.path);
    if want == f.watching && f.watcher.is_some() {
        return;
    }
    let tx = f.tx.clone();
    let watcher = want.as_ref().and_then(|dir| {
        let mut w = notify::recommended_watcher(move |e: notify::Result<notify::Event>| {
            if e.is_ok() {
                let _ = tx.unbounded_send(());
            }
        })
        .map_err(|e| log::warn!("theme: can't watch: {e}"))
        .ok()?;
        w.watch(dir, RecursiveMode::NonRecursive).map_err(|e| log::warn!("theme: can't watch {}: {e}", dir.display())).ok()?;
        Some(w)
    });
    let f = cx.global_mut::<Followed>();
    f.watching = want;
    f.watcher = watcher;
}
