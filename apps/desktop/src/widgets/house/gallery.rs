//! The house's Gallery, a layout part: its children one after another, any parts (pictures, videos,
//! charts, other widgets by Widget), drawn by the one gallery (`gallery.rs`) edge to edge in the
//! cell: a strip (`mode` "strip", the default) or a slider ("slider"). A picture (an Image child) is
//! 160 tall in a strip at its own width (at most 420), whole in the slider's frame; a click opens
//! the gallery's pictures full screen at that one (`viewer.rs`), a right-click is the file's menu.
//! Any other part is 280 wide in a strip.

use std::rc::Rc;

use gpui::{AnyElement, App, InteractiveElement, IntoElement, ObjectFit, ParentElement, ScrollHandle, SharedString, StatefulInteractiveElement, Styled, StyledImage, Window, div, img, prelude::*};
use serde_json::Value;

use crate::a2ui::Child;
use crate::gallery::{Draw, Each, Fit, Gallery, Kind, Mode, Place};
use crate::widgets::media::{WebPictures, safe_url};
use crate::widgets::render::{Ctx, component};

/// The file a picture opens as: its description, else its address's last part.
fn name_of(url: &str, description: &str) -> String {
    if !description.is_empty() {
        return description.to_string();
    }
    if let Some(rest) = url.strip_prefix("data:") {
        let from = rest.find('/').map_or(0, |i| i + 1);
        let to = rest.find([';', ',']).unwrap_or(rest.len());
        return format!("picture.{}", rest.get(from..to).unwrap_or_default());
    }
    let last = url::Url::parse(url).ok().and_then(|u| u.path().rsplit('/').next().map(str::to_string)).unwrap_or_default();
    let name = percent_encoding::percent_decode_str(&last).decode_utf8_lossy().to_string();
    if name.is_empty() { "picture".into() } else { name }
}

/// A child, and when it's a picture, its address and the name it opens as.
struct Part {
    child: Child,
    picture: Option<(String, String)>,
    video: bool,
}

fn parts(c: &Value, ctx: &Ctx, cx: &App) -> Vec<Part> {
    ctx.scope
        .children(c, "children")
        .into_iter()
        .map(|child| {
            let here = ctx.for_child(&child, true, false);
            let found = component(&here, &child.id);
            let name = found.as_ref().map(|(_, n, _)| n.clone()).unwrap_or_default();
            let picture = found.filter(|_| name == "Image").and_then(|(k, _, _)| {
                let url = safe_url(&here.scope.text(&k, "url"), cx)?;
                let named = name_of(&url, &here.scope.words(&k, "description"));
                Some((url, named))
            });
            Part { child, picture, video: name == "Video" }
        })
        .collect()
}

pub fn gallery(c: &Value, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = ctx.look;
    let parts = Rc::new(parts(c, ctx, cx));
    let mode = Mode::of(&ctx.scope.text(c, "mode"));
    let scroll = ctx.state(c, "scroll", window, cx, |_, _| ScrollHandle::new()).read(cx).clone();
    let kinds: Vec<Kind> = parts
        .iter()
        .map(|p| {
            if p.picture.is_some() {
                Kind::Picture
            } else if p.video {
                Kind::Video
            } else {
                Kind::Other
            }
        })
        .collect();
    // The pictures full screen, and each part's place among them.
    let pictures: Rc<Vec<crate::viewer::Item>> = Rc::new(parts.iter().filter_map(|p| p.picture.as_ref()).map(|(url, name)| crate::viewer::Item { route: url.clone(), name: name.clone(), kind: "image/*".into(), blob: None }).collect());
    let among = |i: usize, parts: &[Part]| parts[..i].iter().filter(|p| p.picture.is_some()).count();
    let open: Each = {
        let (parts, pictures) = (parts.clone(), pictures.clone());
        Rc::new(move |i: usize, window: &mut Window, cx: &mut App| {
            if parts.get(i).is_some_and(|p| p.picture.is_some()) {
                crate::viewer::open((*pictures).clone(), among(i, &parts), window, cx);
            }
        })
    };
    let warm: Each = {
        let parts = parts.clone();
        Rc::new(move |i: usize, _: &mut Window, cx: &mut App| {
            if let Some((url, _)) = parts.get(i).and_then(|p| p.picture.as_ref()) {
                WebPictures::get(url, cx);
            }
        })
    };
    // The slider's frame takes its first picture's shape.
    let ratio = match mode {
        Mode::Slider => parts.first().and_then(|p| p.picture.as_ref()).and_then(|(url, _)| WebPictures::get(url, cx)).and_then(|p| crate::widgets::basic::ratio_of(&p)),
        Mode::Strip => None,
    };
    let draw: Draw = {
        let (parts, ctx, c, open) = (parts.clone(), ctx.clone(), c.clone(), open.clone());
        Rc::new(move |i: usize, fit: Fit, window: &mut Window, cx: &mut App| {
            let p = parts.get(i)?;
            let Some((url, name)) = &p.picture else {
                let mut here = ctx.for_child(&p.child, true, false);
                let drawn = match fit {
                    Fit::Strip(_) => {
                        here.width = Some(280. * l.zoom);
                        div().flex_none().w(l.z(280.))
                    }
                    Fit::Fill => div().w_full(),
                };
                return Some(drawn.flex().flex_col().child(here.build(&p.child, window, cx)).into_any_element());
            };
            let (u, n) = (url.clone(), name.clone());
            let menu = move |_: &gpui::MouseDownEvent, window: &mut Window, cx: &mut App| crate::chat_platform::file(&u, &n, crate::platform::files::Do::Menu, window, cx).detach();
            let picture = WebPictures::get(url, cx);
            Some(match fit {
                Fit::Strip(h) => {
                    let open = open.clone();
                    // Base UI's Button: Tab, Space and Enter, named as the file it opens as, ringed in focus.
                    div()
                        .id(ctx.id(&c, &format!("picture:{i}")))
                        .role(gpui::Role::Button)
                        .aria_label(SharedString::from(name.clone()))
                        .tab_index(0)
                        .focus_visible(move |s| s.shadow(switch_ui::kit::ring(&l)))
                        .flex_none()
                        .h(h)
                        .relative()
                        .overflow_hidden()
                        .on_click(move |_, window, cx| open(i, window, cx))
                        .on_mouse_down(gpui::MouseButton::Right, menu)
                        .map(|d| match picture {
                            Some(p) => d.child(img(p).h(h).max_w(l.z(420.)).object_fit(ObjectFit::Cover)),
                            None => d.w(h),
                        })
                        .child(switch_ui::kit::wash(&l, gpui::px(0.)))
                        .into_any_element()
                }
                // Whole in the slider's frame: one not in yet keeps the last one in its place.
                Fit::Fill => div()
                    .id(ctx.id(&c, &format!("fill:{i}")))
                    .role(gpui::Role::Image)
                    .aria_label(SharedString::from(name.clone()))
                    .size_full()
                    .on_mouse_down(gpui::MouseButton::Right, menu)
                    .child(img(picture?).size_full().object_fit(ObjectFit::Contain))
                    .into_any_element(),
            })
        })
    };
    let id = c.get("id").and_then(Value::as_str).unwrap_or_default();
    let key = SharedString::from(format!("a2ui:{}:{}@{}:gallery", ctx.key, id, ctx.scope.base));
    crate::gallery::draw(Gallery { key, mode, place: Place::Cell, kinds, high: l.z(160.), widest: None, ratio, draw, warm, open: Some(open), scroll }, &l, window, cx)
}
