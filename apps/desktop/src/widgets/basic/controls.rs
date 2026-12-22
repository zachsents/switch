//! A2UI's controls as the house's fields (the desktop's `widgets/basic/`): TextField
//! (`text-field.tsx`), CheckBox (`check-box.tsx`), ChoicePicker (`choice-picker.tsx`), Slider
//! (`slider.tsx`, `track.tsx`) and DateTimeInput (`date-time-input.tsx`). Each is a line with its
//! label in ink2 and a line-2 under the cell, the whole cell the field's; what's typed or chosen
//! goes to the data model as it changes (two-way binding, `held.ts`), and what its checks find
//! wrong shows under it.

use std::cell::RefCell;
use std::rc::Rc;

use gpui::{
    AnyElement, App, Bounds, Context, Entity, InteractiveElement, IntoElement, MouseButton, MouseDownEvent, ParentElement,
    Pixels, SharedString, StatefulInteractiveElement, Styled, Window, canvas, div, prelude::*, px, relative,
};
use serde_json::{Value, json};
use ui_sdk::components::date_input::{DateInputSegmentType, HourCycle, TextFieldAlign, TimeInput, TimeInputGranularity, TimeInputOptions};
use ui_sdk::components::date_picker::{CalendarValue, DatePicker, DatePickerContentProps, DatePickerOptions, DatePickerValue};
use ui_sdk::components::input::{Input, InputOptions, TextFieldKind, Textarea, TextareaOptions};

use switch_ui::kit::{self, Btn};
use switch_ui::look::{Look, u};
use crate::widgets::at::At;
use crate::widgets::basic::{check_mark, data, held, line2_b, problems, share};
use crate::widgets::render::Ctx;

/// A field's words, the model's shown at once when it changes, what's typed written back.
pub struct Field {
    pub one: Option<Entity<Input>>,
    pub many: Option<Entity<Textarea>>,
    seen: String,
}

impl Field {
    fn text(&self, cx: &App) -> String {
        match (&self.one, &self.many) {
            (Some(i), _) => i.read(cx).get_value().to_string(),
            (_, Some(t)) => t.read(cx).get_value().to_string(),
            _ => String::new(),
        }
    }
}

/// A field keyed to a part, kept in step with the model's value; `on_type` hears what's typed.
fn field(
    c: &Value,
    ctx: &Ctx,
    tag: &str,
    value: &str,
    kind: Option<TextFieldKind>,
    placeholder: &str,
    on_type: Rc<dyn Fn(String, &mut Window, &mut App)>,
    window: &mut Window,
    cx: &mut App,
) -> Entity<Field> {
    let (start, placeholder) = (value.to_string(), placeholder.to_string());
    let state = ctx.state(c, tag, window, cx, move |window, cx: &mut Context<Field>| {
        let f = on_type.clone();
        let (one, many) = match kind {
            Some(kind) => {
                let opts = InputOptions::default()
                    .default_value(start.clone())
                    .placeholder(placeholder.clone())
                    .kind(kind)
                    .field_style(kit::field_style())
                    .on_value_change(move |v, _, window, cx| f(v.to_string(), window, cx));
                (Some(cx.new(|cx| Input::new(opts, window, cx))), None)
            }
            None => {
                let opts = TextareaOptions::default()
                    .default_value(start.clone())
                    .placeholder(placeholder.clone())
                    .rows(3)
                    .field_style(kit::field_style())
                    .on_value_change(move |v, _, window, cx| f(v.to_string(), window, cx));
                (None, Some(cx.new(|cx| Textarea::new(opts, window, cx))))
            }
        };
        Field { one, many, seen: start }
    });
    // Whatever the model holds next shows at once.
    let (seen, now) = {
        let s = state.read(cx);
        (s.seen.clone(), s.text(cx))
    };
    if seen != value {
        if now != value {
            let s = state.read(cx);
            let v = value.to_string();
            if let Some(i) = s.one.clone() {
                i.update(cx, |i, cx| i.set_value(v, Default::default(), window, cx));
            } else if let Some(t) = s.many.clone() {
                t.update(cx, |t, cx| t.set_value(v, Default::default(), window, cx));
            }
        }
        state.update(cx, |s, _| s.seen = value.to_string());
    }
    state
}

fn field_part(f: &Entity<Field>, label: &str, l: &Look, cx: &App) -> AnyElement {
    let s = f.read(cx);
    let label = SharedString::from(label.to_string());
    match (&s.one, &s.many) {
        (Some(i), _) => Input::root(i, cx).text_color(l.ink).when(!label.is_empty(), |d| d.aria_label(label.clone())).flex_1().min_w_0().h(u(24.)).text_size(u(13.)).line_height(u(16.)).into_any_element(),
        (_, Some(t)) => Textarea::root(t, cx).text_color(l.ink).when(!label.is_empty(), |d| d.aria_label(label.clone())).w_full().min_w_0().text_size(u(13.)).line_height(u(16.)).into_any_element(),
        _ => div().into_any_element(),
    }
}

/// The words of a value a field takes: a figure or a flag as written.
fn words(v: &Value) -> String {
    crate::a2ui::words_of(v)
}

pub fn text_field(c: &Value, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = ctx.look;
    let value = words(&ctx.scope.prop(c, "value"));
    let label = ctx.scope.words(c, "label");
    let placeholder = ctx.scope.words(c, "placeholder");
    let variant = ctx.scope.text(c, "variant");
    let long = variant == "longText";
    let kind = match variant.as_str() {
        "number" => Some(TextFieldKind::Number),
        "obscured" => Some(TextFieldKind::Password),
        "longText" => None,
        _ => Some(TextFieldKind::Text),
    };
    let writer = ctx.writer(c, "value").map(Rc::new);
    let on_type: Rc<dyn Fn(String, &mut Window, &mut App)> = Rc::new(move |v, _, cx| {
        if let Some(w) = &writer {
            w(Value::String(v), cx);
        }
    });
    let f = field(c, ctx, "text", &value, kind, &placeholder, on_type, window, cx);
    let focus = f.clone();
    let part = field_part(&f, &label, &ctx.look, cx);
    let line = div()
        .id(ctx.id(c, "line"))
        .flex()
        .px(u(8.))
        .text_size(u(13.))
        .line_height(u(16.))
        .cursor_text()
        .on_click(move |_, window, cx| {
            let s = focus.read(cx);
            if let Some(i) = s.one.clone() {
                i.update(cx, |i, cx| i.focus(window, cx));
            } else if let Some(t) = s.many.clone() {
                t.update(cx, |t, cx| t.focus(window, cx));
            }
        })
        .map(|d| if long { d.flex_col().pb(u(4.)) } else { d.min_h(u(24.)).items_center().gap(u(10.)) })
        .when(!label.is_empty(), |d| d.child(div().flex_none().text_color(l.ink2).when(long, |d| d.flex().h(u(24.)).items_center()).child(label)))
        .child(part);
    share(line2_b(div().flex().flex_col(), &l), c, ctx).child(line).children(problems(c, ctx)).into_any_element()
}

/// A box to tick, a small raised key on its ledge; ticked, it's down and solid ink with a check;
/// lit under the pointer while it isn't.
pub fn tick_box(id: gpui::ElementId, on: bool, l: &Look) -> gpui::Stateful<gpui::Div> {
    box_of(id, on, l).when(on, |d| d.child(check_mark(l.bg)))
}

/// The tick box's face, whatever is in it.
pub fn box_of(id: gpui::ElementId, on: bool, l: &Look) -> gpui::Stateful<gpui::Div> {
    box_face(kit::focusable(div().id(id), l).rounded(u(4.)), on, l)
}

/// A round box to choose, the same key round; chosen, down and solid ink with a dot.
pub fn ring_box(id: gpui::ElementId, on: bool, l: &Look) -> gpui::Stateful<gpui::Div> {
    let l = *l;
    box_face(div().id(id).focus_visible(move |s| s.shadow(kit::ring(&l))).rounded_full(), on, &l).when(on, |d| d.child(div().size(px(5.)).rounded_full().bg(l.bg)))
}

/// A box's key: raised on its ledge while empty, down in ink while on.
fn box_face(d: gpui::Stateful<gpui::Div>, on: bool, l: &Look) -> gpui::Stateful<gpui::Div> {
    let lit_face = gpui::linear_gradient(180., gpui::linear_color_stop(l.key_lit_top, 0.), gpui::linear_color_stop(l.key_lit_bottom, 1.));
    // On, it's down in its seat: ink shaded from its top, the face's light along its foot.
    let ink_face = gpui::linear_gradient(180., gpui::linear_color_stop(l.ink.blend(l.bg.opacity(0.28)), 0.), gpui::linear_color_stop(l.ink, 0.7));
    let seat = |color: gpui::Hsla, y: f32, blur: f32, inset: bool| gpui::BoxShadow { color, offset: gpui::point(px(0.), px(y)), blur_radius: px(blur), spread_radius: px(0.), inset };
    let down = vec![seat(gpui::black().opacity(if l.dark { 0.55 } else { 0.5 }), 1., 1.5, true), seat(l.key_light, 1., 0., false)];
    d.flex()
        .flex_none()
        .size(px(14.))
        .items_center()
        .justify_center()
        .border_1()
        .map(|d| if on { d.border_color(l.ink).bg(ink_face).shadow(down) } else { d.border_color(l.key_border).bg(switch_ui::kit::key_fill(l)).shadow(switch_ui::kit::raised(l)).hover(move |s| s.bg(lit_face)) })
}

pub fn check_box(c: &Value, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = ctx.look;
    let (on, set) = held(c, ctx, "value", Value::Bool(ctx.flag_of(c, "value")), window, cx);
    let on = on.as_bool() == Some(true);
    let label = ctx.scope.words(c, "label");
    let flip = set.clone();
    // Base UI's Checkbox: the box a checkbox, Tab and Space; the whole line ticks it.
    let tick = tick_box(ctx.id(c, "tick"), on, &l)
        .role(gpui::Role::CheckBox)
        .aria_label(label.clone())
        .aria_toggled(if on { gpui::Toggled::True } else { gpui::Toggled::False })
        .on_click(move |_, _, cx| {
            cx.stop_propagation();
            flip(Value::Bool(!on), cx)
        });
    let line = div()
        .id(ctx.id(c, "box"))
        .flex()
        .min_h(u(24.))
        .items_center()
        .gap(u(10.))
        .px(u(8.))
        .text_size(u(13.))
        .line_height(u(16.))
        .text_color(l.ink)
        .hover(kit::lit(&l))
        .on_click(move |_, _, cx| set(Value::Bool(!on), cx))
        .child(tick)
        .child(div().flex_1().min_w_0().child(label));
    share(line2_b(div().flex().flex_col(), &l), c, ctx).child(line).children(problems(c, ctx)).into_any_element()
}

/// What's chosen, as A2UI's own reads it: a list of values, or one.
fn chosen_of(v: &Value) -> Vec<String> {
    match v {
        Value::Array(a) => a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect(),
        Value::String(s) => vec![s.clone()],
        _ => vec![],
    }
}

pub fn choice_picker(c: &Value, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = ctx.look;
    let (chosen, set) = held(c, ctx, "value", ctx.scope.prop(c, "value"), window, cx);
    let chosen = chosen_of(&chosen);
    let several = ctx.scope.text(c, "variant") == "multipleSelection";
    let filterable = ctx.scope.flag(c, "filterable");
    let find = filterable.then(|| {
        let none: Rc<dyn Fn(String, &mut Window, &mut App)> = Rc::new(|_, _, _| {});
        field(c, ctx, "find", "", Some(TextFieldKind::Text), "Find…", none, window, cx)
    });
    let needle = find.as_ref().map(|f| f.read(cx).text(cx).to_lowercase()).unwrap_or_default();
    // Its options as written, or bound to a list in the data.
    let options = ctx.scope.prop(c, "options");
    let options: Vec<(String, String)> = options
        .as_array()
        .into_iter()
        .flatten()
        .map(|o| (crate::a2ui::words_of(o.get("value").unwrap_or(&Value::Null)), words(&ctx.scope.resolve(o.get("label").unwrap_or(&Value::Null)))))
        .filter(|(_, label)| !filterable || label.to_lowercase().contains(&needle))
        .collect();
    let choose = {
        let chosen = chosen.clone();
        Rc::new(move |value: String, cx: &mut App| {
            let next: Vec<String> = if !several {
                vec![value]
            } else if chosen.contains(&value) {
                chosen.iter().filter(|v| **v != value).cloned().collect()
            } else {
                chosen.iter().cloned().chain(std::iter::once(value)).collect()
            };
            set(json!(next), cx);
        })
    };
    let label = ctx.scope.words(c, "label");
    let option_line = |d: gpui::Stateful<gpui::Div>| {
        d.flex().h(u(24.)).items_center().gap(u(10.)).px(u(8.)).text_size(u(13.)).line_height(u(16.)).text_color(l.ink).border_b(px(l.w2)).border_color(l.line2).hover(kit::lit(&l))
    };
    let choices: Vec<AnyElement> = if ctx.scope.text(c, "displayStyle") == "chips" {
        // Base UI's Toggle: a key pressed in while chosen.
        vec![line2_b(div().flex().flex_wrap().gap(u(6.)).px(u(8.)).py(u(4.)), &l)
            .children(options.iter().map(|(v, label)| {
                let on = chosen.contains(v);
                let (choose, v) = (choose.clone(), v.clone());
                // Chosen, it's built bare (a key's face would light it under the pointer) and inked.
                kit::button(ctx.id(c, &format!("chip:{v}")), if on { Btn::Bare } else { Btn::Key }, true, &l)
                    .role(gpui::Role::Button)
                    .aria_label(label.clone())
                    .aria_toggled(if on { gpui::Toggled::True } else { gpui::Toggled::False })
                    .map(|d| if on { inked(d, &l) } else { d })
                    .child(label.clone())
                    .on_click(move |_, _, cx| choose(v.clone(), cx))
            }))
            .into_any_element()]
    } else if several {
        // Base UI's Checkbox each: the box a checkbox, Tab and Space; the whole line ticks it.
        options
            .iter()
            .map(|(v, label)| {
                let on = chosen.contains(v);
                let (choose, val, flip, again) = (choose.clone(), v.clone(), choose.clone(), v.clone());
                let tick = tick_box(ctx.id(c, &format!("tick:{v}")), on, &l)
                    .role(gpui::Role::CheckBox)
                    .aria_label(label.clone())
                    .aria_toggled(if on { gpui::Toggled::True } else { gpui::Toggled::False })
                    .on_click(move |_, _, cx| {
                        cx.stop_propagation();
                        flip(again.clone(), cx)
                    });
                option_line(div().id(ctx.id(c, &format!("opt:{v}"))))
                    .on_click(move |_, _, cx| choose(val.clone(), cx))
                    .child(tick)
                    .child(div().flex_1().min_w_0().truncate().child(label.clone()))
                    .into_any_element()
            })
            .collect()
    } else {
        // Base UI's RadioGroup: one stop for Tab, the chosen one (else the first); the arrows move to
        // the next or the one before and choose it.
        let values: Vec<String> = options.iter().map(|(v, _)| v.clone()).collect();
        let focuses: Vec<gpui::FocusHandle> = values.iter().map(|v| ctx.state(c, &format!("radio:{v}"), window, cx, |_, cx| cx.focus_handle()).read(cx).clone()).collect();
        let stop = values.iter().position(|v| chosen.first() == Some(v)).unwrap_or(0);
        let (values, focuses) = (Rc::new(values), Rc::new(focuses));
        options
            .iter()
            .enumerate()
            .map(|(i, (v, label))| {
                let on = chosen.first() == Some(v);
                let (choose, val, pick, again) = (choose.clone(), v.clone(), choose.clone(), v.clone());
                let (vs, fs, step) = (values.clone(), focuses.clone(), choose.clone());
                let radio = ring_box(ctx.id(c, &format!("radio:{v}")), on, &l)
                    .role(gpui::Role::RadioButton)
                    .aria_label(label.clone())
                    .aria_toggled(if on { gpui::Toggled::True } else { gpui::Toggled::False })
                    .track_focus(&focuses[i].clone().tab_index(0).tab_stop(i == stop))
                    .on_key_down(move |e: &gpui::KeyDownEvent, window, cx| {
                        let n = vs.len();
                        let to = match e.keystroke.key.as_str() {
                            "down" | "right" => (i + 1) % n,
                            "up" | "left" => (i + n - 1) % n,
                            _ => return,
                        };
                        cx.stop_propagation();
                        step(vs[to].clone(), cx);
                        window.focus(&fs[to], cx);
                    })
                    .on_click(move |_, _, cx| {
                        cx.stop_propagation();
                        pick(again.clone(), cx)
                    });
                option_line(div().id(ctx.id(c, &format!("opt:{v}"))))
                    .on_click(move |_, _, cx| choose(val.clone(), cx))
                    .child(radio)
                    .child(div().flex_1().min_w_0().truncate().child(label.clone()))
                    .into_any_element()
            })
            .collect()
    };
    share(div().flex().flex_col(), c, ctx)
        .when(!label.is_empty(), |d| d.child(div().flex().h(u(24.)).items_center().px(u(8.)).text_size(u(13.)).text_color(l.ink2).child(label)))
        .children(find.map(|f| line2_b(div().flex().h(u(24.)).items_center().px(u(8.)), &l).child(field_part(&f, "Find", &l, cx))))
        .children(choices)
        .children(problems(c, ctx))
        .into_any_element()
}

/// A track being dragged.
/// Whether a track is being dragged, and its focus (the arrows, Page Up and Down, Home and End move it).
pub struct Drag(pub bool, pub gpui::FocusHandle);

/// A value along a line, pressed or dragged to, as old Switchboard drew a slider: a 3 px track in the
/// line color, filled in ink to the value, under a round raised knob that stays within the track.
/// Its knob takes Tab, with the focus ring, named `label` (Base UI's Slider thumb).
#[allow(clippy::too_many_arguments)]
pub fn track(id: gpui::ElementId, label: &str, drag: Entity<Drag>, focus: gpui::FocusHandle, value: f64, min: f64, max: f64, step: f64, on: bool, l: &Look, change: Rc<dyn Fn(f64, &mut App)>, cx: &App) -> AnyElement {
    let pressed = drag.read(cx).0;
    draw_track(id, label, drag, focus, value, min, max, step, on, l, change, Knob::Machined(pressed))
}

/// What rides a track: the gallery's turned dial, or the machined slide every other track takes
/// (the prototype's console slider), each pressed or not.
#[derive(Clone, Copy)]
enum Knob {
    Dial(bool),
    Machined(bool),
}

/// The machined slide's size, its picture's (`SliderThumb`, shared with the iPhone).
pub const SLIDE: (f32, f32) = (21., 18.);

/// The machined track: a dark slot cut in the face, a ruler over it (a tick every twentieth, a long
/// one every quarter), no fill; the slide says where.
fn machined_line(dark: bool) -> gpui::Div {
    let half = SLIDE.0 / 2.;
    let ticks = (0..=20).map(move |i| {
        let f = i as f32 / 20.;
        let long = i % 5 == 0;
        div().absolute().left(relative(f)).ml(px(-f)).bottom(px(6.5)).w(px(1.)).h(px(if long { 4. } else { 2. })).bg(gpui::rgba(if dark { 0xa0a4a8a0 } else { 0x5a5f63a0 }))
    });
    div()
        .relative()
        .w_full()
        .h(px(5.))
        .child(div().absolute().left(px(half)).right(px(half)).bottom_0().h_0().children(ticks))
        .child(div().absolute().size_full().rounded_full().bg(SLOT).shadow(slot_shadows(dark)).when(dark, |d| d.border_1().border_color(gpui::white().opacity(0.16))))
}

/// The slot's dark face.
pub const SLOT: gpui::Rgba = gpui::Rgba { r: 0.098, g: 0.11, b: 0.118, a: 1. };

/// The slot cut in the face: shade along its top inside, the face's light under it.
pub fn slot_shadows(dark: bool) -> Vec<gpui::BoxShadow> {
    let lip = gpui::rgba(if dark { 0xffffff4c } else { 0xffffffff });
    let shade = |color: gpui::Hsla, y: f32, blur: f32, inset: bool| gpui::BoxShadow { color, offset: gpui::point(px(0.), px(y)), blur_radius: px(blur), spread_radius: px(0.), inset };
    vec![shade(gpui::black(), 1.5, 2., true), shade(lip.into(), 1., 0., false), shade(gpui::rgba(if dark { 0x000000aa } else { 0x888d8f80 }).into(), -1., 0., false)]
}

/// The machined slide: brushed metal with its index line, standing on its ledge; held, it's down a
/// point on the slot.
pub fn slide(pressed: bool) -> gpui::Div {
    static FACE: std::sync::OnceLock<std::sync::Arc<gpui::Image>> = std::sync::OnceLock::new();
    let image = FACE.get_or_init(|| {
        let png = include_bytes!("../../../../iphone/Switchboard/Assets.xcassets/SliderThumb.imageset/thumb@3x.png");
        std::sync::Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Png, png.to_vec()))
    });
    let shade = |x, y, blur, rgba| gpui::BoxShadow { color: gpui::rgba(rgba).into(), offset: gpui::point(px(x), px(y)), blur_radius: px(blur), spread_radius: px(0.), inset: false };
    let shadows = if pressed { vec![shade(0., 1., 0., 0x333333ff), shade(0., 1.5, 2., 0x00000088)] } else { vec![shade(0., 1., 0., 0x55595bff), shade(0., 2., 0., 0x232325ff), shade(0.5, 2.5, 3., 0x00000066)] };
    div().absolute().top(px(if pressed { 1. } else { 0. })).size_full().rounded(px(3.5)).shadow(shadows).child(gpui::img(image.clone()).size_full())
}

/// The gallery alone gets the dial. Keep the regular track's mapping, keys and accessibility.
#[allow(clippy::too_many_arguments)]
pub fn gallery_track(id: gpui::ElementId, drag: Entity<Drag>, focus: gpui::FocusHandle, at: usize, n: usize, l: &Look, change: Rc<dyn Fn(f64, &mut App)>, cx: &App) -> AnyElement {
    let pressed = drag.read(cx).0;
    draw_track(id, "Place", drag, focus, at as f64, 0., (n - 1) as f64, 1., n > 1, l, change, Knob::Dial(pressed))
}

fn gallery_line(frac: f32, dark: bool) -> gpui::Div {
    let color = |day, night| gpui::rgb(if dark { night } else { day });
    let ticks = (0..=8).map(move |i| {
        let f = i as f32 / 8.;
        div().absolute().left(relative(f)).ml(px(-f)).top(px(-11.)).w(px(1.)).h(px(4.)).bg(gpui::rgba(if dark { 0x888888b8 } else { 0x85888cb8 }))
    });
    div().relative().w_full().h(px(2.5)).children(ticks)
        .child(div().absolute().top(px(1.)).size_full().rounded_full().bg(gpui::rgba(if dark { 0xffffff35 } else { 0xffffffff })))
        .child(div().absolute().size_full().rounded_full().bg(color(0xc5c7c7, 0x434343)))
        .child(div().absolute().h_full().w(relative(frac)).rounded_full().bg(color(0x52585a, 0xbbbbbb)))
        .child(div().absolute().w_full().h(px(1.)).rounded_full().bg(gpui::rgba(0x00000055)))
}

fn dial(pressed: bool) -> gpui::Div {
    static FACE: std::sync::OnceLock<std::sync::Arc<gpui::Image>> = std::sync::OnceLock::new();
    let image = FACE.get_or_init(|| {
        let png = include_bytes!("../../../../iphone/Switchboard/Assets.xcassets/GalleryDial.imageset/dial@3x.png");
        std::sync::Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Png, png.to_vec()))
    });
    let shade = |x, y, blur, rgba| gpui::BoxShadow {
        color: gpui::rgba(rgba).into(), offset: gpui::point(px(x), px(y)), blur_radius: px(blur), spread_radius: px(0.), inset: false,
    };
    let shadows = if pressed { vec![shade(0., 1., 2., 0x00000055)] } else {
        vec![shade(0.5, 2., 4., 0x00000033), shade(0., 2., 2., 0x00000044), shade(0., 1., 0., 0x83888aff)]
    };
    div().absolute().top(px(if pressed { 0.8 } else { 0. })).size_full().rounded_full().shadow(shadows).child(gpui::img(image.clone()).size_full())
}

#[allow(clippy::too_many_arguments)]
fn draw_track(id: gpui::ElementId, label: &str, drag: Entity<Drag>, focus: gpui::FocusHandle, value: f64, min: f64, max: f64, step: f64, on: bool, l: &Look, change: Rc<dyn Fn(f64, &mut App)>, knob: Knob) -> AnyElement {
    let gallery = match knob {
        Knob::Dial(p) => Some(p),
        Knob::Machined(_) => None,
    };
    // Half the knob's travel inset at each end: the dial's 7, the slide's half width.
    let half = if gallery.is_some() { 7. } else { SLIDE.0 / 2. };
    // The keys Base UI's slider takes: a step each way, ten with Shift or Page Up and Down, the
    // ends with Home and End.
    let keys = {
        let change = change.clone();
        move |e: &gpui::KeyDownEvent, _: &mut Window, cx: &mut App| {
            // Base UI's slider: a step, and its large step (10) with Shift or Page Up and Down.
            let unit = if step > 0. { step } else { (max - min) / 100. };
            let big = 10.;
            let shift = e.keystroke.modifiers.shift;
            // From where it is, on a step from its least (Base UI's roundValueToStep).
            let at = if step > 0. { min + ((value - min) / step).round() * step } else { value };
            let to = match e.keystroke.key.as_str() {
                "right" | "up" => at + if shift { big } else { unit },
                "left" | "down" => at - if shift { big } else { unit },
                "pageup" => at + big,
                "pagedown" => at - big,
                "home" => min,
                "end" => max,
                _ => return,
            };
            cx.stop_propagation();
            change(to.clamp(min, max), cx);
        }
    };
    let frac = if max > min { ((value - min) / (max - min)).clamp(0., 1.) } else { 0. } as f32;
    let at = move |x: Pixels, b: Bounds<Pixels>| {
        let w = f32::from(b.size.width) - 2. * half;
        let f = if w > 0. { ((f32::from(x - b.origin.x) - half) / w).clamp(0., 1.) } else { 0. } as f64;
        let v = min + f * (max - min);
        let v = if step > 0. { min + ((v - min) / step).round() * step } else { v };
        v.clamp(min, max)
    };
    div()
        .relative()
        .flex_1()
        .min_w_0()
        .h(u(24.))
        .flex()
        .items_center()
        .when(!on, |d| d.opacity(0.4))
        .child(if gallery.is_some() {
            gallery_line(frac, l.dark)
        } else {
            machined_line(l.dark)
        })
        .child({
            let lk = *l;
            div()
                .id(id)
                .role(gpui::Role::Slider)
                .aria_label(SharedString::from(label.to_string()))
                .aria_numeric_value(value)
                .aria_min_numeric_value(min)
                .aria_max_numeric_value(max)
                .aria_numeric_value_step(step)
                .absolute()
                .left(relative(frac))
                .rounded_full()
                .map(|d| match gallery {
                    Some(pressed) => d.ml(px(-14. * frac - 3.)).size(px(20.)).child(dial(pressed)),
                    None => d.ml(px(-SLIDE.0 * frac)).w(px(SLIDE.0)).h(px(SLIDE.1)).rounded(px(3.5)).child(slide(matches!(knob, Knob::Machined(true)))),
                })
                .when(on, |d| d.track_focus(&focus.clone().tab_index(0).tab_stop(true)).focus_visible(move |s| s.shadow(kit::outer_ring(&lk))).on_key_down(keys))
                // VoiceOver's: a step up or down, or a value set.
                .when(on, |d| {
                    let (up, down, set) = (change.clone(), change.clone(), change.clone());
                    let unit = if step > 0. { step } else { (max - min) / 100. };
                    d.on_a11y_action(gpui::AccessibleAction::Increment, move |_, _, cx| up((value + unit).clamp(min, max), cx))
                        .on_a11y_action(gpui::AccessibleAction::Decrement, move |_, _, cx| down((value - unit).clamp(min, max), cx))
                        .on_a11y_action(gpui::AccessibleAction::SetValue, move |data, _, cx| {
                            let to = match data {
                                Some(gpui::accesskit::ActionData::NumericValue(v)) => Some(*v),
                                Some(gpui::accesskit::ActionData::Value(v)) => v.trim().parse().ok(),
                                _ => None,
                            };
                            if let Some(v) = to {
                                set(v.clamp(min, max), cx);
                            }
                        })
                })
        })
        .when(on, |d| {
            d.child(
                canvas(
                    |b, _, _| b,
                    move |b, _, window, cx| {
                        let (d1, d2, d3) = (drag.clone(), drag.clone(), drag.clone());
                        let knob = focus.clone();
                        let (c1, c2) = (change.clone(), change.clone());
                        window.on_mouse_event(move |e: &MouseDownEvent, phase, window, cx| {
                            if phase.bubble() && e.button == MouseButton::Left && b.contains(&e.position) {
                                // A press on the track puts focus on its knob, as Base UI's does.
                                window.focus(&knob, cx);
                                d1.update(cx, |d, _| d.0 = true);
                                c1(at(e.position.x, b), cx);
                                window.refresh();
                            }
                        });
                        if d2.read(cx).0 {
                            switch_ui::kit::hold(
                                window,
                                cx,
                                move |e, _, cx| c2(at(e.position.x, b), cx),
                                move |window, cx| {
                                    d3.update(cx, |d, _| d.0 = false);
                                    window.refresh();
                                },
                            );
                        }
                    },
                )
                .absolute()
                .top_0()
                .left_0()
                .size_full(),
            )
        })
        .into_any_element()
}

/// A figure in its parts: what's said before its number ("$"), the number, and what's after it. Words with no
/// number are all before it.
fn dialed(shown: &str) -> (&str, &str, &str) {
    let numeric = |ch: char| ch.is_ascii_digit() || matches!(ch, '.' | ',' | '-' | '\u{2212}');
    let digit = shown.find(|ch: char| ch.is_ascii_digit()).unwrap_or(shown.len());
    let from = if digit < shown.len() { shown[..digit].trim_end_matches(numeric).len() } else { digit };
    let (lead, rest) = shown.split_at(from);
    let (number, unit) = rest.split_at(rest.find(|ch| !numeric(ch)).unwrap_or(rest.len()));
    (lead, number, unit)
}

/// A slider's figure on a drum counter (the prototype's): its digits each on a dark wheel, as
/// many as its largest has (leading noughts), what's before it and its unit after it in print.
fn drum(shown: &str, widest: &str, l: &Look) -> AnyElement {
    let ((lead, number, unit), (_, most, _)) = (dialed(shown), dialed(widest));
    let pad = if number.is_empty() || number.contains([',', '-', '\u{2212}']) { 0 } else { most.chars().count().saturating_sub(number.chars().count()) };
    let wheels: String = "0".repeat(pad) + number;
    let wheel = |ch: char| {
        let narrow = !ch.is_ascii_digit();
        div()
            .relative()
            .flex_none()
            .w(px(if narrow { 5. } else { 10. }))
            .h_full()
            .child(div().absolute().top_0().left_0().w_full().h(relative(0.5)).bg(gpui::linear_gradient(180., gpui::linear_color_stop(gpui::rgb(0x0a0c0e), 0.), gpui::linear_color_stop(gpui::rgb(0x34383a), 0.75))))
            .child(div().absolute().bottom_0().left_0().w_full().h(relative(0.5)).border_t_1().border_color(gpui::rgb(0x0f1011)).bg(gpui::linear_gradient(180., gpui::linear_color_stop(gpui::rgb(0x25272a), 0.), gpui::linear_color_stop(gpui::rgb(0x0b0d0f), 1.))))
            .child(div().absolute().size_full().flex().items_center().justify_center().text_size(u(12.)).line_height(u(16.)).font_weight(gpui::FontWeight::SEMIBOLD).text_color(gpui::white()).child(ch.to_string()))
    };
    let lip = gpui::rgba(if l.dark { 0xffffff38 } else { 0xffffffff });
    let shade = |color: gpui::Hsla, y: f32| gpui::BoxShadow { color, offset: gpui::point(px(0.), px(y)), blur_radius: px(0.), spread_radius: px(0.), inset: false };
    div()
        .flex()
        .items_center()
        .gap(u(3.))
        .when(!lead.trim().is_empty(), |d| d.child(data(lead.trim().to_string(), l)))
        .when(!wheels.is_empty(), |d| d.child(
            div()
                .flex()
                .flex_none()
                .h(u(18.))
                .gap(px(1.))
                .overflow_hidden()
                .rounded(px(3.))
                .border_1()
                .border_color(if l.dark { gpui::white().opacity(0.16) } else { gpui::rgb(0x18191b).into() })
                .bg(gpui::rgb(0x08090a))
                .shadow(vec![shade(lip.into(), 1.), shade(gpui::rgba(if l.dark { 0x000000aa } else { 0x888d8f80 }).into(), -1.)])
                .children(wheels.chars().map(wheel)),
        ))
        .when(!unit.trim().is_empty(), |d| d.child(data(unit.trim().to_string(), l)))
        .into_any_element()
}

/// A figure as the slider shows it: to its step's places (1.5 for halves), else whole when whole and
/// to a tenth when not, grouped; a unit after it (none between it and a sign: 6°, 40%).
fn figure(v: f64, step: Option<f64>, unit: &str) -> String {
    let places = match step {
        Some(s) => (0..4).find(|p| ((s * 10f64.powi(*p)).round() - s * 10f64.powi(*p)).abs() < 1e-6).unwrap_or(4),
        None => if v.fract() == 0. { 0 } else { 1 },
    };
    let n = crate::a2ui::expr::format_number(v, Some(places as usize), true);
    match unit.chars().next() {
        None => n,
        Some(c) if c.is_alphanumeric() => format!("{n} {unit}"),
        Some(_) => format!("{n}{unit}"),
    }
}

pub fn slider(c: &Value, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = ctx.look;
    let min = ctx.scope.number(c, "min").unwrap_or(0.);
    let max = ctx.scope.number(c, "max").unwrap_or(min).max(min);
    let within = ctx.scope.prop(c, "value").as_f64().map(|v| v.clamp(min, max)).unwrap_or(min);
    let (value, set) = held(c, ctx, "value", json!(within), window, cx);
    let value = value.as_f64().unwrap_or(within);
    let label = ctx.scope.words(c, "label");
    let divisions = ctx.scope.number(c, "steps").filter(|s| *s > 0. && max > min);
    let step = divisions.map(|d| (max - min) / d).unwrap_or(1.);
    let drag = ctx.state(c, "drag", window, cx, |_, cx| Drag(false, cx.focus_handle()));
    let focus = drag.read(cx).1.clone();
    // A whole value is written as one ("2", not "2.0"), as JavaScript writes a number.
    // On its step exactly: 1.5, not 1.5000000000000002.
    let change: Rc<dyn Fn(f64, &mut App)> = Rc::new(move |v, cx| {
        let v = (v * 1e9).round() / 1e9;
        set(if v.fract() == 0. && v.abs() < 9e15 { json!(v as i64) } else { json!(v) }, cx)
    });
    let unit = ctx.scope.words(c, "unit");
    let places = divisions.map(|_| step);
    let line = slid(&label, &figure(value, places, &unit), &figure(max, places, &unit), track(ctx.id(c, "thumb"), if label.is_empty() { "Value" } else { &label }, drag, focus, value, min, max, step, true, &l, change, cx), &l);
    share(line2_b(div().flex().flex_col(), &l), c, ctx).child(line).children(problems(c, ctx)).into_any_element()
}

/// A slider's line: its label, its track, and its figure on the drum (`widest` its largest, for the
/// drum's wheels).
pub fn slid(label: &str, figure: &str, widest: &str, track: AnyElement, l: &Look) -> gpui::Div {
    div()
        .flex()
        .h(u(24.))
        .items_center()
        .gap(u(10.))
        .px(u(8.))
        .text_size(u(13.))
        // Its label in a column of its own, so sliders one under another line up.
        .when(!label.is_empty(), |d| d.child(div().flex_none().min_w(u(64.)).text_color(l.ink2).child(label.to_string())))
        .child(track)
        // Its figure in a column of its own too, so the tracks end together.
        .when(!figure.is_empty(), |d| d.child(div().flex_none().min_w(u(56.)).flex().justify_end().child(drum(figure, widest, l))))
}

/// A value's date or time as its field takes one: no zone, no seconds.
fn part(value: &str, date: bool, of: Halves) -> String {
    let long = if of.seconds { 8 } else { 5 };
    if let Some((d, t)) = value.split_once('T') {
        return if date { d.chars().take(10).collect() } else { t.chars().take(long).collect() };
    }
    if date {
        if value.contains('-') { value.chars().take(10).collect() } else { String::new() }
    } else if value.contains(':') {
        value.chars().take(long).collect()
    } else {
        String::new()
    }
}

fn time_kept(value: &str) -> String {
    match value.split_once('T') {
        Some((_, t)) => t.to_string(),
        None if value.contains(':') => value.to_string(),
        None => "00:00:00".into(),
    }
}

fn date_kept(value: &str) -> String {
    match value.split_once('T') {
        Some((d, _)) => d.to_string(),
        None if value.contains('-') => value.to_string(),
        None => chrono::Local::now().format("%Y-%m-%d").to_string(),
    }
}

/// What a date and time input holds: a day, a time, or both; and how its time reads, on a 24 hour clock, to the second.
#[derive(Clone, Copy, Default)]
pub struct Halves {
    pub date: bool,
    pub time: bool,
    pub day: bool,
    pub seconds: bool,
}

/// A DateTimeInput's two halves, made once: the date picker (its words, and a calendar under them)
/// and the time's segments; and what each change is written into, the value as last drawn.
pub struct When {
    date: Option<Entity<DatePicker>>,
    time: Option<Entity<TimeInput>>,
    /// The value as last drawn, and where a change goes.
    sink: Rc<RefCell<(String, Option<Rc<dyn Fn(Value, &mut App)>>)>>,
    /// The model's value the halves were last given.
    given: Option<String>,
    /// Whether the calendar is open, and when a press opened it.
    opened: Rc<std::cell::Cell<(bool, Option<std::time::Instant>)>>,
}

/// A date (or none) as the picker holds it.
fn picked(d: &str) -> DatePickerValue {
    if d.is_empty() { CalendarValue::Empty } else { CalendarValue::single(SharedString::from(d.to_string())) }
}

/// A day in the calendar: the house's key, the chosen one held in ink, today ringed, what can't be
/// picked dimmed.
fn day(picker: &Entity<DatePicker>, date: SharedString, l: &Look, cx: &App) -> AnyElement {
    let l = *l;
    DatePicker::day(picker, date, 0, cx)
        .with(move |el, st| {
            el.when(st.selected, |el| el.bg(l.ink).text_color(l.bg))
                .when(!st.selected, |el| el.text_color(if st.disabled || st.outside { l.ink3 } else { l.ink }).hover(switch_ui::kit::lit(&l)))
                .when(st.today && !st.selected, |el| el.border_1().border_color(l.ink3))
                .when(st.unavailable, |el| el.line_through())
                .child(st.label.clone())
        })
        .size(u(28.))
        .flex()
        .items_center()
        .justify_center()
        .rounded(u(4.))
        .text_size(u(12.))
        .focus(move |s| s.border_1().border_color(l.ink))
        .into_any_element()
}

/// The calendar that floats under the date: ‹, the month, ›, then its weeks.
fn calendar(picker: &Entity<DatePicker>, l: &Look, cx: &App) -> Option<AnyElement> {
    let l = *l;
    let step = |part: ui_sdk::kernel::Part<ui_sdk::components::date_picker::CalendarStepState>, glyph: &'static str| {
        part.with(move |el, st| el.text_color(if st.disabled { l.ink3 } else { l.ink2 }))
            .h(u(22.))
            .px(u(6.))
            .flex()
            .items_center()
            .rounded(u(4.))
            .hover(switch_ui::kit::lit(&l))
            .focus(move |s| s.bg(l.hover))
            .child(glyph)
    };
    let grid = DatePicker::grid(picker, 0, cx);
    let weeks = grid.state().weeks.clone();
    let grid = grid
        .flex()
        .flex_col()
        .gap(u(2.))
        .child(DatePicker::weekdays(picker, 0, cx).flex().gap(u(2.)).children((0..7).map(|i| {
            DatePicker::weekday(picker, 0, i, cx)
                .with(|el, st| el.child(st.label.clone()))
                .w(u(28.))
                .flex()
                .justify_center()
                .text_size(u(11.))
                .text_color(l.ink3)
        })))
        .children(weeks.into_iter().enumerate().map(|(i, week)| {
            DatePicker::week(picker, 0, i, cx).flex().gap(u(2.)).children(week.into_iter().map(|cell| {
                if cell.hidden { div().size(u(28.)).into_any_element() } else { day(picker, cell.date, &l, cx) }
            }))
        }));
    let content = DatePicker::content(picker, DatePickerContentProps::default(), cx)?;
    Some(
        content
            .flex()
            .flex_col()
            .gap(u(6.))
            .p(u(8.))
            .bg(l.bg)
            .text_color(l.ink)
            .border(px(l.w1))
            .border_color(l.line1)
            .rounded(u(6.))
            .relative()
            .child(crate::webview::covering())
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(step(DatePicker::previous_part(picker, cx), "‹"))
                    .child(DatePicker::heading(picker, cx).with(|el, st| el.child(st.label.clone())).text_size(u(13.)).font_weight(gpui::FontWeight::MEDIUM))
                    .child(step(DatePicker::next_part(picker, cx), "›")),
            )
            .child(grid)
            .into_any_element(),
    )
}

/// A2UI's DateTimeInput as a field's line (`date-time-input.tsx`): its label in ink2, then a date
/// (its words in the system's form, mm/dd/yyyy, typed or picked from the calendar that floats under
/// them, with Calendar's keys) and a time (hours, minutes and AM/PM, each typed or stepped with the
/// arrows), as `<input type="date">` and `type="time"` are on a Mac. A date unless it asks for only
/// a time; an unset half in a placeholder's ink. `min` and `max` bound both. What's picked goes to
/// the data model in ISO 8601 as A2UI's own writes it: a date, a time, or both, keeping the other
/// half of what was there (today's date, midnight).
pub fn date_time(c: &Value, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let time = ctx.scope.flag(c, "enableTime");
    let date = ctx.scope.prop(c, "enableDate").as_bool().unwrap_or(!time);
    let (value, set) = held(c, ctx, "value", Value::String(ctx.scope.text(c, "value")), window, cx);
    let value = value.as_str().unwrap_or_default().to_string();
    let (min, max) = (ctx.scope.text(c, "min"), ctx.scope.text(c, "max"));
    let label = ctx.scope.words(c, "label");
    let line = when(&ctx.at(c), label, value, Halves { date, time, ..Halves::default() }, (min, max), "", Rc::new(set), window, cx);
    share(line2_b(div().flex().flex_col(), &ctx.look), c, ctx).child(line).children(problems(c, ctx)).into_any_element()
}

/// The line: `label`, then its date and its time, `set` hearing each change in ISO 8601 (a time with
/// its date to the second, alone "09:30"). `says`: its words while it holds none, instead of how a
/// date is written and an empty time.
#[allow(clippy::too_many_arguments)]
pub fn when(here: &At, label: String, value: String, of: Halves, (min, max): (String, String), says: &str, set: Rc<dyn Fn(Value, &mut App)>, window: &mut Window, cx: &mut App) -> AnyElement {
    let (l, Halves { date, time, .. }) = (here.look, of);
    let field = kit::field_style();
    let segment = move |kind: DateInputSegmentType| {
        let s = kit::field_style()
            .text_align(TextFieldAlign::Center)
            .caret_color(gpui::transparent_black())
            .selection_color(gpui::transparent_black());
        if kind == DateInputSegmentType::DayPeriod { s.width_ch(2.6) } else { s.width_ch(2.) }
    };
    let (dmin, dmax, tmin, tmax) = (part(&min, true, of), part(&max, true, of), part(&min, false, of), part(&max, false, of));
    let fields_focus = here.state("fields", window, cx, |_, cx| cx.focus_handle()).read(cx).clone();
    // Its halves are made for what it's given: a new `min` or `max`, or another half, makes them
    // again, so the bounds are always the model's.
    let state = here.state(&format!("when:{date}:{time}:{}:{}:{min}:{max}:{says}", of.day, of.seconds), window, cx, |window, cx| {
        let sink: Rc<RefCell<(String, Option<Rc<dyn Fn(Value, &mut App)>>)>> = Rc::default();
        // Whether the calendar is open, and when a press opened it; the picker, to tell it.
        let opened: Rc<std::cell::Cell<(bool, Option<std::time::Instant>)>> = Rc::new(std::cell::Cell::new((false, None)));
        let held_picker: Rc<RefCell<Option<gpui::WeakEntity<DatePicker>>>> = Rc::default();
        let date_picker = date.then(|| {
            let sink = sink.clone();
            let mut o = DatePickerOptions::default()
                .placeholder(if says.is_empty() { "mm/dd/yyyy".to_string() } else { says.to_string() })
                .on_open_change({
                    let opened = opened.clone();
                    let held_picker = held_picker.clone();
                    move |open, details, _, cx| {
                        // The press that opened it settles focus in the date's words a moment
                        // after: that isn't leaving it. Anything else closes it.
                        let (was, at) = opened.get();
                        let settling = matches!(details.reason, ui_sdk::kernel::Reason::FocusOut) && at.is_some_and(|t| t.elapsed() < std::time::Duration::from_millis(400));
                        if !*open && was && settling {
                            return;
                        }
                        opened.set((*open, None));
                        if let Some(p) = held_picker.borrow().as_ref().and_then(|w| w.upgrade()) {
                            p.update(cx, |p, cx| p.set_controlled_open(Some(*open), cx));
                        }
                    }
                })
                .field_style(field.clone())
                .on_value_change(move |v, _, _, cx| {
                    let (was, write) = sink.borrow().clone();
                    let Some(write) = write else { return };
                    // Cleared, its words are empty, written as A2UI's own writes them.
                    let d = v.as_single().map(|d| d.to_string()).unwrap_or_default();
                    write(Value::String(if time { format!("{d}T{}", time_kept(&was)) } else { d }), cx);
                });
            if !dmin.is_empty() {
                o = o.min(SharedString::from(dmin.clone()));
            }
            if !dmax.is_empty() {
                o = o.max(SharedString::from(dmax.clone()));
            }
            let made = cx.new(|cx| {
                let mut p = DatePicker::new(o, window, cx);
                p.set_controlled_open(Some(false), cx);
                p
            });
            *held_picker.borrow_mut() = Some(made.downgrade());
            made
        });
        let time_input = time.then(|| {
            let sink = sink.clone();
            let (hours, to) = (if of.day { HourCycle::H24 } else { HourCycle::H12 }, if of.seconds { TimeInputGranularity::Second } else { TimeInputGranularity::Minute });
            let mut o = TimeInputOptions::default().hour_cycle(hours).granularity(to).field_style(segment).on_value_change(move |v, _, _, cx| {
                let (was, write) = sink.borrow().clone();
                let Some(write) = write else { return };
                // Cleared, its words are empty, written as A2UI's own writes them.
                let t: String = v.as_ref().map(|t| t.chars().take(if of.seconds { 8 } else { 5 }).collect()).unwrap_or_default();
                write(Value::String(if date { format!("{}T{t}{}", date_kept(&was), if of.seconds { "" } else { ":00" }) } else { t }), cx);
            });
            if !tmin.is_empty() {
                o = o.min(SharedString::from(tmin.clone()));
            }
            if !tmax.is_empty() {
                o = o.max(SharedString::from(tmax.clone()));
            }
            cx.new(|cx| TimeInput::new(o, window, cx))
        });
        // The part draws again as either half changes (its words, its calendar opening and placed).
        if let Some(p) = &date_picker {
            cx.observe(p, |_, _, cx| cx.notify()).detach();
        }
        if let Some(t) = &time_input {
            cx.observe(t, |_, _, cx| cx.notify()).detach();
        }
        When { date: date_picker, time: time_input, sink, given: None, opened }
    });
    let (picker, clock, given) = {
        let w = state.read(cx);
        *w.sink.borrow_mut() = (value.clone(), Some(set.clone()));
        (w.date.clone(), w.time.clone(), w.given.clone())
    };
    // The model's value shows in both halves as it changes (one each half sent is already there).
    if given.as_deref() != Some(value.as_str()) {
        state.update(cx, |w, _| w.given = Some(value.clone()));
        if let Some(p) = &picker {
            let now = picked(&part(&value, true, of));
            if p.read(cx).get_value() != &now {
                p.update(cx, |p, cx| p.set_value(now, Default::default(), window, cx));
            }
        }
        if let Some(t) = &clock {
            let now = Some(part(&value, false, of)).filter(|t| !t.is_empty()).map(SharedString::from);
            let held: Option<String> = t.read(cx).get_value().map(|v| v.chars().take(if of.seconds { 8 } else { 5 }).collect());
            if held != now.as_ref().map(|s| s.to_string()) {
                t.update(cx, |t, cx| t.set_value(now, Default::default(), window, cx));
            }
        }
    }
    let mut fields: Vec<AnyElement> = vec![];
    if let Some(p) = &picker {
        let input = DatePicker::input(p, false, cx).when(!label.is_empty(), |d| d.aria_label(label.clone())).w(if value.is_empty() { px(92.).max(u(7.).to_pixels(window.rem_size()) * says.chars().count() as f32) } else { px(92.) });
        // A press on the date opens its calendar, as a Mac's date field does (⌥↓ too).
        let opener = p.clone();
        let opened = state.read(cx).opened.clone();
        fields.push(
            DatePicker::root(p, cx)
                .text_color(l.ink)
                .child(div().capture_any_mouse_up(move |e, window, cx| {
                    if e.button != gpui::MouseButton::Left {
                        return;
                    }
                    // Once the click is over, so the popup doesn't take its own press as one outside.
                    let (opener, opened) = (opener.clone(), opened.clone());
                    window.defer(cx, move |_, cx| {
                        if opened.get().0 {
                            return;
                        }
                        opened.set((true, Some(std::time::Instant::now())));
                        opener.update(cx, |p, cx| p.set_controlled_open(Some(true), cx));
                    });
                }).child(input))
                .children(calendar(p, &l, cx))
                .into_any_element(),
        );
    }
    if let Some(t) = &clock {
        let root = TimeInput::root(t, cx);
        let segments = root.state().segments.clone();
        let t2 = t.clone();
        let segments = segments.iter().map(|seg| {
            TimeInput::segment(&t2, seg, cx)
                .with(move |el, st| if st.editable { el.h(u(20.)).px(px(1.)).rounded(u(3.)) } else { el.child(st.text.clone()).text_color(l.ink3) })
                .focus(move |s| s.bg(l.ink).text_color(l.bg))
                .into_any_element()
        });
        let root = root.flex().text_color(l.ink).items_center().h(u(24.));
        // Empty and left alone, it says so in words (the date's, when it has one): its hours are there
        // to press, unseen.
        let quiet = value.is_empty() && !says.is_empty() && !fields_focus.contains_focused(window, cx);
        fields.push(if quiet {
            let unseen = div().flex().h_full().items_center().opacity(0.).children(segments);
            let words = (!date).then(|| div().flex_none().whitespace_nowrap().text_color(l.ink3).child(says.to_string()));
            root.relative().children(words).child(if date { unseen } else { unseen.absolute().top_0().left_0() }).into_any_element()
        } else {
            root.children(segments).into_any_element()
        });
    }
    div()
        .flex()
        .h(u(24.))
        .items_center()
        .gap(u(10.))
        .px(u(8.))
        .text_size(u(13.))
        .when(!label.is_empty(), |d| {
            // A `<label>` round the fields: a press on its words puts focus in the first.
            let to = fields_focus.clone();
            d.child(
                div()
                    .id(here.id("label"))
                    .flex_none()
                    .text_color(l.ink2)
                    .on_click(move |_, window, cx| {
                        window.focus(&to, cx);
                        window.focus_next(cx);
                    })
                    .child(SharedString::from(label)),
            )
        })
        .child(div().flex().items_center().gap(u(10.)).track_focus(&fields_focus.clone().tab_stop(false)).children(fields))
        .into_any_element()
}

trait FlagOf {
    fn flag_of(&self, c: &Value, key: &str) -> bool;
}

impl FlagOf for Ctx {
    fn flag_of(&self, c: &Value, key: &str) -> bool {
        self.scope.flag(c, key)
    }
}

/// A chosen chip: down in its seat in ink, as a ticked box is, its words in the face's colour.
fn inked(d: gpui::Stateful<gpui::Div>, l: &Look) -> gpui::Stateful<gpui::Div> {
    let face = gpui::linear_gradient(180., gpui::linear_color_stop(l.ink.blend(l.bg.opacity(0.28)), 0.), gpui::linear_color_stop(l.ink, 0.7));
    let seat = |color: gpui::Hsla, y: f32, blur: f32, inset: bool| gpui::BoxShadow { color, offset: gpui::point(px(0.), px(y)), blur_radius: px(blur), spread_radius: px(0.), inset };
    let down = vec![seat(gpui::black().opacity(if l.dark { 0.55 } else { 0.5 }), 1., 1.5, true), seat(l.key_light, 1., 0., false)];
    let ink = l.ink;
    d.h(u(22.))
        .rounded(u(4.))
        .px(u(8.))
        .text_size(u(12.))
        .line_height(u(16.))
        .font_weight(gpui::FontWeight::MEDIUM)
        .border_1()
        .mt(px(1.))
        .mb(px(-1.))
        .border_color(ink)
        .bg(face)
        .shadow(down)
        .text_color(l.bg)
        .hover(move |s| s.bg(ink))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_figures_number_goes_on_its_drum() {
        assert_eq!(dialed("$1,500"), ("$", "1,500", ""));
        assert_eq!(dialed("-$1.50"), ("-$", "1.50", ""));
        assert_eq!(dialed("\u{2212}4 °C"), ("", "\u{2212}4", " °C"));
        assert_eq!(dialed("40%"), ("", "40", "%"));
        assert_eq!(dialed("Any"), ("Any", "", ""));
    }
}
