//! Whether a page is up (webview.rs, webview_windows.rs). One that went blank is known by an event:
//! its process ended, its script failed before a word, or its host answered it and it never said it
//! was ready. It's loaded again; one that goes blank again within a minute would only do it again,
//! so it's gone for good and its messages end. The app hears of both (`on_trouble`).

use std::cell::{Cell, RefCell};
use std::time::{Duration, Instant};

use futures::channel::mpsc::UnboundedSender;

const AGAIN: Duration = Duration::from_secs(60);

thread_local! {
    static TROUBLE: Cell<Option<fn(&str)>> = const { Cell::new(None) };
}

/// Who hears what went wrong with a page, though it was put right here (the app files it).
pub fn on_trouble(f: fn(&str)) {
    TROUBLE.with(|t| t.set(Some(f)));
}

pub fn trouble(what: &str) {
    log::warn!("webview: {what}");
    if let Some(f) = TROUBLE.with(Cell::get) {
        f(what);
    }
}

pub struct Health {
    /// What it's called in what's said of it.
    name: RefCell<String>,
    /// When it last went blank.
    blank: Cell<Option<Instant>>,
    /// Its messages, ended once it's gone.
    tx: UnboundedSender<String>,
}

impl Health {
    pub fn new(tx: UnboundedSender<String>) -> Self {
        Health { name: RefCell::default(), blank: Cell::new(None), tx }
    }

    pub fn named(&self, name: &str) {
        *self.name.borrow_mut() = name.to_string();
    }

    /// The page went blank: whether to load it again. Again so soon, it's gone, or left as it is when
    /// it may only be slow (not `sure`).
    pub fn blank(&self, why: &str, sure: bool) -> bool {
        let again = self.blank.replace(Some(Instant::now())).is_none_or(|t| t.elapsed() > AGAIN);
        if again {
            trouble(&format!("A page went blank and was loaded again ({}): {why}", self.name.borrow()));
        } else if sure {
            self.gone(why);
        }
        again
    }

    /// The page is gone for good.
    pub fn gone(&self, why: &str) {
        trouble(&format!("A page can't be shown ({}): {why}", self.name.borrow()));
        self.tx.close_channel();
    }

    /// What `WATCH` said, if that's what this is: whether to load the page again.
    pub fn heard(&self, text: &str) -> Option<bool> {
        let rest = text.strip_prefix(r#"{"__switchBlank":["#)?;
        let failed = rest.starts_with("true");
        Some(self.blank(if failed { "its script failed" } else { "it never said it was ready" }, failed && rest.ends_with("true]}")))
    }
}

/// The page's side, in its parent's stand-in: `watching(tell)` is given what the page says to its
/// host and hears from it, and tells when the page is blank. An app asks its host to start
/// (`ui/initialize`), is answered, and says it's ready; a page the agent made says its height. Loaded
/// and drawn, one that was answered and isn't ready is blank, and one whose script failed before a
/// word. A page that shows something all the same is never gone for it.
pub const WATCH: &str = r#"
const watching = (tell) => {
  let said = false, asked = null, answered = false, ready = false, loaded = false, failed = false, told = false;
  const blank = () => loaded && !ready && !told && (answered || (failed && !said));
  const empty = () => !document.body || !(document.body.innerText.trim() || document.body.querySelector("canvas, svg, img, video"));
  const look = () => {
    if (blank()) requestAnimationFrame(() => requestAnimationFrame(() => {
      if (!blank()) return;
      told = true;
      tell({ __switchBlank: [failed, empty()] });
    }));
  };
  const wrong = () => { failed = true; look(); };
  window.addEventListener("error", (e) => { if (!(e.message || "").startsWith("ResizeObserver")) wrong(); });
  window.addEventListener("unhandledrejection", wrong);
  window.addEventListener("load", () => { loaded = true; look(); });
  return {
    says: (m) => {
      said = true;
      if (m && m.method === "ui/initialize") asked = m.id;
      if (m && m.method === "ui/notifications/initialized") ready = true;
    },
    hears: (m) => {
      if (asked !== null && m && m.id === asked) { answered = true; look(); }
    },
  };
};"#;
