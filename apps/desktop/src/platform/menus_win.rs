//! What AppKit draws on a Mac, drawn by the app on Windows (base's `native_menu` and
//! `color_panel` there): a right-click menu at the pointer, the color panel and the About window.
//! Each is a window of its own over the app (gpui's pop-up kind: no frame, on top, out of the
//! taskbar), so it can reach past the app's edge as a native menu does, in the app's own look
//! (`kit::float`: the one background in a hairline, a little rounded).

pub mod native_menu {
    use std::rc::Rc;

    use gpui::{
        Action, AnyWindowHandle, App, Bounds, Context, FocusHandle, Focusable, FontWeight, InteractiveElement, IntoElement, KeyDownEvent, Menu, MenuItem,
        ParentElement, Render, SharedString, StatefulInteractiveElement, Styled, Window, WindowBounds, WindowKind, WindowOptions, div, point, prelude::*, px, size,
    };

    use switch_ui::look::{Look, SANS, u};

    /// A row of the menu as it's drawn.
    #[derive(Clone)]
    enum Row {
        Item { name: SharedString, action: Rc<dyn Action>, disabled: bool, keys: Option<SharedString> },
        Sub { name: SharedString, items: Rc<Vec<MenuItem>> },
        Rule,
    }

    /// Each item's shortcut, as the window binds it ("Ctrl+Shift+N"), as a native menu shows it.
    fn with_keys(rows: Vec<Row>, window: &Window) -> Vec<Row> {
        rows.into_iter()
            .map(|r| match r {
                Row::Item { name, action, disabled, .. } => {
                    let keys = window.highest_precedence_binding_for_action(&*action).map(|b| {
                        b.keystrokes()
                            .iter()
                            .map(|k| {
                                let m = k.modifiers();
                                let mut parts: Vec<String> = vec![];
                                if m.control || m.platform {
                                    parts.push("Ctrl".into());
                                }
                                if m.alt {
                                    parts.push("Alt".into());
                                }
                                if m.shift {
                                    parts.push("Shift".into());
                                }
                                let key = k.key();
                                parts.push(match key {
                                    "escape" => "Esc".into(),
                                    "enter" => "Enter".into(),
                                    "space" => "Space".into(),
                                    "backspace" => "Backspace".into(),
                                    "delete" => "Del".into(),
                                    "up" => "↑".into(),
                                    "down" => "↓".into(),
                                    "left" => "←".into(),
                                    "right" => "→".into(),
                                    k if k.chars().count() == 1 => k.to_uppercase(),
                                    k => k[..1].to_uppercase() + &k[1..],
                                });
                                parts.join("+")
                            })
                            .collect::<Vec<_>>()
                            .join(" ")
                            .into()
                    });
                    Row::Item { name, action, disabled, keys }
                }
                r => r,
            })
            .collect()
    }

    fn rows(items: &[MenuItem]) -> Vec<Row> {
        let mut out = vec![];
        for i in items {
            match i {
                MenuItem::Separator => {
                    // Never two rules together, nor one first.
                    if !out.is_empty() && !matches!(out.last(), Some(Row::Rule)) {
                        out.push(Row::Rule);
                    }
                }
                MenuItem::Submenu(Menu { name, items, .. }) => out.push(Row::Sub { name: name.clone(), items: Rc::new(items.iter().map(clone_item).collect()) }),
                MenuItem::Action { name, action, disabled, .. } => out.push(Row::Item { name: name.clone(), action: Rc::from(action.boxed_clone()), disabled: *disabled, keys: None }),
                MenuItem::SystemMenu(_) => {}
            }
        }
        if matches!(out.last(), Some(Row::Rule)) {
            out.pop();
        }
        out
    }

    fn clone_item(i: &MenuItem) -> MenuItem {
        match i {
            MenuItem::Separator => MenuItem::Separator,
            MenuItem::Submenu(Menu { name, items, disabled }) => MenuItem::Submenu(Menu { name: name.clone(), items: items.iter().map(clone_item).collect(), disabled: *disabled }),
            MenuItem::Action { name, action, os_action, checked, disabled } => {
                MenuItem::Action { name: name.clone(), action: action.boxed_clone(), os_action: *os_action, checked: *checked, disabled: *disabled }
            }
            MenuItem::SystemMenu(_) => MenuItem::Separator,
        }
    }

    const ROW: f32 = 24.;
    const RULE: f32 = 9.;
    const PAD_X: f32 = 12.;
    const PAD_Y: f32 = 4.;
    const TEXT: f32 = 13.;

    struct MenuView {
        /// The window it was opened over, which runs what's chosen.
        over: AnyWindowHandle,
        /// What it shows: the items, or a submenu's after a step in (its name, and the items above
        /// it kept for ←).
        stack: Vec<(SharedString, Vec<Row>)>,
        /// The row under the keys (and the pointer).
        at: Option<usize>,
        focus: FocusHandle,
    }

    impl MenuView {
        fn current(&self) -> &[Row] {
            self.stack.last().map(|(_, r)| r.as_slice()).unwrap_or_default()
        }

        fn live(&self, i: usize) -> bool {
            match self.current().get(i) {
                Some(Row::Item { disabled, .. }) => !disabled,
                Some(Row::Sub { .. }) => true,
                _ => false,
            }
        }

        fn step(&mut self, by: isize) {
            let n = self.current().len() as isize;
            if n == 0 {
                return;
            }
            let mut i = self.at.map(|a| a as isize).unwrap_or(if by > 0 { -1 } else { n });
            for _ in 0..n {
                i = (i + by).rem_euclid(n);
                if self.live(i as usize) {
                    self.at = Some(i as usize);
                    return;
                }
            }
        }

        fn choose(&mut self, i: usize, window: &mut Window, cx: &mut Context<Self>) {
            match self.current().get(i).cloned() {
                Some(Row::Item { action, disabled: false, .. }) => {
                    let over = self.over;
                    window.remove_window();
                    let a = action.boxed_clone();
                    cx.defer(move |cx| {
                        let _ = over.update(cx, |_, window, cx| window.dispatch_action(a, cx));
                    });
                }
                Some(Row::Sub { name, items }) => {
                    let over = self.over;
                    let made = over.update(cx, |_, w, _| with_keys(rows(&items), w)).unwrap_or_else(|_| rows(&items));
                    self.stack.push((name, made));
                    self.at = None;
                    self.step(1);
                    fit(self.current(), true, window, cx);
                    cx.notify();
                }
                _ => {}
            }
        }

        fn back(&mut self, window: &mut Window, cx: &mut Context<Self>) {
            if self.stack.len() > 1 {
                self.stack.pop();
                self.at = None;
                fit(self.current(), self.stack.len() > 1, window, cx);
                cx.notify();
            }
        }

        fn key(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
            match e.keystroke.key.as_str() {
                "escape" => window.remove_window(),
                "down" | "tab" => {
                    self.step(1);
                    cx.notify();
                }
                "up" => {
                    self.step(-1);
                    cx.notify();
                }
                "enter" | "space" | "right" => {
                    if let Some(i) = self.at {
                        self.choose(i, window, cx);
                    }
                }
                "left" => self.back(window, cx),
                k => {
                    // A letter goes to the next item that starts with it, as a native menu's does.
                    let Some(c) = k.chars().next().filter(|_| k.chars().count() == 1) else { return };
                    let n = self.current().len();
                    let from = self.at.map(|a| a + 1).unwrap_or(0);
                    let found = (0..n).map(|d| (from + d) % n).find(|i| {
                        self.live(*i)
                            && match &self.current()[*i] {
                                Row::Item { name, .. } | Row::Sub { name, .. } => name.chars().next().is_some_and(|f| f.to_lowercase().eq(c.to_lowercase())),
                                Row::Rule => false,
                            }
                    });
                    if found.is_some() {
                        self.at = found;
                        cx.notify();
                    }
                }
            }
        }
    }

    impl Focusable for MenuView {
        fn focus_handle(&self, _: &App) -> FocusHandle {
            self.focus.clone()
        }
    }

    impl Render for MenuView {
        fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            let l = cx.global::<Look>().clone();
            let back = self.stack.len() > 1;
            let title = self.stack.last().map(|(n, _)| n.clone()).unwrap_or_default();
            div()
                .id("menu")
                .track_focus(&self.focus)
                .key_context("Menu")
                .on_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| this.key(e, window, cx)))
                .size_full()
                .flex()
                .flex_col()
                .py(l.z(PAD_Y))
                .overflow_hidden()
                .bg(l.bg)
                .text_color(l.ink)
                .font_family(SANS)
                .text_size(u(TEXT))
                .line_height(u(16.))
                // A submenu's name heads it: a click (or ←) goes back up.
                .when(back, |d| {
                    d.child(
                        div()
                            .id("up")
                            .flex_none()
                            .h(l.z(ROW))
                            .mx(l.z(4.))
                            .px(l.z(PAD_X - 4.))
                            .rounded(l.z(4.))
                            .flex()
                            .items_center()
                            .gap(l.z(6.))
                            .text_color(l.ink2)
                            .font_weight(FontWeight::SEMIBOLD)
                            .hover(|s| s.bg(l.hover))
                            .on_click(cx.listener(|this, _, window, cx| this.back(window, cx)))
                            .child("‹")
                            .child(title.clone()),
                    )
                    .child(div().flex_none().h(l.z(RULE)).flex().items_center().child(div().w_full().h(px(l.w1)).bg(l.line1)))
                })
                .children(self.current().iter().enumerate().map(|(i, row)| {
                    let lit = self.at == Some(i);
                    match row {
                        Row::Rule => div().flex_none().h(l.z(RULE)).flex().items_center().child(div().w_full().h(px(l.w1)).bg(l.line1)).into_any_element(),
                        Row::Item { name, .. } | Row::Sub { name, .. } => {
                            let disabled = matches!(row, Row::Item { disabled: true, .. });
                            let sub = matches!(row, Row::Sub { .. });
                            let keys = match row {
                                Row::Item { keys, .. } => keys.clone(),
                                _ => None,
                            };
                            div()
                                .id(i)
                                .flex_none()
                                .h(l.z(ROW))
                                .mx(l.z(4.))
                                .px(l.z(PAD_X - 4.))
                                .rounded(l.z(4.))
                                .flex()
                                .items_center()
                                .justify_between()
                                .gap(l.z(16.))
                                .when(disabled, |d| d.text_color(l.ink3))
                                .when(lit && !disabled, |d| d.bg(l.hover))
                                .child(div().whitespace_nowrap().child(name.clone()))
                                .when(sub, |d| d.child(div().text_color(l.ink3).child("›")))
                                .when_some(keys, |d, k| d.child(div().whitespace_nowrap().text_color(l.ink3).child(k)))
                                .when(!disabled, |d| {
                                    d.on_hover(cx.listener(move |this, on: &bool, _, cx| {
                                        if *on {
                                            this.at = Some(i);
                                            cx.notify();
                                        }
                                    }))
                                    .on_click(cx.listener(move |this, _, window, cx| this.choose(i, window, cx)))
                                })
                                .into_any_element()
                        }
                    }
                }))
        }
    }

    /// The menu's size for its rows, in the app's zoom: its widest name and the room around it.
    fn measure(rows: &[Row], headed: bool, cx: &App) -> gpui::Size<gpui::Pixels> {
        let l = cx.global::<Look>();
        let font = gpui::font(SANS);
        let text = cx.text_system();
        let font_id = text.resolve_font(&font);
        let size_px = l.z(TEXT);
        let mut widest = px(0.);
        let width = |s: &str| -> gpui::Pixels { s.chars().map(|c| text.advance(font_id, size_px, c).map(|a| a.width).unwrap_or(size_px * 0.55)).fold(px(0.), |a, b| a + b) };
        for r in rows {
            if let Row::Item { name, .. } | Row::Sub { name, .. } = r {
                let w = width(name);
                let w = match r {
                    Row::Sub { .. } => w + l.z(28.),
                    Row::Item { keys: Some(k), .. } => w + l.z(24.) + width(k),
                    _ => w,
                };
                widest = widest.max(w);
            }
        }
        let head = if headed { ROW + RULE } else { 0. };
        let h: f32 = rows.iter().map(|r| if matches!(r, Row::Rule) { RULE } else { ROW }).sum::<f32>() + PAD_Y * 2. + head;
        size((widest + l.z(PAD_X * 2. + 8.)).max(l.z(160.)), l.z(h))
    }

    fn fit(rows: &[Row], headed: bool, window: &mut Window, cx: &mut App) {
        let s = measure(rows, headed, cx);
        window.resize(s);
    }

    /// Shows `items` at the pointer; what's chosen runs as an action on the window.
    pub fn popup(items: Vec<MenuItem>, window: &mut Window, cx: &mut App) {
        let at = window.mouse_position();
        popup_at(items, at, false, window, cx);
    }

    /// Shows `items` with its corner at `at` in the window; opened from the keyboard (`keyed`), its
    /// first item is lit, as a menu bar's menu opened from F10.
    pub fn popup_at(items: Vec<MenuItem>, at: gpui::Point<gpui::Pixels>, keyed: bool, window: &mut Window, cx: &mut App) {
        let rows = with_keys(rows(&items), window);
        if rows.is_empty() {
            return;
        }
        let over = window.window_handle();
        let s = measure(&rows, false, cx);
        let wb = window.bounds();
        let pointer = wb.origin + at;
        let display = window.display(cx);
        // On the display, as a native menu keeps itself: flipped up or left at the edge.
        let area = display.as_ref().map(|d| d.visible_bounds()).unwrap_or(wb);
        let mut at = point(pointer.x + px(1.), pointer.y + px(1.));
        if at.x + s.width > area.origin.x + area.size.width {
            at.x = (pointer.x - s.width).max(area.origin.x);
        }
        if at.y + s.height > area.origin.y + area.size.height {
            at.y = (pointer.y - s.height).max(area.origin.y);
        }
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(Bounds::new(at, s))),
            titlebar: None,
            kind: WindowKind::PopUp,
            is_movable: false,
            is_resizable: false,
            is_minimizable: false,
            display_id: display.map(|d| d.id()),
            focus: true,
            show: true,
            ..Default::default()
        };
        let opened = cx.open_window(options, move |window, cx| {
            crate::platform::windows::sized(window, cx);
            super::round(window);
            let focus = cx.focus_handle();
            window.focus(&focus, cx);
            cx.new(|cx| {
                // Gone once another window (or app) takes the front, as a native menu goes.
                cx.observe_window_activation(window, |_, window, _| {
                    if !window.is_window_active() {
                        window.remove_window();
                    }
                })
                .detach();
                let mut menu = MenuView { over, stack: vec![(SharedString::default(), rows)], at: None, focus };
                if keyed {
                    menu.step(1);
                }
                menu
            })
        });
        opened.detach_and_log_err(cx);
    }

    /// The About window: the app's icon, name and version.
    pub fn about(cx: &mut App) {
        super::about::open(cx);
    }
}

/// The app's icon, as the About window shows it.
const ICON: &[u8] = include_bytes!("../../assets/brand/icon.iconset/icon_128x128@2x.png");

/// A window of the app's own drawing, rounded and edged by the system as Windows 11 rounds a menu
/// (its corners a little rounded, its hairline the system's).
fn round(window: &gpui::Window) {
    use windows_sys::Win32::Graphics::Dwm::{DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUNDSMALL, DwmSetWindowAttribute};
    let Some(h) = crate::platform::appkit::hwnd(window) else { return };
    let pref = DWMWCP_ROUNDSMALL;
    // SAFETY: the live window and a value of the attribute's size.
    unsafe { DwmSetWindowAttribute(h, DWMWA_WINDOW_CORNER_PREFERENCE as u32, (&pref as *const i32).cast(), std::mem::size_of::<i32>() as u32) };
}

/// A small window's strip: its title, it drags the window, and it ends in Windows' close key.
fn strip(title: &'static str, window: &mut gpui::Window, l: &switch_ui::look::Look) -> gpui::AnyElement {
    use gpui::{InteractiveElement, IntoElement, ParentElement, Styled, div, px};
    div()
        .id("strip")
        .flex()
        .flex_none()
        .items_center()
        .h(switch_ui::look::u(30.))
        .pl(px(12.))
        .on_mouse_down(gpui::MouseButton::Left, |_, window, _| crate::platform::appkit::start_move(window))
        .child(div().flex_1().text_size(switch_ui::look::u(12.)).line_height(switch_ui::look::u(16.)).text_color(l.ink2).child(title))
        .child(switch_ui::kit::close_key(window, l))
        .border_b(px(l.w1))
        .border_color(l.line1)
        .into_any_element()
}

pub mod about {
    use gpui::{App, Bounds, Context, FontWeight, IntoElement, ParentElement, Render, Styled, Window, WindowBounds, WindowKind, WindowOptions, div, img, point, prelude::*, px, size};

    use switch_ui::look::{Look, SANS, u};

    struct About;

    impl Render for About {
        fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            let l = cx.global::<Look>().clone();
            let version = crate::platform::update::VERSION.as_str();
            div()
                .size_full()
                .bg(l.bg)
                .text_color(l.ink)
                .font_family(SANS)
                .flex()
                .flex_col()
                .child(super::strip("", window, &l))
                .child(
                    div()
                        .flex_1()
                        .flex()
                        .flex_col()
                        .items_center()
                        .justify_center()
                        .gap(l.z(6.))
                        .child(img(std::sync::Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Png, super::ICON.to_vec()))).size(l.z(64.)))
                        .child(div().pt(l.z(6.)).text_size(u(14.)).line_height(u(20.)).font_weight(FontWeight::BOLD).child(crate::platform::appkit::app_name()))
                        .child(div().text_size(u(12.)).line_height(u(16.)).text_color(l.ink2).child(version.to_string())),
                )
        }
    }

    pub fn open(cx: &mut App) {
        let display = cx.primary_display();
        let s = size(px(300.), px(220.));
        let at = display.as_ref().map(|d| {
            let a = d.visible_bounds();
            point(a.origin.x + (a.size.width - s.width) / 2., a.origin.y + (a.size.height - s.height) / 3.)
        });
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(Bounds::new(at.unwrap_or_default(), s))),
            titlebar: Some(gpui::TitlebarOptions { title: Some(format!("About {}", crate::platform::appkit::app_name()).into()), appears_transparent: true, traffic_light_position: None }),
            kind: WindowKind::Normal,
            is_resizable: false,
            is_minimizable: false,
            display_id: display.map(|d| d.id()),
            ..Default::default()
        };
        cx.open_window(options, |window, cx| {
            crate::platform::windows::sized(window, cx);
            cx.new(|_| About)
        })
        .detach();
    }
}

pub mod color_panel {
    use std::cell::RefCell;
    use std::rc::Rc;

    use gpui::{App, Bounds, Context, Entity, IntoElement, ParentElement, Render, Styled, Window, WindowBounds, WindowHandle, WindowKind, WindowOptions, div, point, prelude::*, px, size};
    use ui_sdk::components::color_picker::{ColorChannel, ColorPicker, ColorPickerAreaProps, ColorPickerOptions, ColorPickerSliderProps};

    use switch_ui::look::{Look, MONO, u};

    type Heard = Rc<RefCell<Rc<dyn Fn(String, &mut App)>>>;

    /// The one color window: a choice reaches whoever opened it last, as AppKit's shared panel's does.
    struct Panel {
        picker: Entity<ColorPicker>,
        heard: Heard,
    }

    struct Open(WindowHandle<Panel>);
    impl gpui::Global for Open {}

    const W: f32 = 232.;

    impl Render for Panel {
        fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            let l = cx.global::<Look>().clone();
            let e = &self.picker;
            let cx: &App = cx;
            fn thumb<E: Styled>(d: E) -> E {
                d.rounded_full().border_2().border_color(gpui::white()).shadow(vec![gpui::BoxShadow { color: gpui::black().opacity(0.35), offset: point(px(0.), px(0.)), blur_radius: px(1.), spread_radius: px(0.5), inset: false }])
            }
            div()
                .size_full()
                .bg(l.bg)
                .text_color(l.ink)
                .flex()
                .flex_col()
                .child(super::strip("Colors", window, &l))
                .child(
                    ColorPicker::root(e, cx)
                        .aria_label("Color")
                        .flex()
                        .flex_col()
                        .gap(l.z(12.))
                        .p(l.z(16.))
                        .child(
                            ColorPicker::area(e, ColorPickerAreaProps::default(), cx)
                                .w(l.z(W))
                                .h(l.z(160.))
                                .rounded(l.z(4.))
                                .with(|el, state| el.children(state.background.map(|b| b.element())))
                                .child(thumb(ColorPicker::area_thumb(e, ColorPickerAreaProps::default(), cx).size(l.z(14.)).ml(l.z(-7.)).mt(l.z(-7.))).with(|el, state| el.bg(state.fill))),
                        )
                        .child(
                            ColorPicker::slider(e, ColorPickerSliderProps::default().channel(ColorChannel::Hue), cx)
                                .w(l.z(W))
                                .h(l.z(12.))
                                .rounded_full()
                                .with(|el, state| el.child(state.background.element()))
                                .child(thumb(ColorPicker::slider_thumb(e, ColorPickerSliderProps::default().channel(ColorChannel::Hue), cx).size(l.z(16.)).ml(l.z(-8.)).top(l.z(-2.))).bg(l.bg)),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(l.z(8.))
                                .child(ColorPicker::swatch(e, cx).size(l.z(24.)).rounded(l.z(4.)).border_1().border_color(l.line1).with(|el, state| el.bg(state.fill)))
                                .child(
                                    ColorPicker::input(e, cx)
                                        .aria_label("Hex")
                                        .flex_1()
                                        .h(l.z(24.))
                                        .px(l.z(6.))
                                        .rounded(l.z(4.))
                                        .border_1()
                                        .border_color(l.line2)
                                        .font_family(MONO)
                                        .text_size(u(11.))
                                        .line_height(u(14.)),
                                ),
                        ),
                )
        }
    }

    /// `#rrggbb` of any CSS color the picker gives.
    fn hex_of(css: &str) -> Option<String> {
        let c = csscolorparser::parse(css).ok()?;
        let [r, g, b, _] = c.to_rgba8();
        Some(format!("#{r:02x}{g:02x}{b:02x}"))
    }

    /// Opens the color window on `hex`; each change is heard as `#rrggbb`.
    pub fn open(hex: &str, heard: impl Fn(String, &mut App) + 'static, cx: &mut App) {
        let heard: Rc<dyn Fn(String, &mut App)> = Rc::new(heard);
        let start = hex_of(hex).unwrap_or_else(|| "#ffffff".into());
        // Open already: it takes the new color and listener, and comes forward.
        if let Some(h) = cx.try_global::<Open>().map(|o| o.0) {
            let (hd, st) = (heard.clone(), start.clone());
            let ok = h.update(cx, |panel, window, cx| {
                *panel.heard.borrow_mut() = hd;
                panel.picker.update(cx, |p, cx| p.set_value(st, ui_sdk::kernel::ChangeOptions::default(), window, cx));
                window.activate_window();
            });
            if ok.is_ok() {
                return;
            }
        }
        let l = cx.global::<Look>().clone();
        let s = size(l.z(W + 32.), l.z(30. + 16. + 160. + 12. + 12. + 12. + 24. + 16.) + px(2.));
        let display = cx.primary_display();
        let at = display.as_ref().map(|d| {
            let a = d.visible_bounds();
            point(a.origin.x + a.size.width - s.width - px(48.), a.origin.y + px(96.))
        });
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(Bounds::new(at.unwrap_or_default(), s))),
            titlebar: Some(gpui::TitlebarOptions { title: Some("Colors".into()), appears_transparent: true, traffic_light_position: None }),
            kind: WindowKind::Floating,
            is_resizable: false,
            is_minimizable: false,
            display_id: display.map(|d| d.id()),
            ..Default::default()
        };
        let shared: Heard = Rc::new(RefCell::new(heard));
        crate::platform::windows::open_then(options, move |window, cx| {
            let to = shared.clone();
            let picker = cx.new(|cx| {
                ColorPicker::new(
                    ColorPickerOptions::default().default_value(start).on_value_change(move |value, _, _, cx| {
                        let Some(hex) = hex_of(value) else { return };
                        let f = to.borrow().clone();
                        f(hex, cx);
                    }),
                    window,
                    cx,
                )
            });
            cx.new(|_| Panel { picker, heard: shared })
        }, |h, cx| cx.set_global(Open(h)), cx);
    }
}
