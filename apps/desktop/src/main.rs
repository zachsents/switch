//! Switch's desktop app in Rust, on gpui and UI SDK for gpui, reading the core. PORTING.md says
//! where each part is.

// A release build on Windows is a windowed app, with no console beside it.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]
// The web build starts from the page (`start`), not a `main`.
#![cfg_attr(target_family = "wasm", no_main)]

#[cfg(target_os = "macos")]
use base::{color_panel, native_menu};
use base::webview;
#[cfg(windows)]
use platform::menus::{color_panel, native_menu};
#[cfg(target_family = "wasm")]
use base::{color_panel, native_menu};

mod a2ui;
mod app;
mod asks;
mod smooth;
mod said;
mod reader;
mod reading;
mod remend;
mod quiet;
mod chat_platform;
mod attached;
mod autolink;
mod auth;
mod band;
mod boundary;
mod brain;
mod chat;
mod checks;
mod chat_marks;
mod chatbox;
mod commands;
mod composer;
mod derive;
mod files;
mod find;
mod feed;
mod follow;
mod gallery;
mod items;
mod json;
mod links;
#[cfg(not(windows))]
mod local;
// What launching at login and updating by themselves are on Windows.
#[cfg(windows)]
#[path = "local_windows.rs"]
mod local;
mod markdown;
mod math;
mod marks;
mod menu;
#[cfg(target_os = "macos")]
mod media;
// Windows plays them with Media Foundation, the same calls and look.
#[cfg(windows)]
#[path = "media_windows.rs"]
mod media;
// Elsewhere nothing plays video or sound in place: the same calls, no player.
#[cfg(not(any(target_os = "macos", windows)))]
#[path = "media_elsewhere.rs"]
mod media;
mod media_glyphs;
mod model;
mod mutations;
mod model3d;
mod nav;
// In a browser, the sync socket is the page's WebSocket (net_web.rs).
#[cfg_attr(target_family = "wasm", path = "net_web.rs")]
mod net;
#[cfg(target_os = "macos")]
mod switch_access;
mod outbox;
mod own;
mod palette;
mod pictures;
// Windows' Quick Look.
#[cfg(windows)]
mod preview;
mod platform;
mod queries;
mod rail;
mod replying;
mod rt;
mod settings;
mod shared;
mod shell;
mod shortcuts;
#[cfg(feature = "shot")]
mod shot;
mod spaces;
mod tapback;
// A browser has no shell to run: terminals are drawn as missing (terminal_web.rs).
#[cfg_attr(target_family = "wasm", path = "terminal_web.rs")]
mod terminal;
mod steps;
mod theme;
mod thread;
mod time;
mod track;
mod viewer;
mod widgets;

use web_time::Instant;

use gpui::{App, AppContext, TitlebarOptions, WindowBounds, WindowOptions, point, px, size};

use switch_ui::look::Look;
use crate::marks::Assets;
use crate::net::Net;

gpui::actions!(switch_app, [Quit]);

/// The web build's start, as the page loads it: logging to the console, then the app on the page's
/// one thread (gpui's single-threaded web platform, which builds on stable Rust).
#[cfg(target_family = "wasm")]
#[wasm_bindgen::prelude::wasm_bindgen(start)]
pub fn start() {
    gpui_platform::web_init();
    run(gpui_platform::single_threaded_web(), Instant::now());
}

#[cfg(not(target_family = "wasm"))]
fn main() {
    let started = Instant::now();
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("warn")).init();
    // `--dictation`: Windows' dictation helper, as dictation.rs runs it (the Mac's is a Swift one).
    #[cfg(windows)]
    if std::env::args().nth(1).as_deref() == Some("--dictation") {
        std::process::exit(platform::dictation_windows::run());
    }
    // `--install-core`: the core this app carries put in and started, without a window.
    if std::env::args().nth(1).as_deref() == Some("--install-core") {
        match platform::standalone::ensure() {
            Ok(()) => println!("core serving"),
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1);
            }
        }
        return;
    }
    // `--update`: the feed's newest put in where this app is, without a window.
    if std::env::args().nth(1).as_deref() == Some("--update") {
        match platform::update::headless() {
            Ok(said) => println!("{said}"),
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1);
            }
        }
        return;
    }
    // On Windows: the user's one copy, or this launch's link handed to the one that runs.
    #[cfg(windows)]
    platform::instance::claim();
    // The core this app carries, put in or kept running, beside the window.
    if !outbox::quiet() {
        std::thread::spawn(|| {
            if let Err(e) = platform::standalone::ensure() {
                log::warn!("Core: {e}");
            }
        });
    }
    run(gpui_platform::application(), started);
}

fn run(application: gpui::Application, started: Instant) {
    let application = application.with_assets(Assets);
    platform::before_run(&application);
    // `switchboard://` links the app is opened with, or sent while it runs.
    let (links_tx, mut links_rx) = futures::channel::mpsc::unbounded::<String>();
    // On Windows they come through the app's own pipe (and "" from a second launch: come forward).
    #[cfg(windows)]
    platform::instance::serve(links_tx.clone());
    application.on_open_urls(move |urls| {
        for u in urls {
            let _ = links_tx.unbounded_send(u);
        }
    });
    application.run(move |cx: &mut App| {
        ui_sdk::init("switch-gpui", cx);
        install_hooks();
        if let Ok(path) = std::env::var("SWITCH_GPUI_MODEL") {
            model3d::measure(path, cx);
            return;
        }
        let (tx, rx) = futures::channel::mpsc::unbounded();
        cx.set_global(Net::start(tx));
        theme::Held::init(cx);
        cx.set_global(Look::of(&theme::Held::theme(cx), true));
        pictures::Pictures::init(cx);
        own::sweep();
        queries::init(cx);
        nav::Nav::init(cx);
        nav::Beat::init(cx);
        shell::Shell::init(cx);
        model::new_model(rx, started, cx);
        track::init(cx);
        widgets::host::Host::init(cx);
        cx.bind_keys(commands::bindings());
        terminal::init(cx);
        cx.on_action(|_: &Quit, cx| cx.quit());
        menu::init(cx);
        links::init(cx);
        cx.set_menus(menu::build(&menu::model_of(cx)));
        cx.spawn(async move |cx| {
            use futures::StreamExt;
            while let Some(url) = links_rx.next().await {
                // The window comes back for it, and the link opens once the brain is read.
                cx.update(|cx| {
                    platform::lifecycle::show_main(cx);
                    if !url.is_empty() {
                        links::when_ready(url, cx)
                    }
                });
            }
        })
        .detach();
        // Video tiles and a sound for files or addresses, to look at them alone.
        if let Ok(src) = std::env::var("SWITCH_GPUI_MEDIA") {
            media::LookAt::open(src, cx);
            cx.activate(true);
            return;
        }
        platform::start(cx);
        // The reading window registers with the platform's windows, so after them.
        reading::init(cx);
        let bounds = platform::lifecycle::first_frame(cx);
        let opening = cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                titlebar: Some(TitlebarOptions {
                    // Windows shows it, on the taskbar: the app's name.
                    title: Some(if cfg!(windows) { platform::lifecycle::app_name() } else { "Switchboard".into() }.into()),
                    appears_transparent: true,
                    traffic_light_position: Some(point(px(10.), px(8.))),
                }),
                window_min_size: Some(size(px(200.), px(200.))),
                ..Default::default()
            },
            |window, cx| {
                let dark = matches!(window.appearance(), gpui::WindowAppearance::Dark | gpui::WindowAppearance::VibrantDark);
                cx.set_global(Look::of(&theme::Held::theme(cx), dark));
                platform::opened(window, cx);
                cx.new(|cx| app::Root::new(window, cx))
            },
        );
        // gpui opens a window on a task, a turn after it's asked for.
        cx.spawn(async move |cx| {
            let window = opening.await.expect("window");
            cx.update(|cx| {
                #[cfg(feature = "shot")]
                {
                    shot::start(window.into(), cx);
                    shot::tour(window.into(), cx);
                    widgets::charts::gallery::shot(cx);
                    widgets::basic::gallery::shot(cx);
                    widgets::basic::gallery::diff_shot(cx);
                    widgets::basic::controls_shot::shot(cx);
                    shot::wheel(window.into(), cx);
                    shot::film(window.into(), cx);
                }
                let _ = window;
                cx.activate(true);
            });
        })
        .detach();
    });
}

/// What the kit (`switch_ui`) asks of the app: its pages under what floats, its shortcuts' keys, its
/// checked copy, and on Windows its own window drags.
fn install_hooks() {
    switch_ui::hooks::install(switch_ui::hooks::Hooks {
        cover: webview::cover,
        cut: webview::cut,
        keys_named: |label| commands::keys_named(label).to_string(),
        copy_text: platform::watch::copy_text,
        start_move: platform::appkit::start_move,
        #[cfg(not(target_os = "macos"))]
        left_dragging: platform::appkit::left_dragging,
        ..Default::default()
    });
}
