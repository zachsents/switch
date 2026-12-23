//! The house's lines: a label and its value, a red triangle before one worth a look; one that ticks off;
//! and one to write in, Enter sending what's written.

use std::rc::Rc;

use gpui::{AnyElement, App, Entity, InteractiveElement, IntoElement, KeyDownEvent, ParentElement, StatefulInteractiveElement, Styled, Window, div, prelude::*, px};

use switch_ui::look::{Look, u};
use crate::widgets::at::At;
use crate::widgets::house::{data, warn};

fn line_base() -> gpui::Div {
    div().flex().h(u(24.)).items_center().gap(u(10.)).px(u(8.)).text_size(u(13.)).line_height(u(16.))
}

pub fn pair(label: String, value: String, alert: bool, l: &Look) -> AnyElement {
    div()
        .flex()
        .flex_wrap()
        .min_h(u(24.))
        .items_center()
        .gap_x(u(10.))
        .px(u(8.))
        .py(u(6.))
        .text_size(u(13.))
        .line_height(u(16.))
        .text_color(l.ink)
        .when(alert, |d| d.child(warn(px(14.), l)))
        .child(div().min_w_0().truncate().child(label))
        .when(!value.is_empty(), |d| d.child(div().ml_auto().max_w_full().text_size(u(11.)).line_height(u(14.)).text_color(l.ink3).child(value)))
        .into_any_element()
}

/// The line, its ring pressed by `press`.
pub fn ticked(label: String, detail: String, done: bool, pending: bool, press: impl Fn(&mut Window, &mut App) + 'static, here: &At) -> AnyElement {
    let l = here.look;
    // A key (Base UI's Button): Tab, Space and Enter, its focus ring; off while its call is out.
    let ring = div()
        .id(here.id("ring"))
        .role(gpui::Role::Button)
        .aria_label(if done { "Not done" } else { "Done" })
        .flex_none()
        .size(px(14.))
        .rounded_full()
        .border(px(1.5))
        .map(|d| if done { d.border_color(l.ink3).bg(l.ink3) } else { d.border_color(l.ink2).hover(switch_ui::kit::lit(&l)) })
        .when(pending, |d| d.opacity(0.4))
        .when(!pending, |d| switch_ui::kit::focusable(d, &l).on_click(move |_, window, cx| press(window, cx)));
    line_base()
        .border_b(px(l.w2))
        .border_color(l.line2)
        .child(ring)
        .child(div().flex_1().min_w_0().truncate().text_color(if done { l.ink3 } else { l.ink }).child(label))
        .when(!detail.is_empty(), |d| d.child(data(detail, &l)))
        .into_any_element()
}

pub fn entry_options(placeholder: &str, off: bool) -> ui_sdk::components::input::InputOptions {
    ui_sdk::components::input::InputOptions::default().placeholder(placeholder.to_string()).disabled(off).field_style(switch_ui::kit::field_style())
}

/// The line, Enter calling `submit`.
pub fn written(input: &Entity<ui_sdk::components::input::Input>, placeholder: String, pending: bool, error: Option<String>, submit: Rc<dyn Fn(&mut Window, &mut App)>, l: &Look, cx: &App) -> AnyElement {
    use ui_sdk::components::input::Input;
    div()
        .flex()
        .h(u(24.))
        .items_center()
        .gap(u(10.))
        .pr(u(8.))
        .on_key_down(move |e: &KeyDownEvent, window, cx| {
            // A form's Enter: not with Control or Command, nor while an input method composes.
            let m = e.keystroke.modifiers;
            if e.keystroke.key == "enter" && !m.control && !m.platform && !ui_sdk::kernel::events::is_composing(window, cx) && !pending {
                submit(window, cx);
            }
        })
        .child(Input::root(input, cx).text_color(l.ink).aria_label(placeholder).h_full().flex_1().min_w_0().pl(u(8.)).text_size(u(13.)).when(pending, |d| d.opacity(0.4)))
        .children(error.map(|e| div().min_w_0().flex_shrink(1.).truncate().text_size(u(12.)).text_color(l.red).child(e)))
        .into_any_element()
}
