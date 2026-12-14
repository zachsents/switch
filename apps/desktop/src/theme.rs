//! The theme held and synced (the desktop's `use-theme-sync.ts`): the theme (`switch_ui::theme`)
//! kept in the brain (`pref theme`, for every client) and on this Mac (so the window paints it on
//! its first frame, and other apps follow it); a change shows in every window at once and goes to
//! the brain a moment after the last edit.

use std::path::PathBuf;

use gpui::{App, Global};
use serde_json::Value;
use switch_ui::theme::{Appearance, FILE, Theme, first, read};

use crate::model::model;
use crate::outbox;

/// The theme on this Mac: what the window shows now.
pub struct Held {
    pub theme: Theme,
    /// Counts changes that came from elsewhere (the brain, set on another Mac or the iPhone): a form
    /// showing the theme starts again from them.
    pub outside: u64,
}

impl Global for Held {}

/// A copy of the brain's theme, to paint the first frame before the brain's comes; an app outside
/// the desktop follows it (`switch_ui::follow`).
fn path() -> PathBuf {
    // The bundle's own, like its outbox.
    crate::outbox::dir().join(FILE)
}

fn load() -> Theme {
    read(&path()).unwrap_or_else(first)
}

fn keep(t: &Theme) {
    let p = path();
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(b) = serde_json::to_vec(&t.value()) {
        let _ = std::fs::write(p, b);
    }
}

/// How long after the last edit the theme goes to the brain, ms.
const SAVE_MS: f64 = 600.;

/// The theme kept in the outbox and not yet taken by the brain, the newest.
fn kept_theme() -> Option<outbox::Entry> {
    outbox::latest("pref.set", |p| p.get("key").and_then(Value::as_str) == Some("theme"))
}

impl Held {
    pub fn init(cx: &mut App) {
        cx.set_global(Held { theme: load(), outside: 0 });
    }

    pub fn theme(cx: &App) -> Theme {
        let mut t = cx.global::<Held>().theme.clone();
        // A quiet copy in an appearance of its own (`SWITCH_GPUI_APPEARANCE`), to look at both.
        if crate::outbox::quiet() {
            match std::env::var("SWITCH_GPUI_APPEARANCE").as_deref() {
                Ok("light") => t.appearance = Appearance::Light,
                Ok("dark") => t.appearance = Appearance::Dark,
                _ => {}
            }
        }
        t
    }

    pub fn outside(cx: &App) -> u64 {
        cx.global::<Held>().outside
    }

    /// The brain's theme came (or changed): shown here, unless one kept here and not yet taken is
    /// newer than what the brain says.
    pub fn from_brain(v: Option<&Value>, cx: &mut App) {
        let Some(t) = Theme::of(v) else { return };
        if cx.global::<Held>().theme == t || kept_theme().is_some() {
            return;
        }
        keep(&t);
        let h = cx.global_mut::<Held>();
        h.theme = t;
        h.outside += 1;
    }

    /// Shows a theme now in every window and keeps it for the brain, due a moment after the last
    /// edit, so quitting mid-edit loses nothing.
    pub fn set(t: Theme, cx: &mut App) {
        if cx.global::<Held>().theme == t {
            return;
        }
        keep(&t);
        let value = t.value();
        cx.global_mut::<Held>().theme = t;
        model(cx).update(cx, |m, cx| {
            let v = value.clone();
            m.change(move |b| {
                b.prefs.insert("theme".into(), v);
            }, cx);
        });
        // The same one while it waits; one that may be on its way already isn't changed under it.
        let now = outbox::now_ms();
        let had = kept_theme();
        let waiting = had.as_ref().and_then(|h| h.due).is_some_and(|d| d > now + 100.);
        let id = match had {
            Some(h) if waiting => h.id,
            _ => uuid::Uuid::new_v4().to_string(),
        };
        let mut e = outbox::Entry::command(id, "pref.set", serde_json::json!({ "key": "theme", "value": value }));
        e.due = Some(now + SAVE_MS);
        outbox::keep(e);
        cx.refresh_windows();
    }
}
