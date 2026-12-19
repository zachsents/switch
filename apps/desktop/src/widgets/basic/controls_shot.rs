//! The controls one beside another, light and dark (`controls` among `$SWITCH_GPUI_PAGES`, with
//! `$SWITCH_GPUI_SHOT`): the kit's keys, a segmented choice, and the basic catalog's inputs through
//! the host as an extension's widget is. Saved at rest, then with each key and slider held down.

use std::time::Duration;

use gpui::{
    App, AppContext, Bounds, Context, IntoElement, ParentElement, Render, Styled, Window, WindowBounds, WindowOptions, div, point, px, size,
};
use serde_json::{Value, json};

use crate::a2ui::BASIC_CATALOG;
use crate::widgets::host::Host;
use crate::widgets::render::{self, Ctx};
use switch_ui::kit::{self, Btn};
use switch_ui::look::{Look, SANS};

const COLUMN: f32 = 480.;
const ROW: f32 = 40.;
const CELL: f32 = 110.;

fn surface(components: Vec<Value>, data: Value) -> Vec<Value> {
    let inner: Vec<Value> = components.iter().filter_map(|c| c.get("child").cloned()).collect();
    let ids: Vec<Value> = components.iter().filter_map(|c| c.get("id").cloned()).filter(|id| !inner.contains(id)).collect();
    let mut all = vec![json!({ "id": "root", "component": "Column", "children": ids })];
    all.extend(components);
    vec![
        json!({ "version": "1.0", "createSurface": { "surfaceId": "fixture", "catalogId": BASIC_CATALOG } }),
        json!({ "version": "1.0", "updateComponents": { "surfaceId": "fixture", "components": all } }),
        json!({ "version": "1.0", "updateDataModel": { "surfaceId": "fixture", "path": "/", "value": data } }),
    ]
}

fn slider() -> Vec<Value> {
    surface(vec![json!({ "id": "s", "component": "Slider", "label": "Spread", "min": 0, "max": 100, "unit": "%", "value": { "@path": "/s" } })], json!({ "s": 42 }))
}

fn inputs() -> Vec<Value> {
    surface(
        vec![
            json!({ "id": "on", "component": "CheckBox", "label": "Ticked", "value": { "@path": "/on" } }),
            json!({ "id": "off", "component": "CheckBox", "label": "Empty", "value": { "@path": "/off" } }),
            json!({ "id": "one", "component": "ChoicePicker", "label": "Size", "variant": "mutuallyExclusive", "options": [{ "label": "Small", "value": "s" }, { "label": "Large", "value": "l" }], "value": { "@path": "/size" } }),
            json!({ "id": "chips", "component": "ChoicePicker", "displayStyle": "chips", "options": [{ "label": "PLA", "value": "a" }, { "label": "PETG", "value": "b" }, { "label": "ASA", "value": "c" }], "value": { "@path": "/chip" } }),
            json!({ "id": "go", "component": "Button", "variant": "primary", "child": "got", "action": { "event": { "name": "go" } } }),
            json!({ "id": "got", "component": "Text", "text": "Approve" }),
            json!({ "id": "no", "component": "Button", "child": "not", "action": { "event": { "name": "no" } } }),
            json!({ "id": "not", "component": "Text", "text": "Skip" }),
        ],
        json!({ "on": true, "off": false, "size": ["s"], "chip": ["b"] }),
    )
}

struct Controls;

impl Controls {
    fn column(&self, dark: bool, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let l = Look::of_side(&crate::theme::Held::theme(cx), dark);
        let tag = if dark { "dark" } else { "light" };
        let host = Host::entity(cx);
        let mut drawn = vec![];
        for (name, messages) in [("slider", slider()), ("inputs", inputs())] {
            let key = format!("controls/{tag}-{name}");
            let s = host.update(cx, |h, _| h.surface(&key).unwrap_or_else(|| h.hold(&key, &messages)));
            let ctx = Ctx::new(&key, s, l);
            drawn.push(render::surface(&ctx, window, cx));
        }
        let mut drawn = drawn.into_iter();
        let cell = || div().w(px(CELL)).flex().items_center();
        div()
            .w(px(COLUMN))
            .h_full()
            .bg(l.bg)
            .text_color(l.ink)
            .font_family(SANS)
            .p(px(16.))
            .flex()
            .flex_col()
            .child(
                div()
                    .h(px(ROW))
                    .flex()
                    .items_center()
                    .child(cell().child(kit::button(format!("{tag}-key"), Btn::Key, true, &l).child("Undo")))
                    .child(cell().child(kit::button(format!("{tag}-send"), Btn::Go, true, &l).child("Send").child(kit::keys("Send", &l).pt(px(1.)).text_color(l.white).opacity(0.7))))
                    .child(cell().child(kit::button(format!("{tag}-stop"), Btn::Danger, true, &l).child("Stop")))
                    .child(cell().child(kit::button(format!("{tag}-off"), Btn::Go, false, &l).child("Send"))),
            )
            .child(div().h(px(ROW)).flex().items_center().child(kit::segmented(format!("{tag}-seg"), "Updates", &[("auto", "Automatic"), ("manual", "Manual")], "auto", &l, |_, _, _| {}, window, cx)))
            .child(div().h(px(ROW)).flex().flex_col().justify_center().children(drawn.next()))
            .children(drawn.next())
    }
}

impl Render for Controls {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        div().size_full().flex().child(self.column(false, window, cx)).child(self.column(true, window, cx))
    }
}

pub fn shot(cx: &mut App) {
    let Ok(dir) = std::env::var("SWITCH_GPUI_SHOT") else { return };
    if !std::env::var("SWITCH_GPUI_PAGES").unwrap_or_default().split(',').any(|p| p == "controls") {
        return;
    }
    let bounds = Bounds::centered(None, size(px(2. * COLUMN), px(470.)), cx);
    let opening = cx.open_window(WindowOptions { window_bounds: Some(WindowBounds::Windowed(bounds)), ..Default::default() }, |_, cx| cx.new(|_| Controls));
    let _ = std::fs::create_dir_all(&dir);
    cx.spawn(async move |cx| {
        let Ok(window) = opening.await else { return };
        let _ = cx.update_window(window.into(), |_, window, cx| {
            cx.activate(true);
            window.activate_window();
        });
        cx.background_executor().timer(Duration::from_millis(2500)).await;
        let save = |cx: &mut gpui::AsyncApp, n: &str| {
            let _ = cx.update_window(window.into(), |_, window, _| window.refresh());
            if let Ok(Ok(img)) = cx.update_window(window.into(), |_, window, _| window.render_to_image()) {
                let path = format!("{dir}/controls-{n}.png");
                let _ = img.save(&path);
                eprintln!("shot: {path}");
            }
        };
        // The pointer moved there, a frame drawn, then pressed or let go there, as a hand does.
        let send = |cx: &mut gpui::AsyncApp, event: gpui::PlatformInput| {
            let _ = cx.update_window(window.into(), |_, window, cx| {
                window.dispatch_event(event, cx);
                window.refresh();
            });
        };
        let at = |x: f32, y: f32| point(px(x), px(y));
        // `$SWITCH_GPUI_HOLD`: one control held (`key-light`, `send-dark`, `slider-light`...) or the go
        // key under the pointer (`hover-light`), as the run's first input: a window that isn't on a
        // screen draws no frame of its own, so a second press would land on the first one's hitboxes.
        let y0 = 16. + ROW / 2.;
        let hold = std::env::var("SWITCH_GPUI_HOLD").unwrap_or_default();
        let (name, side) = hold.split_once('-').unwrap_or(("", ""));
        let dx = if side == "dark" { COLUMN } else { 0. };
        let target = match name {
            "key" => Some((16. + 14., y0)),
            "send" | "hover" => Some((16. + CELL + 14., y0)),
            "slider" => Some((16. + 260., 16. + 2. * ROW + ROW / 2.)),
            _ => None,
        };
        match target {
            None => save(cx, "rest"),
            Some((x, y)) => {
                let position = at(x + dx, y);
                send(cx, gpui::PlatformInput::MouseMove(gpui::MouseMoveEvent { position, pressed_button: None, modifiers: Default::default() }));
                cx.background_executor().timer(Duration::from_millis(300)).await;
                if name != "hover" {
                    send(cx, gpui::PlatformInput::MouseDown(gpui::MouseDownEvent { button: gpui::MouseButton::Left, position, modifiers: Default::default(), click_count: 1, first_mouse: false }));
                    cx.background_executor().timer(Duration::from_millis(400)).await;
                }
                save(cx, &hold);
            }
        }
        let _ = cx.update(|cx| cx.quit());
    })
    .detach();
}
