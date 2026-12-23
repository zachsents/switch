//! Video and sound played in place on Windows: `media.rs`'s calls and look (the Mac's, on
//! AVFoundation), played by Media Foundation's media engine (`platform/media_engine.rs`). A video's
//! frames come back as gpui pictures (gpui's surface is the Mac's alone), the newest drawn as the
//! window draws. Each player is kept by its address in one registry, so a list drawing its rows
//! afresh every frame finds the same one (the full screen's too, `viewer.rs`), and one plays at a
//! time across the app: one starting pauses the one playing.

use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use gpui::{
    AnyElement, App, AppContext, Bounds, Context, Entity, FontFeatures, ImageSource, InteractiveElement, IntoElement,
    MouseButton, ObjectFit, ParentElement, PathBuilder, Pixels, Render, RenderImage, Rems, StatefulInteractiveElement,
    Styled, StyledImage, Task, WeakEntity, Window, WindowBounds, WindowOptions, canvas, div, img, point, prelude::*, px,
    size, svg,
};
use ui_sdk::components::button::{Button, ButtonOptions};
use ui_sdk::components::slider::{Slider, SliderOptions};
use ui_sdk::kernel::ActionOutcome;

use crate::chat::key_look;
use crate::widgets::basic::controls::{SLIDE, SLOT, slide, slot_shadows};
use switch_ui::look::{Look, u};
use crate::net::Net;
use crate::platform::media_engine::{Ask, Engine};

/// How often a player reads where it's at while it plays or loads: the media element's
/// `timeupdate`. Frames come on the window's own frames instead.
const TICK: Duration = Duration::from_millis(100);

pub use crate::media_glyphs::glyph;

/// A video's frame, as a picture.
pub type Frame = Arc<RenderImage>;

/// Draws a frame, as gpui's surface does a pixel buffer on a Mac.
pub fn surface(frame: Frame) -> gpui::Img {
    img(ImageSource::Render(frame))
}

/// Every player, by what it plays, and the one playing now.
#[derive(Default)]
struct Media {
    players: HashMap<String, Entity<Player>>,
    now: Option<WeakEntity<Player>>,
}

impl gpui::Global for Media {}

/// A video's or a sound's Play or Pause key.
struct Keys {
    play: Entity<Button>,
}

/// A video's or a sound's state, as use-media.ts keeps it: where it's at, how long it is, whether
/// it plays; and the video's latest frame.
pub struct Player {
    engine: Engine,
    video: bool,
    frame: Option<Frame>,
    /// How many frames the engine had made when this one was taken.
    frames: u64,
    /// The picture's own size, once it's known.
    natural: Option<(f32, f32)>,
    pub at: f64,
    pub length: f64,
    pub playing: bool,
    /// It can't play (a kind of file Windows has no decoder for, a network error).
    failed: bool,
    ticking: bool,
    ticker: Option<Task<()>>,
    keys: Option<Keys>,
    track: Option<Entity<Slider<f64>>>,
    /// The length the track was last told.
    track_length: f64,
    /// A sound's loudness, as a media element's controls set it: silenced, and how loud (0 to 1).
    muted: bool,
    volume: f64,
    mute_key: Option<Entity<Button>>,
    loudness: Option<Entity<Slider<f64>>>,
}

/// Where a player fetches from: a route on the core (`/blobs/<hash>`) under its type and name with
/// the credential, as `blobUrl` makes one; an http address or a file as it is.
fn address_of(route: &str, kind: &str, name: &str, cx: &App) -> Option<String> {
    if route.starts_with("http://") || route.starts_with("https://") {
        return Some(route.to_string());
    }
    // A file being sent whose bytes aren't linked yet (`own.rs`) has nowhere to play from yet.
    if route.starts_with("own:") {
        return None;
    }
    if !route.starts_with("/blobs/") {
        return Some(route.to_string());
    }
    // One sent from here plays from its file on this machine.
    if let Some(at) = blob_of(route).and_then(crate::own::of_blob) {
        return Some(at.to_string_lossy().to_string());
    }
    cx.global::<Net>().address(route, &[("type", kind), ("name", name)])
}

/// A blob route's hash: "/blobs/<hash>?…".
fn blob_of(route: &str) -> Option<&str> {
    route.strip_prefix("/blobs/").map(|r| r.split(['?', '/']).next().unwrap_or(r))
}

/// The player for `route`, made the first time it's asked for. None while the credential's not in.
fn player_of(route: &str, kind: &str, name: &str, video: bool, cx: &mut App) -> Option<Entity<Player>> {
    let key = format!("{}{route}", if video { "video " } else { "sound " });
    if !cx.has_global::<Media>() {
        cx.set_global(Media::default());
    }
    if let Some(p) = cx.global::<Media>().players.get(&key) {
        return Some(p.clone());
    }
    // One sent from here goes on as the player it had while it was being sent.
    let sent = blob_of(route).and_then(crate::own::of_blob).map(|at| format!("{}{}", if video { "video " } else { "sound " }, at.to_string_lossy()));
    if let Some(p) = sent.and_then(|k| cx.global::<Media>().players.get(&k).cloned()) {
        cx.global_mut::<Media>().players.insert(key, p.clone());
        return Some(p);
    }
    let url = address_of(route, kind, name, cx)?;
    let player = cx.new(|cx| Player::new(url, video, cx));
    cx.global_mut::<Media>().players.insert(key, player.clone());
    Some(player)
}

impl Player {
    fn new(url: String, video: bool, cx: &mut Context<Self>) -> Self {
        let mut p = Player {
            engine: Engine::open(url, video),
            video,
            frame: None,
            frames: 0,
            natural: None,
            at: 0.,
            length: f64::NAN,
            playing: false,
            failed: false,
            ticking: false,
            ticker: None,
            keys: None,
            track: None,
            track_length: f64::NAN,
            muted: false,
            volume: 1.,
            mute_key: None,
            loudness: None,
        };
        p.keep_ticking(cx);
        p
    }

    fn known(&self) -> bool {
        self.length.is_finite() && self.length > 0.
    }

    /// Reads it on a timer while it plays, loads, or waits for a frame.
    fn keep_ticking(&mut self, cx: &mut Context<Self>) {
        if self.ticking {
            return;
        }
        self.ticking = true;
        self.ticker = Some(cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(TICK).await;
                let more = this.update(cx, |p, cx| p.tick(cx)).unwrap_or(false);
                if !more {
                    break;
                }
            }
        }));
    }

    /// Where it's at and how long it is, read again; a video's first frame once it's had. Says
    /// whether to keep reading.
    fn tick(&mut self, cx: &mut Context<Self>) -> bool {
        let (s, settled) = self.engine.state();
        let before = (self.at, self.length, self.playing, self.frames, self.failed);
        if s.length.is_finite() && s.length > 0. {
            self.length = s.length;
        }
        if s.at.is_finite() {
            self.at = s.at;
        }
        if s.natural.is_some() {
            self.natural = s.natural;
        }
        if s.failed.is_some() && !self.failed {
            self.failed = true;
            log::warn!("Media: {}", s.failed.as_deref().unwrap_or_default());
        }
        // Paused, outside it, once the engine is caught up (else a Play just sent still reads as
        // paused); or it ended, or it can't play.
        if self.playing && ((settled && (s.paused || s.ended)) || self.failed) {
            self.playing = false;
        }
        self.take(&s.frame, s.frames, None, cx);
        if before != (self.at, self.length, self.playing, self.frames, self.failed) {
            cx.notify();
        }
        let waiting = self.video && (self.frame.is_none() || !settled);
        let more = !self.failed && (self.playing || !s.ready || !self.known() || waiting);
        if !more {
            self.ticking = false;
        }
        more
    }

    /// Takes the engine's newest frame, if it's newer than the one shown, letting go of that one
    /// in every window it's drawn in.
    fn take(&mut self, frame: &Option<Frame>, frames: u64, window: Option<&mut Window>, cx: &mut App) {
        if frames == self.frames || frame.is_none() {
            return;
        }
        self.frames = frames;
        if let Some(old) = std::mem::replace(&mut self.frame, frame.clone()) {
            cx.drop_image(old, window);
        }
    }

    /// Plays it or pauses it.
    pub fn toggle(&mut self, cx: &mut Context<Self>) {
        if self.playing { self.pause(cx) } else { self.play(cx) }
    }

    pub fn play(&mut self, cx: &mut Context<Self>) {
        let me = cx.entity();
        let was = cx.global_mut::<Media>().now.replace(me.downgrade());
        if let Some(other) = was.and_then(|w| w.upgrade()).filter(|o| *o != me) {
            other.update(cx, |p, cx| p.pause(cx));
        }
        // A widget's video or sound too: one plays at a time.
        crate::widgets::basic::playback::pause_all();
        if self.failed {
            return;
        }
        // Played at its end, it starts again, as a media element does.
        if self.known() && self.at >= self.length - 0.05 {
            self.engine.ask(Ask::Seek(0.));
            self.at = 0.;
        }
        self.engine.ask(Ask::Play);
        self.playing = true;
        self.keep_ticking(cx);
        cx.notify();
    }

    pub fn pause(&mut self, cx: &mut Context<Self>) {
        self.engine.ask(Ask::Pause);
        self.playing = false;
        cx.notify();
    }

    /// Silenced, or not.
    fn toggle_mute(&mut self, cx: &mut Context<Self>) {
        self.muted = !self.muted;
        self.engine.ask(Ask::Muted(self.muted));
        cx.notify();
    }

    /// How loud, 0 to 1; a sound turned up from nothing is heard again.
    fn set_volume(&mut self, to: f64, cx: &mut Context<Self>) {
        self.volume = to.clamp(0., 1.);
        self.engine.ask(Ask::Volume(self.volume));
        if self.muted && self.volume > 0. {
            self.muted = false;
            self.engine.ask(Ask::Muted(false));
        }
        cx.notify();
    }

    /// Moves it to `to` seconds.
    pub fn seek(&mut self, to: f64, cx: &mut Context<Self>) {
        self.engine.ask(Ask::Seek(to));
        self.at = to;
        if !self.playing && self.video {
            self.keep_ticking(cx);
        }
        cx.notify();
    }

    /// Its keys, made with the window that first draws it.
    fn keys(&mut self, window: &mut Window, cx: &mut Context<Self>) -> &Keys {
        if self.keys.is_none() {
            self.keys = Some(make_keys(cx.entity().downgrade(), window, cx));
        }
        self.keys.as_ref().expect("keys")
    }

    /// Whether it can't play (a kind of file Windows has no decoder for).
    pub fn failed(&self) -> bool {
        self.failed
    }

    /// A video's latest frame, and the picture's own size once it's known.
    pub fn frame(&self) -> (Option<Frame>, Option<(f32, f32)>) {
        (self.frame.clone(), self.natural)
    }

    /// Takes the frame for now while it plays, asking the window for the next.
    pub fn draw(player: &Entity<Player>, window: &mut Window, cx: &mut App) {
        if player.read(cx).playing {
            let (s, _) = player.read(cx).engine.state();
            player.update(cx, |p, cx| p.take(&s.frame, s.frames, Some(window), cx));
            window.request_animation_frame();
        }
    }
}

fn make_keys(player: WeakEntity<Player>, window: &mut Window, cx: &mut App) -> Keys {
    let toggled = player;
    let play = cx.new(|cx| {
        Button::new(
            // After the key's own update, as every key's and field's word here is heard.
            ButtonOptions::default().action(move |_, _, _, cx| {
                let toggled = toggled.clone();
                cx.defer(move |cx| drop(toggled.update(cx, |p, cx| p.toggle(cx))));
                ActionOutcome::Done
            }),
            window,
            cx,
        )
    });
    Keys { play }
}

/// A glyph, 14 px, in the ink around it (`glyph.tsx`).
fn glyph_of(name: &str) -> gpui::Svg {
    svg().path(format!("media/{name}.svg")).flex_none().size(u(14.))
}

/// The key over a video's bottom edge: Play or Pause, on the left; shown while it's paused or under
/// the pointer. The wheel goes on through it to the chat.
fn key_row(keys: &Keys, playing: bool, group: &'static str, l: &Look, cx: &App) -> gpui::Stateful<gpui::Div> {
    let play = key_look(Button::root(&keys.play, cx), l)
        .px(u(6.))
        .aria_label(if playing { "Pause" } else { "Play" })
        .child(glyph_of(if playing { "pause" } else { "play" }).text_color(l.ink));
    div()
        .id("keys")
        .absolute()
        .left(u(6.))
        .right(u(6.))
        .bottom(u(6.))
        .flex()
        .items_center()
        .justify_between()
        .block_mouse_except_scroll()
        .when(playing, |d| d.invisible().group_hover(group, |s| s.visible()))
        .child(play)
}

/// The four corners outside a rounded frame, in the background: gpui's surface has no rounding of
/// its own, so the frame's corners are painted over it.
fn corners(radius: Pixels, color: gpui::Hsla) -> impl IntoElement {
    canvas(
        |_, _, _| {},
        move |b: Bounds<Pixels>, _, window, _| {
            let r = radius.min(b.size.width / 2.).min(b.size.height / 2.);
            // How far a quarter circle's control points sit along its tangents.
            let k = r * 0.447_715;
            let (x0, y0, x1, y1) = (b.left(), b.top(), b.right(), b.bottom());
            let shapes = [
                // Each: the corner, its two ends on the edges, and the two control points between.
                (point(x0, y0), point(x0, y0 + r), point(x0 + r, y0), point(x0, y0 + k), point(x0 + k, y0)),
                (point(x1, y0), point(x1 - r, y0), point(x1, y0 + r), point(x1 - k, y0), point(x1, y0 + k)),
                (point(x1, y1), point(x1, y1 - r), point(x1 - r, y1), point(x1, y1 - k), point(x1 - k, y1)),
                (point(x0, y1), point(x0 + r, y1), point(x0, y1 - r), point(x0 + k, y1), point(x0, y1 - k)),
            ];
            for (corner, from, to, c1, c2) in shapes {
                let mut path = PathBuilder::fill();
                path.move_to(corner);
                path.line_to(from);
                path.cubic_bezier_to(to, c1, c2);
                path.close();
                if let Ok(path) = path.build() {
                    window.paint_path(path, color);
                }
            }
        },
    )
    .absolute()
    .inset_0()
}

/// A video tile: `route` is the blob route ("/blobs/<hash>"), `kind` its MIME type, `frame_h` its
/// height. Black behind the picture, contained in it; as wide as the picture at that height, at most
/// 420. A click on the picture opens it full screen, playing (`on_open`); its key plays or pauses
/// it in place; a right-click is the file's menu.
#[allow(clippy::too_many_arguments)]
pub fn video_tile(
    route: &str,
    kind: &str,
    name: &str,
    frame_h: Rems,
    on_open: Rc<dyn Fn(&mut Window, &mut App)>,
    on_menu: Rc<dyn Fn(&mut Window, &mut App)>,
    window: &mut Window,
    cx: &mut App,
) -> AnyElement {
    let l = Look::get(cx);
    let rem = window.rem_size();
    let h = frame_h.to_pixels(rem);
    let widest = u(420.).to_pixels(rem);
    let Some(player) = player_of(route, kind, name, true, cx) else {
        // Before the credential's in, the frame as a video element is before it loads: 300 × 150.
        return div().flex_none().h(h).w((h * 2.).min(widest)).rounded(u(18.)).bg(l.black).into_any_element();
    };
    let playing = player.read(cx).playing;
    Player::draw(&player, window, cx);
    player.update(cx, |p, cx| {
        p.keys(window, cx);
    });
    let p = player.read(cx);
    let (nw, nh) = p.natural.unwrap_or((300., 150.));
    let w = (h * (nw / nh)).min(widest);
    let frame = p.frame.clone();
    let keys = key_row(p.keys.as_ref().expect("keys"), playing, "video", &l, cx);
    let radius = u(18.).to_pixels(rem);
    div()
        .id(gpui::ElementId::Name(format!("video {route}").into()))
        .group("video")
        .relative()
        .flex_none()
        .h(h)
        .w(w)
        .bg(l.black)
        .on_mouse_down(MouseButton::Right, move |_, window, cx| on_menu(window, cx))
        .child(
            div()
                .id("picture")
                .size_full()
                .on_click(move |_, window, cx| on_open(window, cx))
                .children(frame.map(|f| surface(f).object_fit(ObjectFit::Contain).size_full())),
        )
        .child(corners(radius, l.bg))
        .child(div().absolute().inset_0().rounded(radius).border_1().border_color(l.line1))
        .child(keys)
        .into_any_element()
}

/// "1:05", or "1:02:05" past an hour, cut to the second (`spanOf`).
fn span_of(s: f64) -> String {
    let t = if s.is_finite() { s.max(0.) as u64 } else { 0 };
    let (h, m, s) = (t / 3600, t / 60 % 60, t % 60);
    if h > 0 { format!("{h}:{m:02}:{s:02}") } else { format!("{m}:{s:02}") }
}

fn track_options(p: &Player, player: WeakEntity<Player>) -> SliderOptions<f64> {
    let known = p.known();
    SliderOptions::default()
        .value(p.at)
        .min(0.)
        .max(if known { p.length } else { 1. })
        .step(1.)
        .disabled(!known)
        .on_value_change(move |to, _, _, cx| drop(player.update(cx, |p, cx| p.seek(*to, cx))))
}

/// A sound to play in place, its controls in the house look: Play or Pause on a key, where it's at
/// on a track to press or drag, and its time and length as figures at the line's end
/// (`transport.tsx`), in the frame a chat's sound has (`attached.tsx`).
pub fn audio_player(
    route: &str,
    kind: &str,
    name: &str,
    on_menu: Rc<dyn Fn(&mut Window, &mut App)>,
    window: &mut Window,
    cx: &mut App,
) -> AnyElement {
    let l = Look::get(cx);
    let frame = div()
        .id(gpui::ElementId::Name(format!("sound {route}").into()))
        .flex()
        .items_center()
        .gap(u(10.))
        .h(u(40.))
        .w_full()
        .min_w_0()
        .px(u(12.))
        .rounded(u(18.))
        .border_1()
        .border_color(l.line1)
        .on_mouse_down(MouseButton::Right, move |_, window, cx| on_menu(window, cx));
    let Some(player) = player_of(route, kind, name, false, cx) else {
        return frame.into_any_element();
    };
    frame.children(keys_of(&player, false, &l, window, cx)).into_any_element()
}

/// A video, by its route, type and name, as the chat's tile plays it: the same player.
pub fn video(route: &str, kind: &str, name: &str, cx: &mut App) -> Option<Entity<Player>> {
    player_of(route, kind, name, true, cx)
}

/// A player's keys in a line, as a media element's controls have them: Play or Pause on a key,
/// where it's at on a track to press or drag, its time and length as figures, Mute and how loud.
pub fn controls(player: &Entity<Player>, l: &Look, window: &mut Window, cx: &mut App) -> Vec<AnyElement> {
    keys_of(player, true, l, window, cx)
}

/// `controls`, with how loud on a slider of its own (`loud`) or only Mute: a chat's sound gives the
/// track the line.
fn keys_of(player: &Entity<Player>, loud: bool, l: &Look, window: &mut Window, cx: &mut App) -> Vec<AnyElement> {
    let l = *l;
    player.update(cx, |p, cx| {
        p.keys(window, cx);
    });
    let (scrubber, figures) = transport(player, &l, window, cx);
    player.update(cx, |p, cx| {
        if p.mute_key.is_none() {
            let weak = cx.entity().downgrade();
            p.mute_key = Some(cx.new(|cx| {
                Button::new(
                    ButtonOptions::default().action(move |_, _, _, cx| {
                        let weak = weak.clone();
                        cx.defer(move |cx| drop(weak.update(cx, |p, cx| p.toggle_mute(cx))));
                        ActionOutcome::Done
                    }),
                    window,
                    cx,
                )
            }));
        }
        if loud && p.loudness.is_none() {
            let weak = cx.entity().downgrade();
            let options = SliderOptions::default().value(p.volume).min(0.).max(1.).step(0.05).on_value_change(move |to, _, _, cx| drop(weak.update(cx, |p, cx| p.set_volume(*to, cx))));
            p.loudness = Some(cx.new(|cx| Slider::new(options, window, cx)));
        }
    });
    // The knob follows the loudness, as the track's follows where it's at: the slider holds the
    // value it's given.
    let (loudness, volume) = {
        let p = player.read(cx);
        (p.loudness.clone(), p.volume)
    };
    if let Some(loudness) = loudness.filter(|s| s.read(cx).state().value != volume) {
        loudness.update(cx, |s, cx| s.set_controlled_value(Some(volume), cx));
    }
    let p = player.read(cx);
    let keys = p.keys.as_ref().expect("keys");
    let play = key_look(Button::root(&keys.play, cx), &l)
        .flex_none()
        .px(u(6.))
        .aria_label(if p.playing { "Pause" } else { "Play" })
        .tooltip(switch_ui::kit::tip(if p.playing { "Pause" } else { "Play" }))
        .child(glyph_of(if p.playing { "pause" } else { "play" }).text_color(l.ink));
    let silent = p.muted || p.volume <= 0.;
    let mute = p.mute_key.as_ref().map(|k| key_look(Button::root(k, cx), &l).flex_none().px(u(6.)).aria_label(if p.muted { "Unmute" } else { "Mute" }).tooltip(switch_ui::kit::tip(if p.muted { "Unmute" } else { "Mute" })).child(glyph_of(if silent { "muted" } else { "speaker" }).text_color(l.ink)));
    // Drawn as the track is: a line, its filled part and a round thumb.
    let loud = p.loudness.as_ref().filter(|_| loud).map(|s| {
        let line = Slider::track(s, cx).h(px(5.)).w_full().rounded_full().bg(SLOT).shadow(slot_shadows(l.dark)).child(slide_thumb(Slider::thumb(s, 0, cx).aria_label("Volume")));
        Slider::root(s, cx).flex_none().w(u(56.)).child(Slider::control(s, cx).flex().items_center().h(u(24.)).child(line))
    });
    [Some(play.into_any_element()), Some(scrubber), Some(figures), mute.map(IntoElement::into_any_element), loud.map(IntoElement::into_any_element)].into_iter().flatten().collect()
}

/// Where a player is, on a track to press or drag, and its time and length as figures.
fn transport(player: &Entity<Player>, l: &Look, window: &mut Window, cx: &mut App) -> (gpui::AnyElement, gpui::AnyElement) {
    let l = *l;
    player.update(cx, |p, cx| {
        if p.track.is_none() {
            let options = track_options(p, cx.entity().downgrade());
            p.track = Some(cx.new(|cx| Slider::new(options, window, cx)));
            p.track_length = p.length;
        }
    });
    // The track's bounds follow the length once it's known; its value follows where it's at.
    let (track, at, length, stale) = {
        let p = player.read(cx);
        let track = p.track.clone().expect("track");
        let stale = p.track_length.to_bits() != p.length.to_bits();
        (track, p.at, p.length, stale)
    };
    if stale {
        let options = track_options(player.read(cx), player.downgrade());
        track.update(cx, |t, cx| t.set_options(options, window, cx));
        player.update(cx, |p, _| p.track_length = length);
    } else if track.read(cx).state().value.round() != at.round() {
        track.update(cx, |t, cx| t.set_controlled_value(Some(at), cx));
    }
    let p = player.read(cx);
    let known = p.known();
    let thumb = slide_thumb(Slider::thumb(&track, 0, cx).aria_label("Position"));
    // The machined slot and slide every track takes (`widgets::basic::controls`), no fill.
    let line = Slider::track(&track, cx).h(px(5.)).w_full().rounded_full().bg(SLOT).shadow(slot_shadows(l.dark)).child(thumb);
    let scrubber = Slider::root(&track, cx)
        .flex_1()
        .min_w_0()
        .when(!known, |d| d.opacity(0.4))
        .child(Slider::control(&track, cx).flex().items_center().h(u(24.)).child(line));
    let figures = div()
        .flex_none()
        .pl(u(12.))
        .text_size(u(11.))
        .text_color(l.ink2)
        .font_features(FontFeatures(std::sync::Arc::new(vec![("tnum".into(), 1)])))
        .child(format!("{} / {}", span_of(p.at), if known { span_of(p.length) } else { "–:––".into() }));
    (scrubber.into_any_element(), figures.into_any_element())
}



/// A window to look at video tiles and a sound ($SWITCH_GPUI_MEDIA: files or addresses, by commas):
/// a tile for each, in a row, and the first as a sound.
pub struct LookAt {
    srcs: Vec<String>,
}

impl LookAt {
    pub fn open(srcs: String, cx: &mut App) {
        let srcs = srcs.split(',').map(str::to_string).collect();
        let bounds = Bounds::new(point(px(40.), px(560.)), size(px(900.), px(420.)));
        cx.open_window(
            WindowOptions { window_bounds: Some(WindowBounds::Windowed(bounds)), ..Default::default() },
            |window, cx| {
                crate::platform::windows::sized(window, cx);
                cx.new(|_| LookAt { srcs })
            },
        )
        .detach();
    }
}

impl Render for LookAt {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let l = Look::get(cx);
        let name_of = |src: &str| src.rsplit('/').next().unwrap_or_default().to_string();
        let menu: Rc<dyn Fn(&mut Window, &mut App)> = Rc::new(|_, _| eprintln!("menu"));
        let tiles: Vec<AnyElement> =
            self.srcs.iter().map(|src| video_tile(src, "video/mp4", &name_of(src), u(240.), Rc::new(|_, _| eprintln!("open")), menu.clone(), window, cx)).collect();
        let first = self.srcs[0].clone();
        div()
            .size_full()
            .flex()
            .flex_col()
            .gap(u(12.))
            .p(u(24.))
            .bg(l.bg)
            .child(div().flex().gap(u(6.)).children(tiles))
            .child(audio_player(&first, "audio/mp4", &name_of(&first), menu, window, cx))
    }
}

/// Pauses the chat's video or sound that's playing (a widget's starting: one plays at a time).
pub fn pause_playing(cx: &mut App) {
    let now = cx.try_global::<Media>().and_then(|m| m.now.clone()).and_then(|w| w.upgrade());
    if let Some(p) = now {
        p.update(cx, |p, cx| {
            if p.playing {
                p.pause(cx);
            }
        });
    }
}

/// A player's track's thumb: the machined slide, down a point while held.
fn slide_thumb<S: 'static>(thumb: ui_sdk::kernel::Part<S>) -> ui_sdk::kernel::Part<S> {
    thumb.w(px(SLIDE.0)).h(px(SLIDE.1)).rounded(px(3.5)).child(slide(false)).active(|s| s.mt(px(1.)))
}
