//! What a widget draws by hand (`Ui::canvas`): outlines and words, back to front. What gpui fills is
//! gpui's: a flat colour, two stops straight across or down, words set upright. The rest (more stops, a
//! radial or a conic, words turned or stretched) is drawn into a picture at the window's own scale with
//! tiny-skia, words from their glyphs' outlines, laid at its place among the others.

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use gpui::{AnyElement, App, Bounds, ContentMask, Corners, FontWeight, Hsla, IntoElement, PathBuilder, Pixels, RenderImage, SharedString, Styled, TextRun, Window, canvas, point, px, size};
use switch_ui::look::{MONO, SANS};
use switch_view::ui::{Base, Drawing, Family, Frame, Ink, Op};
use switch_view::view::{TextAlign, View};
use tiny_skia as sk;

use super::draw::{Pen, color};

const SERIF: &str = if cfg!(target_os = "macos") { "New York" } else { "Georgia" };
const ROUNDED: &str = if cfg!(target_os = "macos") { ".AppleSystemUIFontRounded" } else { "Segoe UI Variable" };
/// Pictures between what gpui draws, at most: past it, all of it is one.
const LAYERS: usize = 6;

/// A canvas as it was last drawn.
#[derive(Default)]
struct Drawn {
    /// What it was drawn for: its `seq`, its box, the window's scale, the theme's side.
    at: Option<(u32, [f32; 2], f32, bool)>,
    ops: Vec<Layer>,
    again: Option<f64>,
    /// How long it's run in sight, and since when.
    ran: f64,
    since: Option<Instant>,
    when: Option<Instant>,
    waiting: Option<gpui::Task<()>>,
}

enum Layer {
    Op(Op),
    /// A picture, and where it goes in the box.
    Picture(Arc<RenderImage>, [f32; 4]),
}

pub fn canvas_of(v: &View, seq: u32, p: &Pen, window: &mut Window, cx: &mut App) -> AnyElement {
    let st = p.at(&v.id).state("canvas", window, cx, |_, _| Drawn::default());
    let (p, id) = (p.clone(), v.id.clone());
    canvas(
        |_, _, _| {},
        move |b, _, window, cx| {
            if b.size.width <= px(0.) || b.size.height <= px(0.) {
                return;
            }
            let sight = window.content_mask().bounds.intersects(&b);
            if !sight {
                st.update(cx, |d, _| d.since = None);
                return;
            }
            let zoom = p.look.zoom;
            let room = [f32::from(b.size.width) / zoom, f32::from(b.size.height) / zoom];
            let scale = window.scale_factor() * zoom;
            let at = (seq, room, scale, p.look.dark);
            let due = {
                let d = st.read(cx);
                d.at != Some(at) || d.again.is_some_and(|ms| d.when.is_none_or(|w| w.elapsed().as_secs_f64() * 1000. >= ms - 1.))
            };
            if due {
                let t = st.update(cx, |d, _| {
                    let now = Instant::now();
                    if let Some(s) = d.since.replace(now) {
                        d.ran += (now - s).as_secs_f64();
                    }
                    d.ran
                });
                let frame = Frame { t, w: room[0], h: room[1], scale };
                let Ok(drawing) = p.me.update(cx, |h, cx| h.canvas(&id, frame, cx)) else { return };
                let Drawing { ops, again } = drawing;
                let ops = layers(ops, room, scale, window);
                let old = st.update(cx, |d, _| {
                    (d.at, d.again, d.when) = (Some(at), again, Some(Instant::now()));
                    d.waiting = None;
                    std::mem::replace(&mut d.ops, ops)
                });
                for l in old {
                    if let Layer::Picture(i, _) = l {
                        let _ = window.drop_image(i);
                    }
                }
            }
            window.with_content_mask(Some(ContentMask { bounds: b }), |window| {
                for l in &st.read(cx).ops.iter().map(Shown::of).collect::<Vec<_>>() {
                    l.paint(b, zoom, window, cx);
                }
            });
            match st.read(cx).again {
                Some(ms) if ms < 12. => window.request_animation_frame(),
                Some(ms) if st.read(cx).waiting.is_none() => {
                    let me = p.me.clone();
                    st.update(cx, |d, cx| {
                        d.waiting = Some(cx.spawn(async move |this, cx| {
                            cx.background_executor().timer(Duration::from_secs_f64(ms.min(86_400_000.) / 1000.)).await;
                            this.update(cx, |d, _| d.waiting = None).ok();
                            me.update(cx, |_, cx| cx.notify()).ok();
                        }));
                    });
                }
                _ => {}
            }
        },
    )
    .absolute()
    .top_0()
    .left_0()
    .size_full()
    .into_any_element()
}

/// One layer out of its state, to paint with the app at hand.
enum Shown {
    Op(Op),
    Picture(Arc<RenderImage>, [f32; 4]),
}

impl Shown {
    fn of(l: &Layer) -> Shown {
        match l {
            Layer::Op(o) => Shown::Op(o.clone()),
            Layer::Picture(i, at) => Shown::Picture(i.clone(), *at),
        }
    }

    fn paint(&self, b: Bounds<Pixels>, zoom: f32, window: &mut Window, cx: &mut App) {
        match self {
            Shown::Op(Op::Fill { d, ink, alpha }) => fill(d, ink, alpha.unwrap_or(1.), b, zoom, window),
            Shown::Op(o @ Op::Text { .. }) => words(o, b, zoom, window, cx),
            Shown::Picture(i, [x, y, w, h]) => {
                let at = Bounds::new(b.origin + point(px(x * zoom), px(y * zoom)), size(px(w * zoom), px(h * zoom)));
                let _ = window.paint_image(at, at, Corners::default(), i.clone(), 0, false);
            }
        }
    }
}

/// Whether gpui draws it as it is.
fn plain(op: &Op) -> bool {
    match op {
        Op::Fill { ink, .. } => match ink {
            Ink::Flat(_) => true,
            Ink::Linear { linear, stops, m } => straight(*linear, stops, *m).is_some(),
            _ => false,
        },
        Op::Text { width, m, ink, .. } => width.is_none() && m[1] == 0. && m[2] == 0. && m[0] == m[3] && m[0] > 0. && matches!(ink, Ink::Flat(_)),
    }
}

/// Two stops straight across or down: where it begins and ends, in the canvas's points, and which way.
fn straight<S>([x1, y1, x2, y2]: [f32; 4], stops: &[(f32, S)], m: [f32; 6]) -> Option<(bool, f32, f32)> {
    let [(a, _), (b, _)] = stops else { return None };
    let on = |x: f32, y: f32| (m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]);
    let skewed = (m[1] != 0. || m[2] != 0.) && (m[0] != 0. || m[3] != 0.);
    if skewed || b <= a {
        return None;
    }
    let along = |t: f32| on(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t);
    let ((ax, ay), (bx, by)) = (along(*a), along(*b));
    if (ay - by).abs() < 0.01 && (ax - bx).abs() > 0.01 {
        Some((true, ax, bx))
    } else if (ax - bx).abs() < 0.01 && (ay - by).abs() > 0.01 {
        Some((false, ay, by))
    } else {
        None
    }
}

/// The ops as gpui takes them, those it can't drawn into pictures: each run of them one.
fn layers(ops: Vec<Op>, room: [f32; 2], scale: f32, window: &Window) -> Vec<Layer> {
    let runs = ops.iter().map(plain).fold((0, true), |(n, was), now| (n + usize::from(was && !now), now)).0;
    if runs > LAYERS {
        return raster(&ops, room, scale, window).into_iter().collect();
    }
    let mut out = vec![];
    let mut run: Vec<Op> = vec![];
    for op in ops {
        if plain(&op) {
            if !run.is_empty() {
                out.extend(raster(&std::mem::take(&mut run), room, scale, window));
            }
            out.push(Layer::Op(op));
        } else {
            run.push(op);
        }
    }
    if !run.is_empty() {
        out.extend(raster(&run, room, scale, window));
    }
    out
}

/// An outline's steps, one at a time.
fn steps(d: &[f32], mut each: impl FnMut(u8, &[f32])) {
    let mut i = 0;
    while i < d.len() {
        let (kind, n) = match d[i] as i32 {
            0 => (0, 2),
            1 => (1, 2),
            2 => (2, 6),
            _ => (3, 0),
        };
        let Some(at) = d.get(i + 1..i + 1 + n) else { return };
        if at.iter().all(|x| x.is_finite()) {
            each(kind, at);
        }
        i += 1 + n;
    }
}

fn fill(d: &[f32], ink: &Ink, alpha: f32, b: Bounds<Pixels>, zoom: f32, window: &mut Window) {
    let rule = gpui::FillOptions { fill_rule: gpui::FillRule::NonZero };
    let mut path = PathBuilder::fill().with_style(gpui::PathStyle::Fill(rule));
    let at = |x: f32, y: f32| b.origin + point(px(x * zoom), px(y * zoom));
    let (mut least, mut most) = ([f32::MAX; 2], [f32::MIN; 2]);
    let mut open = false;
    steps(d, |kind, s| {
        for xy in s.as_chunks::<2>().0 {
            for i in 0..2 {
                least[i] = least[i].min(xy[i]);
                most[i] = most[i].max(xy[i]);
            }
        }
        match kind {
            0 => {
                if open {
                    path.close();
                }
                path.move_to(at(s[0], s[1]));
                open = true;
            }
            _ if !open => {}
            1 => path.line_to(at(s[0], s[1])),
            2 => path.cubic_bezier_to(at(s[4], s[5]), at(s[0], s[1]), at(s[2], s[3])),
            _ => {
                path.close();
                open = false;
            }
        }
    });
    if open {
        path.close();
    }
    let Ok(path) = path.build() else { return };
    match ink {
        Ink::Flat(c) => {
            if let Some(c) = color(c) {
                window.paint_path(path, c.opacity(alpha));
            }
        }
        Ink::Linear { linear, stops, m } => {
            let Some((across, from, to)) = straight(*linear, stops, *m) else { return };
            let (Some(c1), Some(c2)) = (color(&stops[0].1), color(&stops[1].1)) else { return };
            // gpui's runs over the path's own box.
            let i = usize::from(!across);
            let (lo, room) = (least[i], (most[i] - least[i]).max(0.001));
            let (mut p1, mut p2) = ((from - lo) / room, (to - lo) / room);
            let (mut c1, mut c2) = (c1.opacity(alpha), c2.opacity(alpha));
            let mut angle = if across { 90. } else { 180. };
            if p1 > p2 {
                (p1, p2, c1, c2, angle) = (1. - p1, 1. - p2, c1, c2, angle + 180.);
            }
            window.paint_path(path, gpui::linear_gradient(angle, gpui::linear_color_stop(c1, p1), gpui::linear_color_stop(c2, p2)));
        }
        _ => {}
    }
}

fn family(f: Family) -> &'static str {
    match f {
        Family::Sans => SANS,
        Family::Mono => MONO,
        Family::Serif => SERIF,
        Family::Rounded => ROUNDED,
    }
}

fn shaped(t: &str, size: f32, weight: u16, f: Family, c: Hsla, window: &Window) -> gpui::ShapedLine {
    let t = t.replace(['\n', '\r', '\t'], " ");
    let font = gpui::Font { family: family(f).into(), features: Default::default(), fallbacks: None, weight: FontWeight(f32::from(weight)), style: Default::default() };
    let run = TextRun { len: t.len(), font, color: c, background_color: None, underline: None, strikethrough: None };
    window.text_system().shape_line(SharedString::from(t), px(size), &[run], None)
}

/// Where a line's first glyph and baseline are, from its own point.
fn origin(align: TextAlign, base: Base, width: f32, ascent: f32, descent: f32) -> (f32, f32) {
    let x = match align {
        TextAlign::Start => 0.,
        TextAlign::Center => -width / 2.,
        TextAlign::End => -width,
    };
    let y = match base {
        Base::Alphabetic => 0.,
        Base::Middle => (ascent - descent) / 2.,
        Base::Top => ascent,
        Base::Bottom => -descent,
    };
    (x, y)
}

fn words(op: &Op, b: Bounds<Pixels>, zoom: f32, window: &mut Window, cx: &mut App) {
    let Op::Text { t, size, weight, family, align, base, m, ink: Ink::Flat(c), alpha, .. } = op else { return };
    let Some(c) = color(c) else { return };
    let line = shaped(t, size * m[0] * zoom, *weight, *family, c.opacity(alpha.unwrap_or(1.)), window);
    let (x, y) = origin(*align, *base, line.width.into(), line.ascent.into(), line.descent.into());
    let at = b.origin + point(px(m[4] * zoom + x), px(m[5] * zoom + y) - line.ascent);
    let _ = line.paint(at, line.ascent + line.descent, gpui::TextAlign::Left, None, window, cx);
}

// ---------------------------------------------------------------- pictures

fn sk_color(c: Hsla) -> sk::Color {
    let c = gpui::Rgba::from(c);
    let f = |v: f32| v.clamp(0., 1.);
    sk::Color::from_rgba(f(c.r), f(c.g), f(c.b), f(c.a)).unwrap_or(sk::Color::TRANSPARENT)
}

fn sk_matrix(m: [f32; 6]) -> sk::Transform {
    sk::Transform::from_row(m[0], m[1], m[2], m[3], m[4], m[5])
}

fn shader(ink: &Ink, alpha: f32) -> Option<sk::Shader<'static>> {
    fn run<S: AsRef<str>>(all: &[(f32, S)], alpha: f32) -> Vec<sk::GradientStop> {
        all.iter().filter_map(|(at, c)| Some(sk::GradientStop::new(at.clamp(0., 1.), sk_color(color(c.as_ref())?.opacity(alpha))))).collect()
    }
    let pad = sk::SpreadMode::Pad;
    let at = |x: f32, y: f32| sk::Point::from_xy(x, y);
    match ink {
        Ink::Flat(c) => Some(sk::Shader::SolidColor(sk_color(color(c)?.opacity(alpha)))),
        Ink::Linear { linear: [x1, y1, x2, y2], stops: s, m } => sk::LinearGradient::new(at(*x1, *y1), at(*x2, *y2), run(s, alpha), pad, sk_matrix(*m)),
        Ink::Radial { radial: [cx, cy, r, fx, fy, fr], stops: s, m } => sk::RadialGradient::new(at(*fx, *fy), fr.max(0.), at(*cx, *cy), r.max(0.), run(s, alpha), pad, sk_matrix(*m)),
        Ink::Conic { conic: [cx, cy, angle], stops: s, m } => {
            let from = angle.to_degrees();
            // Turned to its angle about its own point.
            let turn = sk::Transform::from_rotate_at(from, *cx, *cy).post_concat(sk_matrix(*m));
            sk::SweepGradient::new(at(*cx, *cy), 0., 360., run(s, alpha), pad, turn)
        }
    }
}

/// Ops drawn into one picture, cut to what they take of the box.
fn raster(ops: &[Op], room: [f32; 2], scale: f32, window: &Window) -> Option<Layer> {
    let shapes: Vec<(sk::Path, sk::Shader)> = ops
        .iter()
        .filter_map(|op| match op {
            Op::Fill { d, ink, alpha } => Some((outline(d)?, shader(ink, alpha.unwrap_or(1.))?)),
            Op::Text { t, size, weight, family, align, base, width, m, ink, alpha } => {
                let line = shaped(t, *size, *weight, *family, gpui::black(), window);
                let own = f32::from(line.width).max(0.001);
                let stretch = width.map_or(1., |w| w / own);
                let (x, y) = origin(*align, *base, own * stretch, line.ascent.into(), line.descent.into());
                let path = glyphs(&line, *size, *weight, *family)?;
                let path = path.transform(sk::Transform::from_scale(stretch, 1.).post_translate(x, y))?;
                // Its ink is the canvas's, not the words' own: only the outline is turned.
                Some((path.transform(sk_matrix(*m))?, shader(ink, alpha.unwrap_or(1.))?))
            }
        })
        .collect();
    let all = shapes.iter().map(|(p, _)| p.bounds()).reduce(|a, b| sk::Rect::from_ltrb(a.left().min(b.left()), a.top().min(b.top()), a.right().max(b.right()), a.bottom().max(b.bottom())).unwrap_or(a))?;
    let px_of = |v: f32, most: f32| (v.clamp(0., most) * scale).round();
    let (x, y) = ((px_of(all.left(), room[0]) - 1.).max(0.), (px_of(all.top(), room[1]) - 1.).max(0.));
    let (w, h) = ((px_of(all.right(), room[0]) + 1. - x) as u32, (px_of(all.bottom(), room[1]) + 1. - y) as u32);
    let mut map = sk::Pixmap::new(w.clamp(1, 8192), h.clamp(1, 8192))?;
    let to = sk::Transform::from_scale(scale, scale).post_translate(-x, -y);
    for (path, shader) in shapes {
        let paint = sk::Paint { shader, anti_alias: true, ..Default::default() };
        map.fill_path(&path, &paint, sk::FillRule::Winding, to, None);
    }
    let at = [x / scale, y / scale, map.width() as f32 / scale, map.height() as f32 / scale];
    Some(Layer::Picture(picture(map.width(), map.height(), map.take()), at))
}

/// gpui's picture from premultiplied RGBA: BGRA, its colours whole.
fn picture(w: u32, h: u32, mut px: Vec<u8>) -> Arc<RenderImage> {
    for p in px.as_chunks_mut::<4>().0 {
        p.swap(0, 2);
        whole(p);
    }
    let frame = image::Frame::new(image::RgbaImage::from_raw(w, h, px).expect("its size"));
    Arc::new(RenderImage::new(vec![frame]))
}

/// A premultiplied pixel's colours made whole.
pub fn whole(p: &mut [u8]) {
    let a = u32::from(p[3]);
    if a > 0 && a < 255 {
        for c in &mut p[..3] {
            *c = ((u32::from(*c) * 255 + a / 2) / a).min(255) as u8;
        }
    }
}

fn outline(d: &[f32]) -> Option<sk::Path> {
    let mut path = sk::PathBuilder::new();
    let mut begun = false;
    steps(d, |kind, s| match kind {
        0 => {
            path.move_to(s[0], s[1]);
            begun = true;
        }
        _ if !begun => {}
        1 => path.line_to(s[0], s[1]),
        2 => path.cubic_to(s[0], s[1], s[2], s[3], s[4], s[5]),
        _ => path.close(),
    });
    path.finish()
}

/// The system's fonts, read the first time words are turned or stretched.
struct Fonts {
    all: fontdb::Database,
    /// The face a family has at a weight, and the ones a letter it lacks was found in.
    faces: HashMap<(Family_, u16), Vec<fontdb::ID>>,
}
type Family_ = u8;

thread_local! {
    static FONTS: RefCell<Option<Fonts>> = const { RefCell::new(None) };
}

fn faces(f: Family, weight: u16) -> Vec<fontdb::ID> {
    FONTS.with(|fonts| {
        let mut fonts = fonts.borrow_mut();
        let fonts = fonts.get_or_insert_with(|| {
            let mut all = fontdb::Database::new();
            all.load_system_fonts();
            Fonts { all, faces: HashMap::new() }
        });
        if let Some(ids) = fonts.faces.get(&(f as u8, weight)) {
            return ids.clone();
        }
        let sans: &[&str] = &["System Font", ".SF NS", "SF Pro", "Segoe UI Variable", "Segoe UI", "Helvetica Neue", "Arial"];
        let own: &[&str] = match f {
            Family::Sans => &[],
            Family::Mono => &["Menlo", "Consolas"],
            Family::Serif => &["New York", ".New York", "Georgia", "Times New Roman"],
            Family::Rounded => &[".SF NS Rounded", "SF Pro Rounded", "SF Compact Rounded"],
        };
        let more: &[&str] = &["Apple Symbols", "PingFang SC", "Hiragino Sans", "Arial Unicode MS", "Segoe UI Symbol", "Microsoft YaHei"];
        let ids: Vec<fontdb::ID> = own.iter().chain(sans).chain(more).filter_map(|n| fonts.all.query(&fontdb::Query { families: &[fontdb::Family::Name(n)], weight: fontdb::Weight(weight), ..Default::default() })).collect();
        fonts.faces.insert((f as u8, weight), ids.clone());
        ids
    })
}

/// A line's outline, each letter where the app's own setting has it, its baseline at 0.
fn glyphs(line: &gpui::ShapedLine, size: f32, weight: u16, f: Family) -> Option<sk::Path> {
    let ids = faces(f, weight);
    let mut path = sk::PathBuilder::new();
    let letters = line.runs.iter().flat_map(|r| r.glyphs.iter()).filter_map(|g| Some((line.text.get(g.index..)?.chars().next()?, f32::from(g.position.x))));
    for (c, x) in letters.filter(|(c, _)| !c.is_whitespace()) {
        ids.iter().any(|id| {
            FONTS.with(|fonts| {
                let fonts = fonts.borrow();
                fonts.as_ref()?.all.with_face_data(*id, |data, index| {
                    let mut face = ttf_parser::Face::parse(data, index).ok()?;
                    let glyph = face.glyph_index(c)?;
                    face.set_variation(ttf_parser::Tag::from_bytes(b"wght"), f32::from(weight));
                    face.set_variation(ttf_parser::Tag::from_bytes(b"opsz"), size);
                    let mut pen = Outline { path: &mut path, k: size / f32::from(face.units_per_em()), x };
                    face.outline_glyph(glyph, &mut pen).map(|_| ())
                })?
            })
            .is_some()
        });
    }
    path.finish()
}

struct Outline<'a> {
    path: &'a mut sk::PathBuilder,
    k: f32,
    x: f32,
}

impl ttf_parser::OutlineBuilder for Outline<'_> {
    fn move_to(&mut self, x: f32, y: f32) {
        self.path.move_to(self.x + x * self.k, -y * self.k);
    }
    fn line_to(&mut self, x: f32, y: f32) {
        self.path.line_to(self.x + x * self.k, -y * self.k);
    }
    fn quad_to(&mut self, x1: f32, y1: f32, x: f32, y: f32) {
        self.path.quad_to(self.x + x1 * self.k, -y1 * self.k, self.x + x * self.k, -y * self.k);
    }
    fn curve_to(&mut self, x1: f32, y1: f32, x2: f32, y2: f32, x: f32, y: f32) {
        self.path.cubic_to(self.x + x1 * self.k, -y1 * self.k, self.x + x2 * self.k, -y2 * self.k, self.x + x * self.k, -y * self.k);
    }
    fn close(&mut self) {
        self.path.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAME: [f32; 6] = [1., 0., 0., 1., 0., 0.];

    fn two(a: &str, b: &str) -> Vec<(f32, String)> {
        vec![(0., a.into()), (1., b.into())]
    }

    #[test]
    fn two_stops_straight_across_are_gpuis_and_the_rest_a_picture() {
        assert_eq!(straight([0., 0., 100., 0.], &two("#fff", "#000"), SAME), Some((true, 0., 100.)));
        assert_eq!(straight([0., 10., 0., 60.], &two("#fff", "#000"), [2., 0., 0., 2., 0., 5.]), Some((false, 25., 125.)));
        assert_eq!(straight([0., 0., 100., 50.], &two("#fff", "#000"), SAME), None);
        assert_eq!(straight([0., 0., 100., 0.], &two("#fff", "#000")[..1], SAME), None);
    }

    #[test]
    fn a_pixels_colour_is_whole_again() {
        let mut p = [64, 0, 128, 128];
        whole(&mut p);
        assert_eq!(p, [128, 0, 255, 128]);
    }

    #[test]
    fn an_outline_is_read_step_by_step() {
        let mut got = vec![];
        steps(&[0., 1., 2., 2., 1., 1., 2., 2., 3., 3., 3., 1., 9.], |k, s| got.push((k, s.len())));
        assert_eq!(got, vec![(0, 2), (2, 6), (3, 0)]);
    }
}
