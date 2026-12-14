//! Windows' Quick Look: a file's menu's Preview (`platform/files.rs`, the Mac's Quick Look panel,
//! `native/quicklook.swift`) shows files in a window of the app's own. Pictures fit it; a video
//! plays in it with its keys along the bottom and a sound on its line (`media_windows.rs`); a PDF's
//! pages run down it (Windows.Data.Pdf); text and code show in the app's monospace; a 3D file turns
//! as it does in a chat (`model3d.rs`). Other files show in their type's own preview handler, as
//! Explorer's preview pane shows them, where Windows has one, else as their icon, name and size with
//! an Open key. ← and → (↑ and ↓ too) go through the files it was given, and Esc or Space closes it.
//! One is open at a time: showing others shows them in it.

use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::Arc;

use futures::StreamExt;
use gpui::{
    AnyElement, App, AppContext, Bounds, Context, Entity, FocusHandle, Global, Image, ImageFormat, ImageSource,
    InteractiveElement, IntoElement, KeyDownEvent, ListAlignment, ListState, MouseButton, ObjectFit, ParentElement, Pixels,
    Render, RenderImage, SharedString, StatefulInteractiveElement, Styled, StyledImage, Subscription, TitlebarOptions, Window,
    WindowBounds, WindowHandle, WindowOptions, canvas, div, img, list, point, px, size,
};

use switch_ui::look::{Look, MONO, SANS, u};
use crate::media::{self, Player, surface};
use crate::model3d::{self, ModelView};
use crate::platform::preview_win::{self, Hosted};

/// The window's size as it opens.
const SIZE: (f32, f32) = (960., 680.);
/// Text shown at most: a file bigger is cut there.
const MOST_TEXT: usize = 4 << 20;
/// A PDF's pages are drawn this wide.
const PAGE_WIDTH: u32 = 1400;

/// Files sent from any thread (`platform/quicklook.rs`), opened on the main one.
static ASKED: std::sync::Mutex<Option<futures::channel::mpsc::UnboundedSender<(Vec<PathBuf>, usize)>>> = std::sync::Mutex::new(None);

struct Showing(WindowHandle<Preview>);
impl Global for Showing {}

/// Hears what's sent to show, for as long as the app runs.
pub fn init(cx: &mut App) {
    let (tx, mut rx) = futures::channel::mpsc::unbounded();
    if let Ok(mut a) = ASKED.lock() {
        *a = Some(tx);
    }
    cx.spawn(async move |cx| {
        while let Some((files, at)) = rx.next().await {
            cx.update(|cx| open(files, at, cx));
        }
    })
    .detach();
    // `SWITCH_GPUI_PREVIEW=<files by commas>`: shown as the app starts, to look at the window.
    if let Ok(files) = std::env::var("SWITCH_GPUI_PREVIEW") {
        let _ = send(files.split(',').map(PathBuf::from).collect(), 0);
    }
}

/// Shows `files` at the one numbered `at`, from any thread.
pub fn send(files: Vec<PathBuf>, at: usize) -> Result<(), String> {
    let a = ASKED.lock().map_err(|e| e.to_string())?;
    a.as_ref().ok_or("No preview window")?.unbounded_send((files, at)).map_err(|e| e.to_string())
}

/// Shows `files` at `at`: in the window that's open, else in a new one centred on the screen.
pub fn open(files: Vec<PathBuf>, at: usize, cx: &mut App) {
    if files.is_empty() {
        return;
    }
    let at = at.min(files.len() - 1);
    if let Some(open) = cx.try_global::<Showing>().map(|s| s.0) {
        let again = files.clone();
        if open
            .update(cx, move |v, window, cx| {
                v.show(again, at, window, cx);
                window.activate_window();
            })
            .is_ok()
        {
            return;
        }
    }
    let bounds = Bounds::centered(None, size(px(SIZE.0), px(SIZE.1)), cx);
    let title = name_of(&files[at]);
    let made = cx.open_window(
        WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            titlebar: Some(TitlebarOptions { title: Some(title.into()), appears_transparent: true, traffic_light_position: Some(point(px(10.), px(8.))) }),
            window_min_size: Some(size(px(360.), px(240.))),
            ..Default::default()
        },
        move |window, cx| cx.new(|cx| Preview::new(files, at, window, cx)),
    );
    if let Ok(h) = made {
        cx.set_global(Showing(h));
    }
}

fn name_of(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()
}

fn ext_of(path: &Path) -> String {
    path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}

/// What a file is shown as.
enum Shown {
    Picture,
    /// Its player, and the window drawn again as it plays.
    Video(Entity<Player>, #[allow(dead_code)] Subscription),
    Sound,
    Pdf { list: ListState, pages: Vec<(Arc<Image>, f32)>, failed: bool },
    Text(ListState, Rc<Vec<SharedString>>),
    Model(Entity<ModelView>),
    /// Its type's preview handler draws it, once the window's laid out.
    Handler,
    Icon,
}

pub struct Preview {
    files: Vec<PathBuf>,
    at: usize,
    focus: FocusHandle,
    shown: Shown,
    /// The file's icon, as the shell draws it (a sound's, and a file shown as itself).
    icon: Option<Arc<RenderImage>>,
    hosted: Option<Hosted>,
    /// Where the handler draws, as last placed (the window's pixels).
    placed: Option<[i32; 4]>,
    /// The PDF being drawn: its pages stop coming once this changes.
    turn: u64,
}

impl Preview {
    fn new(files: Vec<PathBuf>, at: usize, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        let mut v = Preview { files, at, focus, shown: Shown::Icon, icon: None, hosted: None, placed: None, turn: 0 };
        v.enter(window, cx);
        v
    }

    fn path(&self) -> PathBuf {
        self.files[self.at].clone()
    }

    /// Shows the file at `at`.
    fn enter(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let path = self.path();
        let name = name_of(&path);
        window.set_window_title(&name);
        self.turn += 1;
        self.icon = None;
        let route = path.to_string_lossy().to_string();
        self.shown = match ext_of(&path).as_str() {
            "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "tif" | "tiff" | "ico" => Shown::Picture,
            "mp4" | "m4v" | "mov" | "webm" | "mkv" | "avi" | "wmv" | "3gp" => match media::video(&route, "", &name, cx) {
                Some(p) => {
                    p.update(cx, |p, cx| p.play(cx));
                    let watch = cx.observe(&p, |_, _, cx| cx.notify());
                    Shown::Video(p, watch)
                }
                None => Shown::Icon,
            },
            "mp3" | "m4a" | "aac" | "wav" | "flac" | "ogg" | "opus" | "wma" | "aif" | "aiff" => Shown::Sound,
            "pdf" => self.pdf(&path, cx),
            "stl" | "3mf" | "glb" | "gltf" | "obj" => Shown::Model(model3d::file_view(&route, &name, cx)),
            // Its type's own handler (RTF's, a font's, mail's) before its words; text and code in
            // the app's own look rather than Windows' text previewer.
            _ if preview_win::has_handler(&path) => Shown::Handler,
            _ => match text_of(&path) {
                Some(lines) => Shown::Text(ListState::new(lines.len(), ListAlignment::Top, px(600.)), Rc::new(lines)),
                None => Shown::Icon,
            },
        };
        // A video's too, for when Windows can't play it.
        if matches!(self.shown, Shown::Sound | Shown::Icon | Shown::Video(..)) {
            self.icon = preview_win::icon(&path, 256).map(|(w, h, bytes)| {
                let buffer = image::RgbaImage::from_raw(w, h, bytes).expect("icon's size");
                Arc::new(RenderImage::new(vec![image::Frame::new(buffer)]))
            });
        }
        cx.notify();
    }

    /// A PDF's pages, drawn on a thread of their own and shown as they come.
    fn pdf(&mut self, path: &Path, cx: &mut Context<Self>) -> Shown {
        let (tx, mut rx) = futures::channel::mpsc::unbounded::<Option<Vec<u8>>>();
        let at = path.to_path_buf();
        std::thread::spawn(move || {
            let drawn = preview_win::pdf_pages(&at, PAGE_WIDTH, |_, _, png| tx.unbounded_send(Some(png)).is_ok());
            if let Err(e) = drawn {
                log::warn!("Preview {}: {e}", at.display());
                let _ = tx.unbounded_send(None);
            }
        });
        let turn = self.turn;
        cx.spawn(async move |this, cx| {
            while let Some(page) = rx.next().await {
                let more = this.update(cx, |v, cx| {
                    let Shown::Pdf { list, pages, failed } = &mut v.shown else { return false };
                    if v.turn != turn {
                        return false;
                    }
                    match page {
                        Some(png) => {
                            // How tall for how wide, from the PNG's header.
                            let side = |at: usize| png.get(at..at + 4).map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]) as f32).unwrap_or(1.);
                            let shape = side(20) / side(16).max(1.);
                            pages.push((Arc::new(Image::from_bytes(ImageFormat::Png, png)), shape));
                            list.splice(pages.len() - 1..pages.len() - 1, 1);
                            // From the first page's top (an empty list follows its end as it grows).
                            if pages.len() == 1 {
                                list.scroll_to(gpui::ListOffset { item_ix: 0, offset_in_item: px(0.) });
                            }
                        }
                        None => *failed = true,
                    }
                    cx.notify();
                    true
                });
                if !matches!(more, Ok(true)) {
                    break;
                }
            }
        })
        .detach();
        Shown::Pdf { list: ListState::new(0, ListAlignment::Top, px(1200.)), pages: vec![], failed: false }
    }

    /// Leaves what's shown: a video stops where it is, a handler is let go.
    fn leave(&mut self, cx: &mut Context<Self>) {
        if let Shown::Video(p, _) = &self.shown {
            p.update(cx, |p, cx| p.pause(cx));
        }
        if let Some(icon) = self.icon.take() {
            cx.drop_image(icon, None);
        }
        self.hosted = None;
        self.placed = None;
        self.shown = Shown::Icon;
    }

    fn show(&mut self, files: Vec<PathBuf>, at: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.leave(cx);
        self.files = files;
        self.at = at;
        self.enter(window, cx);
        window.focus(&self.focus, cx);
    }

    fn go(&mut self, by: isize, window: &mut Window, cx: &mut Context<Self>) {
        let to = self.at as isize + by;
        if to < 0 || to as usize >= self.files.len() {
            return;
        }
        self.leave(cx);
        self.at = to as usize;
        self.enter(window, cx);
    }

    fn close(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.leave(cx);
        window.remove_window();
    }

    fn key(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        match e.keystroke.key.as_str() {
            "escape" | "space" => self.close(window, cx),
            "left" | "up" => self.go(-1, window, cx),
            "right" | "down" => self.go(1, window, cx),
            _ => return,
        }
        cx.stop_propagation();
    }

    /// Starts the file's handler where its room was laid out, or moves it there.
    fn place(&mut self, bounds: Bounds<Pixels>, window: &mut Window, l: &Look) {
        let k = window.scale_factor();
        let r = [
            (f32::from(bounds.left()) * k) as i32,
            (f32::from(bounds.top()) * k) as i32,
            (f32::from(bounds.right()) * k) as i32,
            (f32::from(bounds.bottom()) * k) as i32,
        ];
        if self.placed == Some(r) {
            return;
        }
        self.placed = Some(r);
        if let Some(h) = &self.hosted {
            h.place(r);
            return;
        }
        let Some(parent) = crate::platform::appkit::hwnd(window) else { return };
        let rgb = |c: gpui::Hsla| {
            let c = gpui::Rgba::from(c);
            ((c.r * 255.) as u32) << 16 | ((c.g * 255.) as u32) << 8 | (c.b * 255.) as u32
        };
        match Hosted::open(&self.path(), parent as isize, r, rgb(l.bg), rgb(l.ink)) {
            Ok(h) => self.hosted = Some(h),
            Err(e) => {
                log::warn!("Preview {}: {e}", self.path().display());
                self.shown = Shown::Icon;
            }
        }
    }

    /// The strip along the top: the file's name and where it is among them, Open, and the
    /// window's keys.
    fn strip(&self, l: &Look, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let path = self.path();
        let count = (self.files.len() > 1).then(|| format!("{} of {}", self.at + 1, self.files.len()));
        let open = switch_ui::kit::no_drag(switch_ui::kit::button("open", switch_ui::kit::Btn::Key, true, l))
            .on_click(move |_, _, cx| cx.open_with_system(&path))
            .child("Open");
        switch_ui::kit::drags(div().id("strip"), "preview-strip", window, cx)
            .flex()
            .flex_none()
            .items_center()
            .h(u(30.))
            .pl(u(12.))
            .bg(l.bg)
            .border_b(px(l.w1))
            .border_color(l.line1)
            .child(div().min_w_0().truncate().text_size(u(13.)).font_weight(gpui::FontWeight::MEDIUM).text_color(l.ink).child(name_of(&self.files[self.at])))
            .children(count.map(|c| div().flex_none().ml(u(8.)).text_size(u(12.)).text_color(l.ink2).child(c)))
            .child(div().ml_auto().pl(u(12.)).flex().items_center().child(open))
            .child(switch_ui::kit::caption_keys(window, l))
            .into_any_element()
    }

    /// The file as itself: its icon, name and size, and Open.
    fn itself(&self, l: &Look, why: Option<&str>) -> AnyElement {
        let path = self.path();
        let size = std::fs::metadata(&path).map(|m| size_of_file(m.len())).unwrap_or_default();
        let open = switch_ui::kit::button("open-big", switch_ui::kit::Btn::Key, true, l).on_click(move |_, _, cx| cx.open_with_system(&path)).child("Open");
        div()
            .size_full()
            .flex()
            .flex_col()
            .items_center()
            .justify_center()
            .gap(u(10.))
            .children(self.icon.clone().map(|i| img(ImageSource::Render(i)).size(u(128.))))
            .child(div().max_w(u(560.)).text_center().text_size(u(15.)).font_weight(gpui::FontWeight::SEMIBOLD).text_color(l.ink).child(name_of(&self.files[self.at])))
            .child(div().text_size(u(12.)).text_color(l.ink2).child(size))
            .children(why.map(|w| div().text_size(u(12.)).text_color(l.ink2).child(w.to_string())))
            .child(div().mt(u(6.)).child(open))
            .into_any_element()
    }
}

/// "12 KB", "3.4 MB", as Explorer writes a size.
fn size_of_file(bytes: u64) -> String {
    let b = bytes as f64;
    match bytes {
        0..1024 => format!("{bytes} bytes"),
        1024..1_048_576 => format!("{:.0} KB", b / 1024.),
        1_048_576..1_073_741_824 => format!("{:.1} MB", b / 1_048_576.),
        _ => format!("{:.1} GB", b / 1_073_741_824.),
    }
}

/// A file's lines, when it's text (UTF-8, or close to it, and no NULs in its start); at most
/// MOST_TEXT of it.
fn text_of(path: &Path) -> Option<Vec<SharedString>> {
    use std::io::Read;
    let mut bytes = vec![];
    std::fs::File::open(path).ok()?.take(MOST_TEXT as u64).read_to_end(&mut bytes).ok()?;
    let head = &bytes[..bytes.len().min(8192)];
    if head.contains(&0) {
        return None;
    }
    let text = String::from_utf8_lossy(&bytes);
    // Mostly not text: Windows-1252 and the like read as UTF-8 come out with a few, not many.
    let bad = text.chars().take(8192).filter(|c| *c == '\u{FFFD}').count();
    if bad * 50 > text.chars().take(8192).count().max(1) {
        return None;
    }
    Some(text.trim_start_matches('\u{FEFF}').lines().map(|l| SharedString::from(l.replace('\t', "    "))).collect())
}

impl Render for Preview {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let l = Look::get(cx);
        let strip = self.strip(&l, window, cx);
        let path = self.path();
        let weak = cx.entity().downgrade();
        let body: AnyElement = match &self.shown {
            Shown::Picture => {
                let itself = self.itself(&l, None);
                let fallback = Rc::new(std::cell::RefCell::new(Some(itself)));
                div()
                    .size_full()
                    .p(u(16.))
                    .child(img(path.clone()).size_full().object_fit(ObjectFit::Contain).with_fallback(move || fallback.borrow_mut().take().unwrap_or_else(|| div().into_any_element())))
                    .into_any_element()
            }
            Shown::Video(player, _) if player.read(cx).failed() => self.itself(&l, Some("Windows can't play this video")),
            Shown::Video(player, _) => {
                let player = player.clone();
                Player::draw(&player, window, cx);
                let (frame, _) = player.read(cx).frame();
                let keys = media::controls(&player, &l, window, cx);
                let toggled = player.clone();
                div()
                    .size_full()
                    .flex()
                    .flex_col()
                    .bg(l.black)
                    .child(
                        div()
                            .id("picture")
                            .flex_1()
                            .min_h_0()
                            .on_click(move |_, _, cx| toggled.update(cx, |p, cx| p.toggle(cx)))
                            .children(frame.map(|f| surface(f).size_full().object_fit(ObjectFit::Contain))),
                    )
                    .child(
                        div()
                            .flex_none()
                            .flex()
                            .justify_center()
                            .p(u(12.))
                            .child(div().w(px(640.)).max_w_full().h(u(40.)).flex().items_center().gap(u(10.)).px(u(12.)).rounded(u(18.)).border_1().border_color(l.line1).bg(l.bg).text_color(l.ink).children(keys)),
                    )
                    .into_any_element()
            }
            Shown::Sound => {
                let route = path.to_string_lossy().to_string();
                let player = media::audio_player(&route, "", &name_of(&path), Rc::new(|_, _| {}), window, cx);
                div()
                    .size_full()
                    .flex()
                    .flex_col()
                    .items_center()
                    .justify_center()
                    .gap(u(16.))
                    .children(self.icon.clone().map(|i| img(ImageSource::Render(i)).size(u(128.))))
                    .child(div().w(u(420.)).max_w_full().flex().justify_center().child(player))
                    .into_any_element()
            }
            Shown::Pdf { list: state, pages, failed } => {
                if *failed && pages.is_empty() {
                    self.itself(&l, None)
                } else {
                    let pages = pages.clone();
                    // Each page as wide as the window has room for, up to a reading width.
                    let wide = (window.viewport_size().width - u(48.).to_pixels(window.rem_size())).min(u(880.).to_pixels(window.rem_size()));
                    div()
                        .size_full()
                        .bg(l.hover)
                        .child(
                            list(state.clone(), move |i, _, _| {
                                let page = pages.get(i).cloned();
                                div()
                                    .w_full()
                                    .flex()
                                    .justify_center()
                                    .px(u(24.))
                                    .py(u(10.))
                                    .children(page.map(|(p, shape)| div().w(wide).h(wide * shape).flex_none().border_1().border_color(l.line1).bg(gpui::white()).child(img(p).size_full())))
                                    .into_any_element()
                            })
                            .size_full(),
                        )
                        .into_any_element()
                }
            }
            Shown::Text(state, lines) => {
                let lines = lines.clone();
                div()
                    .size_full()
                    .py(u(10.))
                    .font_family(MONO)
                    .text_size(u(12.))
                    .line_height(u(18.))
                    .text_color(l.ink)
                    .child(list(state.clone(), move |i, _, _| div().px(u(16.)).child(lines[i].clone()).into_any_element()).size_full())
                    .into_any_element()
            }
            Shown::Model(view) => div().size_full().child(view.clone()).into_any_element(),
            Shown::Handler => canvas(
                move |bounds, window, cx| {
                    let _ = weak.update(cx, |v, _| v.place(bounds, window, &l));
                },
                |_, _, _, _| {},
            )
            .size_full()
            .into_any_element(),
            Shown::Icon => self.itself(&l, None),
        };
        div()
            .id("preview")
            .track_focus(&self.focus)
            .size_full()
            .flex()
            .flex_col()
            .bg(l.bg)
            .font_family(SANS)
            .text_color(l.ink)
            .on_key_down(cx.listener(Self::key))
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, cx| window.focus(&this.focus, cx)))
            .child(strip)
            .child(div().flex_1().min_h_0().relative().child(body))
    }
}
