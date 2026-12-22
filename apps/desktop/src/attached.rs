//! Files wherever they show (the desktop's `ui/attached.tsx`, `picture-row.tsx`): pictures, videos
//! and models together as a gallery (`gallery.rs`, a strip or a slider), a lone picture in place,
//! sound to play, 3D files to turn, and any other file as its name and size. A picture's or a
//! video's click opens it full screen (`viewer.rs`; a gallery's, on its own at that one); a video's
//! key plays it in place; a file's name, clicked, saves it to Downloads and opens it (a 3D file in Preview), turning
//! while it's fetched. Right-click gives Open, Quick Look,
//! Copy, Download, Show in Finder (once downloaded) and Share. Each is a set height before it loads, so a column keeps to its
//! latest as they come in.

use std::collections::HashMap;
use std::rc::Rc;

use gpui::{
    AnyElement, App, AppContext, Entity, Global, InteractiveElement, IntoElement, MouseButton, ParentElement,
    ScrollHandle, SharedString, StatefulInteractiveElement, Styled, Window, div, img, prelude::*, px, relative,
};

use crate::brain::Attachment;
use crate::chat_platform::{self, Do};
use crate::files::size_of;
use crate::gallery::{Draw, Each, Fit, Gallery, Kind, Mode, Place};
use switch_ui::look::{Look, u};
use switch_ui::marks;
use crate::model3d::{ModelSize, model_view};
use crate::nav::Beat;
use crate::pictures::{Pictures, format_of};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileKind {
    Model,
    Image,
    Video,
    Audio,
    File,
}

/// What a file is, as a chat draws it (the brain's `kindOf`).
pub fn kind_of(kind: &str, name: &str) -> FileKind {
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_lowercase()).unwrap_or_default();
    if ["stl", "3mf", "glb", "gltf", "obj", "usdz"].contains(&ext.as_str()) || kind.starts_with("model/") {
        FileKind::Model
    } else if kind.starts_with("image/") {
        FileKind::Image
    } else if kind.starts_with("video/") {
        FileKind::Video
    } else if kind.starts_with("audio/") {
        FileKind::Audio
    } else {
        FileKind::File
    }
}

/// A file as it's drawn: where it's served, its name and type, and its size when known.
#[derive(Clone)]
pub struct Shown {
    pub route: String,
    pub name: String,
    pub kind: String,
    pub size: Option<f64>,
    /// Its blob, when it's the core's.
    pub blob: Option<String>,
    /// Its bytes on this Mac while it's being sent: drawn from here, not opened yet.
    pub local: Option<std::path::PathBuf>,
}

/// A message's file, served from the core's blobs under its name.
pub fn shown_of(a: &Attachment) -> Shown {
    let q = |s: &str| url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>();
    Shown { route: format!("/blobs/{}?type={}&name={}", a.blob, q(&a.kind), q(&a.name)), name: a.name.clone(), kind: a.kind.clone(), size: Some(a.size), blob: Some(a.blob.clone()), local: None }
}

/// A file of a message being sent, drawn from its bytes here: a video, a sound or a model from its
/// link under its name (`own.rs`), a picture from the kept bytes, so once it's up its message's
/// picture is that one, decoded already.
pub fn shown_kept(k: &crate::outbox::KeptFile) -> Shown {
    let kind = crate::files::type_of(&k.name, &k.kind);
    let linked = matches!(kind_of(&kind, &k.name), FileKind::Video | FileKind::Audio | FileKind::Model).then(|| crate::own::link(&k.id, &k.name)).flatten();
    let route = linked.map(|p| p.to_string_lossy().to_string()).unwrap_or_else(|| format!("own:{}", k.id));
    Shown { route, name: k.name.clone(), kind, size: Some(k.size), blob: None, local: Some(crate::outbox::file_path(&k.id)) }
}

/// Where the chat draws a file: big in chat, small in an ask.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Size {
    Chat,
    Ask,
    Window,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Opening {
    Idle,
    Opening,
    Failed,
}

/// How each file's Open stands, by where it's served.
#[derive(Default)]
struct Opened(HashMap<String, Opening>);

struct OpenedHandle(Entity<Opened>);
impl Global for OpenedHandle {}

fn opened(cx: &mut App) -> Entity<Opened> {
    if let Some(h) = cx.try_global::<OpenedHandle>() {
        return h.0.clone();
    }
    let e = cx.new(|_| Opened::default());
    cx.set_global(OpenedHandle(e.clone()));
    e
}

/// Opened, turning while it's fetched; failed, its stop mark.
fn open(f: &Shown, window: &mut Window, cx: &mut App) {
    if f.local.is_some() {
        return;
    }
    let e = opened(cx);
    if e.read(cx).0.get(&f.route) == Some(&Opening::Opening) {
        return;
    }
    e.update(cx, |o, cx| {
        o.0.insert(f.route.clone(), Opening::Opening);
        cx.notify();
    });
    let job = chat_platform::file(&f.route, &f.name, Do::Open, window, cx);
    let route = f.route.clone();
    cx.spawn(async move |cx| {
        let ok = job.await;
        e.update(cx, |o, cx| {
            o.0.insert(route, if ok { Opening::Idle } else { Opening::Failed });
            cx.notify();
        });
    })
    .detach();
}

fn menu_of(f: &Shown) -> Rc<dyn Fn(&mut Window, &mut App)> {
    if f.local.is_some() {
        return Rc::new(|_, _| {});
    }
    let (route, name) = (f.route.clone(), f.name.clone());
    Rc::new(move |window, cx| {
        chat_platform::file(&route, &name, Do::Menu, window, cx).detach();
    })
}

/// A message's files take reactions: its seq, theirs by file, its ink and the column's shared state
/// (the reactions menu, where each file was drawn).
#[derive(Clone)]
pub struct Reacting {
    pub seq: u64,
    pub files: Vec<crate::brain::FileReaction>,
    pub ink: gpui::Hsla,
    pub sh: crate::said::Shared,
}

impl Reacting {
    fn of(&self, at: usize) -> Option<&crate::brain::Reactions> {
        self.files.iter().find(|f| f.file == at).map(|f| &f.reactions)
    }
}

/// A file's right-click: the reactions menu over it, its own actions under them, when its message
/// takes reactions; else its own menu.
fn menu_for(f: &Shown, at: usize, react: Option<&Reacting>) -> Rc<dyn Fn(&mut Window, &mut App)> {
    let Some(rx) = react.filter(|_| f.local.is_none()).cloned() else { return menu_of(f) };
    let file = crate::tapback::FileTarget { index: at, route: f.route.clone(), name: f.name.clone() };
    Rc::new(move |window: &mut Window, cx: &mut App| {
        let Some(menu) = rx.sh.menu.as_ref().and_then(|m| m.upgrade()) else { return };
        let Some(anchor) = rx.sh.files.borrow().get(&(rx.seq, at)).copied() else { return };
        let mine = rx.of(at).and_then(|r| r.user.clone());
        let t = crate::tapback::Target { seq: rx.seq, space: rx.sh.space.clone(), quote: None, file: Some(file.clone()), mine, anchor };
        menu.update(cx, |m, cx| m.open(t, window, cx));
        // The search keeps the focus it took: the column's press doesn't take it back.
        window.prevent_default();
    })
}

/// How a file sits: in a gallery's strip at its own width, on its own narrowing with the column, or
/// filling a slider's frame.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Tile {
    Row,
    Alone,
    Fill,
}

/// A file as its message's: where it's drawn is kept (its menu opens over it), and its reactions
/// sit on its top corner, with `room` above it when it or a file beside it has some.
#[allow(clippy::too_many_arguments)]
fn reacted(inner: impl IntoElement, at: usize, right: bool, room: bool, how: Tile, react: Option<&Reacting>, l: &Look) -> AnyElement {
    let Some(rx) = react else { return inner.into_any_element() };
    let (drawn, k) = (rx.sh.files.clone(), (rx.seq, at));
    div()
        .relative()
        .map(|d| match how {
            Tile::Row => d.flex_none(),
            Tile::Alone => d.max_w_full().min_w_0(),
            Tile::Fill => d.size_full(),
        })
        .when(room, |d| d.pt(crate::tapback::file_room(l)))
        .child(inner)
        .child(
            gpui::canvas(
                move |b, _, _| {
                    drawn.borrow_mut().insert(k, b);
                },
                |_, _, _, _| {},
            )
            .absolute()
            .top_0()
            .left_0()
            .size_full(),
        )
        .when_some(rx.of(at), |d, r| d.child(crate::tapback::file_badges(r, right, rx.ink, l)))
        .into_any_element()
}

/// `max-w-[min(80%,420px)]`: the fraction of the column, and within it the cap.
fn capped(inner: impl IntoElement, size: Size, l: &Look) -> gpui::Div {
    let (max, frac) = wide(size, l);
    div().flex().min_w_0().max_w(relative(frac)).child(div().flex().min_w_0().when_some(max, |d, m| d.max_w(m)).child(inner))
}

fn wide(size: Size, l: &Look) -> (Option<gpui::Pixels>, f32) {
    match size {
        Size::Chat => (Some(l.z(420.)), 0.8),
        _ => (Some(l.z(320.)), 1.),
    }
}

/// A file as its name and size; clicked, it's opened, turning while it's fetched.
#[allow(clippy::too_many_arguments)]
fn file_line(f: &Shown, boxed: bool, size: Size, key: &str, fm: Rc<dyn Fn(&mut Window, &mut App)>, frame: impl FnOnce(gpui::Stateful<gpui::Div>) -> AnyElement, l: &Look, window: &mut Window, cx: &mut App) -> AnyElement {
    let state = opened(cx).read(cx).0.get(&f.route).copied().unwrap_or(Opening::Idle);
    let fo = f.clone();
    let id = SharedString::from(format!("{key}.line.{}", f.route));
    let focus = crate::said::focus_for(id.clone(), window, cx);
    crate::said::keyed(div().id(id), &focus, if boxed { l.z(18.) } else { px(0.) }, l, window)
        .flex()
        .h(u(40.))
        .max_w_full()
        .min_w_0()
        .items_center()
        .gap(u(12.))
        .px(u(12.))
        .text_size(u(12.))
        .line_height(u(16.))
        .hover(switch_ui::kit::lit(&l))
        .map(|d| if boxed { d.rounded(u(18.)).border_1().border_color(l.line1) } else { d.w_full().border_t(px(l.w1)).border_color(l.line1) })
        .on_click(move |_, window, cx| open(&fo, window, cx))
        .on_mouse_down(MouseButton::Right, move |_, window, cx| fm(window, cx))
        .child(div().min_w_0().flex_1().truncate().text_color(l.ink).child(f.name.clone()))
        .when(state == Opening::Opening, |d| d.child(crate::chat_marks::spin12(l, Beat::step(cx))))
        .when(state == Opening::Failed, |d| d.child(marks::stop(px(12.), l)))
        .when_some(f.size, |d, s| d.child(div().flex_none().text_size(u(11.)).font_features(crate::chat_marks::tabular()).text_color(l.ink3).child(size_of(s))))
        .map(|d| if boxed { capped(frame(d), size, l).into_any_element() } else { d.into_any_element() })
}

/// What a message's gallery shows: its pictures, videos and models, when there's more than one or
/// a video. A model being sent whose bytes aren't linked yet is its name until they are.
fn row_of(files: &[Shown]) -> Vec<Shown> {
    let media: Vec<Shown> = files
        .iter()
        .filter(|f| match kind_of(&f.kind, &f.name) {
            FileKind::Image | FileKind::Video => true,
            FileKind::Model => !f.route.starts_with("own:"),
            _ => false,
        })
        .cloned()
        .collect();
    if media.len() > 1 || media.iter().any(|f| kind_of(&f.kind, &f.name) == FileKind::Video) { media } else { vec![] }
}

/// Marks a picture drawn anew where `id` is (its state is made once while it stays drawn), so one
/// that couldn't be had is fetched again.
pub fn mount(id: &str, hash: &str, window: &mut Window, cx: &mut App) {
    let hash = hash.to_string();
    window.use_keyed_state(SharedString::from(format!("{id}.mount")), cx, move |_, cx| Pictures::mounted(&hash, cx));
}

/// The file full screen, as the viewer shows it.
fn item_of(f: &Shown) -> crate::viewer::Item {
    crate::viewer::Item { route: f.route.clone(), name: f.name.clone(), kind: f.kind.clone(), blob: f.blob.clone() }
}

/// A picture of the core's (or a link's), decoded at `most` pixels on its longest side, once it's in;
/// asked for the first time, it's fetched.
fn source_of(f: &Shown, most: u32, cx: &mut App) -> Option<gpui::ImageSource> {
    match (&f.blob, &f.local) {
        (Some(b), _) => Pictures::sized(b, format_of(&f.kind, &f.name), most, cx),
        (None, Some(p)) => Pictures::local(p.clone(), most, cx),
        (None, None) => crate::widgets::media::WebPictures::get(&f.route, cx).map(gpui::ImageSource::Image),
    }
}

/// A picture of the core's (or a link's), drawn when it's in; a set box until then. `radius` is its
/// frame's: gpui clips a frame's children to its box, not its rounded corners, so the picture takes
/// them itself. It keeps within its frame (`max_w` its widest), so what's drawn is the whole picture
/// with its four corners, never one cut by a narrower frame.
#[allow(clippy::too_many_arguments)]
fn picture(f: &Shown, h: gpui::Pixels, max_w: gpui::Pixels, fit: gpui::ObjectFit, radius: gpui::Pixels, l: &Look, window: &mut Window, cx: &mut App) -> AnyElement {
    // Decoded at the most it's drawn on either side, in the screen's pixels: a wide one's width is
    // its longest side.
    let most = (f32::from(h.max(max_w)) * window.scale_factor()).ceil() as u32;
    if let Some(b) = &f.blob {
        mount(&format!("{}.{}", f.route, f32::from(h)), b, window, cx);
    }
    // One that couldn't be had is its name, as a page's `img` draws its `alt` in its place.
    if f.blob.as_ref().is_some_and(|b| Pictures::failed(b, cx)) {
        return div().h(h).max_w_full().flex().items_center().px(u(4.)).text_color(l.ink2).child(div().min_w_0().truncate().child(f.name.clone())).into_any_element();
    }
    match source_of(f, most, cx) {
        Some(image) => img(image).h(h).max_w_full().object_fit(fit).rounded(radius).into_any_element(),
        None => div().h(h).w(h).rounded(radius).bg(l.hover).into_any_element(),
    }
}

/// A message's pictures, videos and models as one gallery (`gallery.rs`): a strip at one height,
/// taller with a video in it, or a slider. `at`: each one's place among its message's files. In a
/// `cell` (a feed's), edge to edge at its width, square.
#[allow(clippy::too_many_arguments)]
fn gallery_of(media: &[Shown], at: &[usize], mode: Mode, size: Size, right: bool, cell: bool, key: &str, scroll: &ScrollHandle, react: Option<&Reacting>, l: &Look, window: &mut Window, cx: &mut App) -> AnyElement {
    let any_video = media.iter().any(|p| kind_of(&p.kind, &p.name) == FileKind::Video);
    let (high, tall, max_w) = match size {
        Size::Chat => (160., 240., 420.),
        Size::Ask => (96., 240., 240.),
        Size::Window => (96., 384., 240.),
    };
    let strip_h = if any_video { tall } else { high };
    let widest = l.z(match size {
        Size::Chat => 420.,
        _ => 320.,
    });
    // Decoded at the frame's width in the screen's pixels: a strip's widest is the same.
    let most = (f32::from(widest.max(l.z(max_w))) * window.scale_factor()).ceil() as u32;
    let media: Rc<Vec<Shown>> = Rc::new(media.to_vec());
    let all: Rc<Vec<crate::viewer::Item>> = Rc::new(media.iter().map(item_of).collect());
    let room = react.is_some_and(|rx| at.iter().any(|a| rx.of(*a).is_some()));
    let kinds: Vec<Kind> = media
        .iter()
        .map(|f| match kind_of(&f.kind, &f.name) {
            FileKind::Image => Kind::Picture,
            FileKind::Video => Kind::Video,
            FileKind::Model => Kind::Model,
            _ => Kind::Other,
        })
        .collect();
    let open: Each = {
        let (all, media) = (all.clone(), media.clone());
        Rc::new(move |i: usize, window: &mut Window, cx: &mut App| {
            if media.get(i).is_some_and(|f| f.local.is_none()) {
                crate::viewer::open((*all).clone(), i, window, cx);
            }
        })
    };
    // The slider's frame takes its first picture's shape; on a feed, no taller than 4:3, so a run of
    // photos stays a glance.
    let ratio = match mode {
        Mode::Slider => media.first().filter(|f| kind_of(&f.kind, &f.name) == FileKind::Image).and_then(|f| source_of(f, most, cx)).and_then(|s| crate::gallery::ratio_of(&s)),
        Mode::Strip => None,
    }
    .map(|r| if cell { r.max(4. / 3.) } else { r });
    let warm: Each = {
        let media = media.clone();
        Rc::new(move |i: usize, _: &mut Window, cx: &mut App| {
            if let Some(f) = media.get(i).filter(|f| kind_of(&f.kind, &f.name) == FileKind::Image) {
                source_of(f, most, cx);
            }
        })
    };
    let draw: Draw = {
        let (media, at, react, key, l, open) = (media.clone(), at.to_vec(), react.cloned(), key.to_string(), *l, open.clone());
        Rc::new(move |i: usize, fit: Fit, window: &mut Window, cx: &mut App| {
            let p = media.get(i)?;
            let file = at.get(i).copied().unwrap_or(i);
            let react = react.as_ref();
            let fm = menu_for(p, file, react);
            let radius = if cell { gpui::px(0.) } else { l.z(18.) };
            let how = if fit == Fit::Fill { Tile::Fill } else { Tile::Row };
            let open_here = {
                let open = open.clone();
                Rc::new(move |window: &mut Window, cx: &mut App| open(i, window, cx)) as Rc<dyn Fn(&mut Window, &mut App)>
            };
            match kind_of(&p.kind, &p.name) {
                FileKind::Video => {
                    let h = match fit {
                        Fit::Strip(_) => u(strip_h),
                        Fit::Fill => u(tall),
                    };
                    let tile = crate::media::video_tile(&p.route, &p.kind, &p.name, h, open_here, fm, window, cx);
                    Some(reacted(div().flex_none().child(tile), file, right, room, how, react, &l))
                }
                FileKind::Model => {
                    let model_size = match fit {
                        Fit::Strip(h) => ModelSize::Tall(h),
                        Fit::Fill => ModelSize::Fill,
                    };
                    let tile = div()
                        .id(SharedString::from(format!("{key}.model{i}")))
                        .relative()
                        .overflow_hidden()
                        .map(|d| if fit == Fit::Fill { d.size_full() } else { d.flex_none().rounded(radius) })
                        .on_mouse_down(MouseButton::Right, move |_, window, cx| fm(window, cx))
                        .child(model_view(p.route.split('?').next().unwrap_or(&p.route), &p.name, model_size, window, cx))
                        .when(fit != Fit::Fill, |d| d.child(div().absolute().inset_0().rounded(radius).border_1().border_color(l.line1)));
                    Some(reacted(tile, file, right, room, how, react, &l))
                }
                _ => match fit {
                    Fit::Strip(h) => {
                        let id = SharedString::from(format!("{key}.pic{i}"));
                        let focus = crate::said::focus_for(id.clone(), window, cx);
                        // The hairline is drawn over the picture's edge, as the video's is.
                        let tile = crate::said::keyed(div().id(id), &focus, radius, &l, window)
                            .flex_none()
                            .h(h)
                            .max_w(l.z(max_w))
                            .overflow_hidden()
                            .on_click(move |_, window, cx| open_here(window, cx))
                            .on_mouse_down(MouseButton::Right, move |_, window, cx| fm(window, cx))
                            .child(picture(p, h, l.z(max_w), gpui::ObjectFit::Cover, radius, &l, window, cx))
                            .child(switch_ui::kit::wash(&l, radius))
                            .child(div().absolute().inset_0().rounded(radius).border_1().border_color(l.line1));
                        Some(reacted(tile, file, right, room, how, react, &l))
                    }
                    // In the slider's frame, whole: one not in yet keeps the last one in its place.
                    Fit::Fill => {
                        if let Some(b) = &p.blob {
                            mount(&format!("{}.fill", p.route), b, window, cx);
                        }
                        let image = source_of(p, most, cx)?;
                        let tile = div()
                            .id(SharedString::from(format!("{key}.fill{i}")))
                            .size_full()
                            .on_mouse_down(MouseButton::Right, move |_, window, cx| fm(window, cx))
                            // On a feed's dark page, dimmed a step as its other pictures are.
                            .child(img(image).size_full().object_fit(gpui::ObjectFit::Contain).rounded(radius).when(cell && l.dark, |d| d.opacity(0.8)));
                        Some(reacted(tile, file, right, room, how, react, &l))
                    }
                },
            }
        })
    };
    crate::gallery::draw(
        Gallery {
            at: None,
            key: SharedString::from(format!("{key}.gallery")),
            mode,
            place: if cell { Place::Cell } else { Place::Chat { right } },
            kinds,
            high: l.z(strip_h),
            widest: (!cell).then_some(widest),
            ratio,
            draw,
            warm,
            open: Some(open),
            scroll: scroll.clone(),
        },
        l,
        window,
        cx,
    )
}

/// One file, drawn as what it is.
#[allow(clippy::too_many_arguments)]
fn attached_file(f: &Shown, at: usize, size: Size, right: bool, key: &str, scroll: &ScrollHandle, react: Option<&Reacting>, l: &Look, window: &mut Window, cx: &mut App) -> AnyElement {
    let (max, _) = wide(size, l);
    let room = react.is_some_and(|rx| rx.of(at).is_some());
    let fm = menu_for(f, at, react);
    let frame = move |d: gpui::Stateful<gpui::Div>| reacted(d, at, right, room, Tile::Alone, react, l);
    match kind_of(&f.kind, &f.name) {
        FileKind::Image => {
            // `h-60 max-w-full` in a chat, `h-24 max-w-60` in an ask.
            let h = l.z(if size == Size::Chat { 240. } else { 96. });
            let (one, here) = (item_of(f), f.local.is_some());
            let id = SharedString::from(format!("{key}.img.{}", f.route));
            let focus = crate::said::focus_for(id.clone(), window, cx);
            let widest = if size == Size::Chat { max.unwrap_or(l.z(420.)) } else { l.z(240.) };
            let pic = crate::said::keyed(div().id(id), &focus, l.z(18.), l, window)
                .min_w_0()
                .max_w(widest)
                .overflow_hidden()
                .on_click(move |_, window, cx| {
                    if !here {
                        crate::viewer::open(vec![one.clone()], 0, window, cx);
                    }
                })
                .on_mouse_down(MouseButton::Right, move |_, window, cx| fm(window, cx))
                .child(picture(f, h, widest, gpui::ObjectFit::Contain, l.z(18.), l, window, cx))
                .when(!here, |d| d.child(switch_ui::kit::wash(l, l.z(18.))));
            capped(frame(pic), size, l).into_any_element()
        }
        FileKind::Video => gallery_of(std::slice::from_ref(f), &[at], Mode::Strip, size, right, false, key, scroll, react, l, window, cx),
        // A line as wide as a picture may be, its track taking what the keys leave.
        FileKind::Audio => {
            let player = crate::media::audio_player(&f.route, &f.kind, &f.name, fm, window, cx);
            let line = div().flex().min_w_0().max_w_full().when_some(max, |d, m| d.w(m)).child(player);
            capped(reacted(line, at, right, room, Tile::Alone, react, l), size, l).into_any_element()
        }
        // A model being sent whose bytes aren't linked yet is its name until they are.
        FileKind::Model if f.route.starts_with("own:") => file_line(f, true, size, key, fm, frame, l, window, cx),
        // In an ask, a full-width cell on hairlines, as its widgets are: it to turn (4:3, as a chat's),
        // its name under it.
        FileKind::Model if size != Size::Chat => {
            let fm2 = fm.clone();
            let h = l.z(if size == Size::Window { 360. } else { 240. });
            let cell = div()
                .id(SharedString::from(format!("{key}.model.{}", f.route)))
                .w_full()
                .flex()
                .flex_col()
                .border_t(px(l.w2))
                .border_b(px(l.w2))
                .border_color(l.line2)
                .on_mouse_down(MouseButton::Right, move |_, window, cx| fm2(window, cx))
                .child(div().w_full().h(h).flex().justify_center().overflow_hidden().child(model_view(f.route.split('?').next().unwrap_or(&f.route), &f.name, ModelSize::Tall(h), window, cx)))
                .child(file_line(f, false, size, key, fm, |d| d.into_any_element(), l, window, cx));
            div().w_full().child(frame(cell)).into_any_element()
        }
        FileKind::Model => {
            let fm2 = fm.clone();
            let model = div()
                .id(SharedString::from(format!("{key}.model.{}", f.route)))
                .max_w_full()
                .overflow_hidden()
                .rounded(u(18.))
                .border_1()
                .border_color(l.line1)
                .on_mouse_down(MouseButton::Right, move |_, window, cx| fm2(window, cx))
                .child(model_view(f.route.split('?').next().unwrap_or(&f.route), &f.name, ModelSize::Chat, window, cx))
                .child(file_line(f, false, size, key, fm, |d| d.into_any_element(), l, window, cx));
            capped(frame(model), size, l).into_any_element()
        }
        FileKind::File => file_line(f, true, size, key, fm, frame, l, window, cx),
    }
}

/// A message's or an ask's files: its pictures, videos and models as a gallery, then the rest as
/// they are.
pub fn files(files: &[Shown], size: Size, right: bool, key: &str, scroll: &ScrollHandle, l: &Look, window: &mut Window, cx: &mut App) -> Vec<AnyElement> {
    files_in(files, Mode::Strip, size, right, key, scroll, None, l, window, cx)
}

/// `files`, of a message whose files take reactions (`react`).
#[allow(clippy::too_many_arguments)]
fn files_in(files: &[Shown], mode: Mode, size: Size, right: bool, key: &str, scroll: &ScrollHandle, react: Option<&Reacting>, l: &Look, window: &mut Window, cx: &mut App) -> Vec<AnyElement> {
    let media = row_of(files);
    let place = |f: &Shown| files.iter().position(|x| x.route == f.route).unwrap_or(0);
    let mut out = vec![];
    if !media.is_empty() {
        let at: Vec<usize> = media.iter().map(place).collect();
        out.push(gallery_of(&media, &at, mode, size, right, false, key, scroll, react, l, window, cx));
    }
    for f in files.iter().filter(|f| !media.iter().any(|m| m.route == f.route)) {
        out.push(attached_file(f, place(f), size, right, key, scroll, react, l, window, cx));
    }
    out
}

/// A message's files, its gallery in `mode`: `under` a bubble, they keep the space that sets two
/// messages apart, clear of its tail. The column's whole width, its files on their side: a file's share of the
/// column (`capped`) is of the column, not of the file itself.
#[allow(clippy::too_many_arguments)]
pub fn attached(list: &[Attachment], mode: Mode, right: bool, under: bool, key: &str, scroll: &ScrollHandle, react: Option<Reacting>, l: &Look, window: &mut Window, cx: &mut App) -> AnyElement {
    let shown: Vec<Shown> = list.iter().map(shown_of).collect();
    div()
        .flex()
        .flex_col()
        .max_w_full()
        .w_full()
        .gap(u(6.))
        .map(|d| if right { d.items_end() } else { d.items_start() })
        .when(under, |d| d.pt(u(12.)))
        .children(files_in(&shown, mode, Size::Chat, right, key, scroll, react.as_ref(), l, window, cx))
        .into_any_element()
}

/// An update's files on a task's feed (`feed.rs`), at the feed's whole width: pictures one under
/// another edge to edge, each at its own shape, a click opening it full screen among them; with
/// `slider` and several, the gallery's slider; videos, models and other files as a window's cells.
#[allow(clippy::too_many_arguments)]
pub fn feed(list: &[Attachment], slider: bool, width: gpui::Pixels, key: &str, scroll: &ScrollHandle, l: &Look, window: &mut Window, cx: &mut App) -> AnyElement {
    let shown: Vec<Shown> = list.iter().map(shown_of).collect();
    let media = row_of(&shown);
    if slider && media.len() > 1 {
        let at: Vec<usize> = (0..media.len()).collect();
        return gallery_of(&media, &at, Mode::Slider, Size::Chat, false, true, key, scroll, None, l, window, cx);
    }
    let pictures: Vec<&Shown> = shown.iter().filter(|f| kind_of(&f.kind, &f.name) == FileKind::Image).collect();
    let all: Vec<crate::viewer::Item> = pictures.iter().map(|f| item_of(f)).collect();
    // Decoded at the feed's width, in the screen's pixels.
    let most = (f32::from(width) * window.scale_factor()).ceil() as u32;
    let mut out: Vec<AnyElement> = vec![];
    for (i, f) in pictures.iter().enumerate() {
        if let Some(b) = &f.blob {
            mount(&format!("{}.feed", f.route), b, window, cx);
        }
        // Its empty border cut off: what it shows fills the frame.
        let image = match (&f.blob, &f.local) {
            (Some(b), _) => Pictures::trimmed(b, format_of(&f.kind, &f.name), most, cx),
            (None, Some(p)) => Pictures::local_trimmed(p.clone(), most, cx),
            (None, None) => source_of(f, most, cx),
        };
        // Its own shape, in a frame no taller than it's wide, centered in it on the page's ground.
        let natural = image.as_ref().and_then(crate::gallery::ratio_of).unwrap_or(4. / 3.).clamp(0.2, 5.);
        // Never past two points a pixel: a small one (a slicer's preview) is drawn smaller, not blurred.
        let pixels = match &image {
            Some(gpui::ImageSource::Render(r)) => px(r.size(0).width.0 as f32 * 2.),
            _ => width,
        };
        let drawn_w = width.min(width / natural.clamp(1., 3.) * natural).min(pixels);
        let frame_h = (width / natural.clamp(1., 3.)).min(drawn_w / natural);
        let all = all.clone();
        out.push(
            div()
                .id(SharedString::from(format!("{key}.feed{i}")))
                .w_full()
                .h(frame_h)
                .flex()
                .items_center()
                .justify_center()
                .overflow_hidden()
                .relative()
                .when(image.is_none(), |d| d.bg(l.hover))
                .cursor_pointer()
                .when(i > 0, |d| d.border_t(px(l.w2)).border_color(l.line2))
                .on_click(move |_, window, cx| crate::viewer::open(all.clone(), i, window, cx))
                // White renders dimmed a step on a dark page, so they don't outshine its words.
                .children(image.map(|im| {
                    div()
                        .flex_none()
                        .w(drawn_w)
                        .h(drawn_w / natural)
                        .relative()
                        .child(img(im).size_full().object_fit(gpui::ObjectFit::Contain).when(l.dark, |d| d.opacity(0.8)))
                }))
                .child(switch_ui::kit::wash(&l, gpui::px(0.)))
                .into_any_element(),
        );
    }
    for (i, f) in shown.iter().enumerate().filter(|(_, f)| kind_of(&f.kind, &f.name) != FileKind::Image) {
        out.push(match kind_of(&f.kind, &f.name) {
            // A model to turn at the feed's width, as tall as its outline needs there.
            FileKind::Model => div()
                .id(SharedString::from(format!("{key}.feedmodel{i}")))
                .w_full()
                .overflow_hidden()
                .when(!pictures.is_empty() || i > 0, |d| d.border_t(px(l.w2)).border_color(l.line2))
                .child(model_view(f.route.split('?').next().unwrap_or(&f.route), &f.name, ModelSize::Wide(width), window, cx))
                .into_any_element(),
            _ => attached_file(f, i, Size::Window, false, key, scroll, None, l, window, cx),
        });
    }
    div().flex().flex_col().w_full().children(out).into_any_element()
}

/// A message's files while it's being sent, drawn from their bytes here as its own will be once it's
/// in, so it takes their place as it is.
pub fn sending(list: &[crate::outbox::KeptFile], under: bool, key: &str, scroll: &ScrollHandle, l: &Look, window: &mut Window, cx: &mut App) -> AnyElement {
    let shown: Vec<Shown> = list.iter().map(shown_kept).collect();
    let gallery = !row_of(&shown).is_empty();
    div()
        .flex()
        .flex_col()
        .max_w_full()
        .gap(u(6.))
        .items_end()
        .self_end()
        .when(under, |d| d.pt(u(12.)))
        .children(files(&shown, Size::Chat, true, key, scroll, l, window, cx))
        .into_any_element()
}
