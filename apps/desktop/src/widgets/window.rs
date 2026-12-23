//! A widget in a window of its own (the desktop's `widget-window.tsx`, bun's `openWidget`): an
//! extension's view a connection action returned, 1000 by 740 centred. The band to drag it by with
//! the widget's name, then its surface filling the window and scrolling in it ("Loading…" until it
//! comes; "Can't show this" and Retry if it fails); a page in it is the window's size. Esc closes it.

use gpui::prelude::FluentBuilder as _;
use gpui::{
    App, AppContext, Bounds, Context, FocusHandle, Focusable, FontWeight, InteractiveElement, IntoElement, KeyDownEvent, MouseButton, ParentElement, Render,
    SharedString, Styled, TitlebarOptions, Window, WindowBounds, WindowOptions, div, point, px, size,
};
use serde_json::Value;

use switch_ui::look::{Look, SANS, SIGN, u};
use crate::widgets::host::{Host, Source};
use crate::widgets::media::WebPictures;
use crate::widgets::render::{self, Ctx};

/// The view a window shows: an app's widget and the input its tool is called with.
#[derive(Clone, Debug, PartialEq)]
pub struct View {
    pub app: String,
    pub name: String,
    pub input: Option<Value>,
}

pub struct WidgetWindow {
    view: View,
    key: String,
    focus: FocusHandle,
    /// Made roomier for a document, once.
    grown: bool,
    held: crate::widgets::jot::holder::Held,
}

/// Opens a widget's window: its handle once it's open (gpui opens a window a turn later).
pub fn open(view: View, cx: &mut App) -> gpui::Task<Option<gpui::AnyWindowHandle>> {
    let bounds = crate::platform::windows::safe(Bounds::centered(None, size(px(1000.), px(740.)), cx), cx);
    let title: SharedString = view.name.clone().into();
    // Timed from the ask to its first frame, in the desktop log.
    let opened_at = std::time::Instant::now();
    let opening = cx.open_window(
        WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            titlebar: Some(TitlebarOptions { title: Some(title), appears_transparent: true, traffic_light_position: Some(point(px(10.), px(8.))) }),
            ..Default::default()
        },
        move |window, cx| {
            crate::platform::windows::sized(window, cx);
            crate::platform::timing::opened("widget", opened_at, window);
            crate::platform::appkit::still(window);
            let w = cx.new(|cx| WidgetWindow::new(view, cx));
            let focus = w.read(cx).focus.clone();
            window.focus(&focus, cx);
            w
        },
    );
    cx.spawn(async move |_| opening.await.ok().map(Into::into))
}

/// The open window showing a view: its app's widget, with its input when the view gives one.
pub fn find(view: &View, cx: &App) -> Option<gpui::AnyWindowHandle> {
    cx.windows().into_iter().find(|w| {
        w.downcast::<WidgetWindow>().and_then(|h| h.read(cx).ok()).is_some_and(|ww| ww.view.app == view.app && ww.view.name == view.name && (view.input.is_none() || ww.view.input == view.input))
    })
}

/// A window's size at a widget's own shape under its band: as wide as it is, or narrower when that's
/// taller than the screen.
fn shaped(ratio: f32, wide: f32, band: f32, most: (f32, f32)) -> gpui::Size<gpui::Pixels> {
    let w = wide.min(most.0).min((most.1 - band) * ratio);
    size(px(w.round()), px((w / ratio + band).round()))
}

impl WidgetWindow {
    fn new(view: View, cx: &mut Context<Self>) -> Self {
        let input = view.input.as_ref().map(|i| i.to_string()).unwrap_or_else(|| "{}".into());
        let key = format!("{}/{}:window:{input}", view.app, view.name);
        cx.observe(&Host::entity(cx), |_, _, cx| cx.notify()).detach();
        let pictures = WebPictures::entity(cx);
        cx.observe(&pictures, |_, _, cx| cx.notify()).detach();
        WidgetWindow { view, key, focus: cx.focus_handle(), grown: false, held: None }
    }
}

impl Focusable for WidgetWindow {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl WidgetWindow {
    fn body(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        crate::webview::start_frame(window, cx);
        let l = Look::get(cx);
        let host = Host::entity(cx);
        let key = self.key.clone();
        let source = Source { app: self.view.app.clone(), name: self.view.name.clone(), input: Some(self.view.input.clone().unwrap_or_else(|| serde_json::json!({}))), placement: None };
        // A window's view isn't placed: it's shown whether its extension is listed or not.
        host.update(cx, |h, cx| h.want_any(&key, source, cx));
        let surface = host.read(cx).surface(&self.key);
        let failure = host.read(cx).failure(&self.key).map(str::to_string);
        // A document fills the window, under its own title, and scrolls itself; it's given room to
        // read beside its threads once, as it first shows.
        let mut fills: Option<String> = None;
        // What a widget in Jot says of its window: its title, whether it fills it, the shape it asks for.
        let mut meta = None;
        let held = Host::held(&mut self.held, &self.key, switch_view::env::Spot::Window, 0, cx);
        let content = match surface {
            _ if held.is_some() => {
                let held = held.expect("just seen");
                let m = held.read(cx).meta();
                fills = m.fills.then(|| m.title.clone());
                meta = Some(m);
                held.into_any_element()
            }
            Some(s) => {
                let mut ctx = Ctx::new(&self.key, s, l);
                ctx.in_window = true;
                fills = render::fills(&ctx);
                match fills {
                    Some(_) => render::build(&crate::a2ui::Child { id: "root".into(), base: String::new() }, &ctx, window, cx),
                    None => render::surface(&ctx, window, cx),
                }
            }
            // A failed load throws into the window's boundary (widget-window.tsx): its fallback,
            // the failure reported, and Retry asks again.
            None if failure.is_some() => {
                let (key, reason) = (self.key.clone(), failure.clone().unwrap_or_default());
                crate::boundary::failed_read(&key.clone(), &reason, move |cx| Host::entity(cx).update(cx, |h, cx| h.retry(&key, cx)), cx)
            }
            None => div().px(u(8.)).py(u(8.)).text_size(u(12.)).text_color(l.ink2).child("Loading…").into_any_element(),
        };
        if fills.is_some() && !self.grown {
            self.grown = true;
            let screen = window.display(cx).map(|d| d.visible_bounds().size);
            let want = size(px(1240.), px(880.));
            let to = screen.map(|s| size(want.width.min(s.width - px(40.)), want.height.min(s.height - px(40.)))).unwrap_or(want);
            if to.width > window.bounds().size.width {
                window.resize(to);
            }
        }
        if let Some(ratio) = meta.as_ref().and_then(|m| m.ratio).filter(|r| *r > 0. && !self.grown) {
            self.grown = true;
            let band = f32::from(u(30.).to_pixels(window.rem_size()));
            let screen = window.display(cx).map(|d| d.visible_bounds().size).unwrap_or(size(px(1440.), px(900.)));
            window.resize(shaped(ratio, f32::from(window.bounds().size.width), band, (f32::from(screen.width) - 40., f32::from(screen.height) - 40.)));
        }
        let title = meta.map(|m| m.title).or_else(|| fills.clone()).filter(|t| !t.is_empty()).unwrap_or_else(|| self.view.name.clone());
        div()
            .track_focus(&self.focus)
            .on_key_down(|e: &KeyDownEvent, window, _| {
                if e.keystroke.key == "escape" {
                    window.remove_window();
                }
            })
            .size_full()
            .flex()
            .flex_col()
            .bg(l.bg)
            .text_color(l.ink)
            .font_family(SANS)
            .text_size(u(13.))
            .line_height(u(16.))
            .child(
                div()
                    .id("band")
                    .flex()
                    .flex_none()
                    .items_center()
                    .h(u(30.))
                    .pl(switch_ui::kit::lights(84.))
                    .pr(switch_ui::kit::strip_end())
                    .border_b(px(l.w1))
                    .border_color(l.line1)
                    .on_mouse_down(MouseButton::Left, |e, window, _| {
                        if e.click_count == 2 {
                            window.titlebar_double_click();
                        } else {
                            crate::platform::appkit::start_move(window);
                        }
                    })
                    .child(div().min_w_0().truncate().font_family(SIGN).font_weight(FontWeight::BOLD).text_size(u(15.)).line_height(u(15.)).child(SharedString::from(title.to_uppercase())))
                    .when(cfg!(windows), |d| d.child(div().flex_1()).child(switch_ui::kit::caption_keys(window, &l))),
            )
            .child(match fills {
                Some(_) => div().flex_1().min_h_0().child(content),
                None => div().flex_1().min_h_0().child(switch_ui::kit::pane_scroll("cell", None, content, window, cx)),
            })
            .child(ui_sdk::foundation::platform::live_regions(window))
    }
}

impl Render for WidgetWindow {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        crate::boundary::guard("widget-window", window, cx, |window, cx| self.body(window, cx).into_any_element())
    }
}
