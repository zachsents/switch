//! The base's AppKit and WebKit parts on a platform without them (Windows): the same calls, so the
//! app builds and runs with one code path. A page has no web view yet (`WebView::new` answers
//! `None`, as when a window can't take one), the color panel and the About panel do nothing, and a
//! native menu is gpui's own.

pub mod color_panel {
    use gpui::App;

    /// No system color panel: nothing opens.
    pub fn open(_hex: &str, _heard: impl Fn(String, &mut App) + 'static, _cx: &mut App) {}
}

pub mod native_menu {
    use gpui::{App, MenuItem, Window};

    /// No native popup menu yet: nothing opens.
    pub fn popup(_items: Vec<MenuItem>, _window: &mut Window, _cx: &mut App) {}

    /// Nor one at a point.
    pub fn popup_at(_items: Vec<MenuItem>, _at: gpui::Point<gpui::Pixels>, _keyed: bool, _window: &mut Window, _cx: &mut App) {}

    pub fn about() {}
}

#[cfg(not(windows))]
pub mod webview {
    use std::rc::Rc;

    use futures::channel::mpsc::UnboundedReceiver;
    use gpui::{AnyElement, App, Bounds, IntoElement, Pixels, Styled, Window, div, prelude::*};

    /// What a sandboxed page may do (an MCP App's `permissions`).
    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
    pub struct Sandbox {
        pub camera: bool,
        pub microphone: bool,
        pub geolocation: bool,
        pub clipboard_write: bool,
    }

    /// What a page is made from.
    pub enum Source<'a> {
        Html { html: &'a str, base: Option<&'a str> },
        Sandboxed { html: &'a str, sandbox: Sandbox, allowed: &'a [String] },
        Framed(&'a str),
    }

    /// A page over a window: none here yet.
    pub struct WebView(());

    impl WebView {
        pub fn new(_window: &Window, _source: Source, _scripts: &[String], _cx: &mut App) -> Option<Rc<Self>> {
            None
        }
        pub fn messages(&self) -> Option<UnboundedReceiver<String>> {
            None
        }
        pub fn post(&self, _message: &serde_json::Value) {}
        pub fn eval(&self, _js: &str) {}
        pub fn forward_wheel(&self, _on: bool) {}
        pub fn set_title(&self, _title: &str) {}
        pub fn passthrough(&self, _on: bool) {}
        pub fn is_shown(&self) -> bool {
            false
        }
        #[cfg(feature = "shot")]
        pub fn copy(&self) {}
        pub fn focus(&self) {}
        pub fn place(&self, _at: Bounds<Pixels>, _within: Bounds<Pixels>, _window: &Window) {}
        pub fn size(&self) -> (f64, f64) {
            (0., 0.)
        }
    }

    pub fn start_frame(_window: &mut Window, _cx: &mut App) {}
    pub fn keys_to_app(_window: &Window) {}
    pub fn keys_from_nothing(_window: &Window) {}
    pub fn cover(_bounds: Bounds<Pixels>, _window: &Window, _cx: &App) {}
    pub fn cut(_bounds: Bounds<Pixels>, _window: &Window, _cx: &App) {}
    pub fn covering() -> impl IntoElement {
        div()
    }
    pub fn cutting() -> impl IntoElement {
        div()
    }
    pub fn slot(_view: Rc<WebView>, height: Option<Pixels>) -> AnyElement {
        div()
            .w_full()
            .map(|d| match height {
                Some(h) => d.h(h),
                None => d.size_full(),
            })
            .into_any_element()
    }
}
