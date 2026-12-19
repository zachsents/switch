//! A real AppKit click and command-V through GPUI into a sandboxed page. Standalone:
//! no desktop startup, core, account, clipboard contents or accessibility automation.
//! cargo run --example widget_paste -- path/to/widget.html
#[cfg(not(target_os = "macos"))]
fn main() {}

#[cfg(target_os = "macos")]
fn main() {
    mac::run()
}

#[cfg(target_os = "macos")]
mod mac {
    use base::webview::{self, Source, WebView};
    use futures::StreamExt;
    use gpui::{prelude::*, *};
    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{MainThreadMarker, msg_send, sel};
    use objc2_app_kit::{NSApplication, NSEvent, NSEventModifierFlags as Flags, NSEventType as T};
    use objc2_foundation::{NSPoint, NSString};
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use std::{
        rc::Rc,
        sync::atomic::{AtomicUsize, Ordering::SeqCst},
        time::Duration,
    };

    static INSERTED: AtomicUsize = AtomicUsize::new(0);
    static APP: AtomicUsize = AtomicUsize::new(0);
    static PAGE: AtomicUsize = AtomicUsize::new(0);

    // Replace only this test process's paste payload. Keep the click, event, responder,
    // shortcut dispatch and WebKit's text insertion real. Never open the pasteboard.
    unsafe extern "C-unwind" fn paste(web: &AnyObject, _: Sel, _: *mut AnyObject) {
        PAGE.fetch_add(1, SeqCst);
        let sample = NSString::from_str("Take the blue notebook to the library.");
        unsafe {
            let _: () = msg_send![web, insertText: &*sample, replacementRange: objc2_foundation::NSRange::new(isize::MAX as usize, 0)];
        }
    }

    struct Probe(Rc<WebView>, FocusHandle);
    impl Render for Probe {
        fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            webview::start_frame(window, cx);
            div()
                .size_full()
                .track_focus(&self.1)
                .on_key_down(|e: &KeyDownEvent, _, cx| {
                    if e.keystroke.modifiers.platform && e.keystroke.key == "v" {
                        APP.fetch_add(1, SeqCst);
                        cx.stop_propagation();
                    }
                })
                .child(webview::slot(self.0.clone(), Some(px(260.))))
        }
    }

    fn post(window: &Window, y: Option<f64>) {
        let handle = HasWindowHandle::window_handle(window).unwrap();
        let RawWindowHandle::AppKit(h) = handle.as_raw() else {
            unreachable!()
        };
        let view: &objc2_app_kit::NSView = unsafe { h.ns_view.cast().as_ref() };
        let w = view.window().unwrap();
        let app = NSApplication::sharedApplication(MainThreadMarker::new().unwrap());
        assert!(w.isKeyWindow(), "never post to another window");
        let n = w.windowNumber();
        let p = NSPoint::new(90., view.bounds().size.height - y.unwrap_or(90.));
        if y.is_some() {
            for t in [T::LeftMouseDown, T::LeftMouseUp] {
                let none: Option<&AnyObject> = None;
                let e: objc2::rc::Retained<NSEvent> = unsafe {
                    msg_send![<NSEvent as objc2::ClassType>::class(), mouseEventWithType: t, location: p, modifierFlags: Flags::empty(), timestamp: 0f64, windowNumber: n, context: none, eventNumber: 0isize, clickCount: 1isize, pressure: 1f32]
                };
                app.postEvent_atStart(&e, false);
            }
        } else {
            let v = NSString::from_str("v");
            for t in [T::KeyDown, T::KeyUp] {
                let none: Option<&AnyObject> = None;
                let e: objc2::rc::Retained<NSEvent> = unsafe {
                    msg_send![<NSEvent as objc2::ClassType>::class(), keyEventWithType: t, location: p, modifierFlags: Flags::Command, timestamp: 0f64, windowNumber: n, context: none, characters: &*v, charactersIgnoringModifiers: &*v, isARepeat: false, keyCode: 9u16]
                };
                app.postEvent_atStart(&e, false);
            }
        }
    }

    pub fn run() {
        let mut html = std::fs::read_to_string(std::env::args().nth(1).unwrap()).unwrap();
        html.push_str(r#"<script>document.addEventListener("input", e => {
          if (e.target === document.activeElement && e.target.tagName === "TEXTAREA" &&
              e.target.value === "Take the blue notebook to the library.") parent.postMessage({inserted:true}, "*")
        })</script>"#);
        gpui_platform::application().run(move |cx| {
            let bounds = Bounds::centered(None, size(px(440.), px(410.)), cx);
            let opening = cx
                .open_window(
                    WindowOptions {
                        window_bounds: Some(WindowBounds::Windowed(bounds)),
                        ..Default::default()
                    },
                    move |window, cx| {
                        let view = WebView::new(
                            window,
                            Source::Sandboxed {
                                html: &html,
                                sandbox: Default::default(),
                                allowed: &[],
                            },
                            &[],
                            cx,
                        )
                        .unwrap();
                        let mut messages = view.messages().unwrap();
                        cx.spawn(async move |_| {
                            while let Some(m) = messages.next().await {
                                if m == r#"{"inserted":true}"# {
                                    INSERTED.fetch_add(1, SeqCst);
                                }
                            }
                        })
                        .detach();
                        let class = AnyClass::get(c"SwitchGpuiWebView").unwrap();
                        // SAFETY: paste: is inherited; the override has Objective-C signature v@:@.
                        unsafe {
                            let imp = std::mem::transmute::<
                                unsafe extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject),
                                Imp,
                            >(paste);
                            assert!(
                                objc2::ffi::class_addMethod(
                                    std::ptr::from_ref(class).cast_mut(),
                                    sel!(paste:),
                                    imp,
                                    c"v@:@".as_ptr()
                                )
                                .as_bool()
                            );
                        }
                        let f = cx.focus_handle();
                        f.focus(window, cx);
                        cx.new(|_| Probe(view, f))
                    },
                );
            cx.activate(true);
            cx.spawn(async move |cx| {
                let handle = opening.await.unwrap();
                for (after, at) in [
                    (1800, Some(95.)),
                    (450, None),
                    (750, Some(345.)),
                    (350, None),
                ] {
                    cx.background_executor()
                        .timer(Duration::from_millis(after))
                        .await;
                    cx.update_window(handle.into(), |_, w, _| post(w, at))
                        .unwrap();
                }
                cx.background_executor()
                    .timer(Duration::from_millis(400))
                    .await;
                let page = PAGE.load(SeqCst);
                let app = APP.load(SeqCst);
                let inserted = INSERTED.load(SeqCst);
                eprintln!("paste targets: web={page} app={app} inserted={inserted}");
                std::process::exit(if (page, app, inserted) == (1, 1, 1) {
                    0
                } else {
                    1
                });
            })
            .detach();
        })
    }
}
