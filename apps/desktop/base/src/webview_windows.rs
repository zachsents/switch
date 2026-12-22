//! Web content in the window on Windows (`webview.rs` is the Mac's): a page (an extension's MCP App,
//! a page the agent made, an ask's live view, a sound) in WebView2, laid over the gpui window where
//! its element is. A child window of gpui's, the part of the element its clip (a chat's list, the
//! widget column) leaves showing, holds the page's controller, so it's cut at their edges; each
//! frame the element's prepaint says where it is, and a frame it isn't drawn leaves it hidden.
//!
//! Where each page goes is put on its window in the frame's paint, once every overlay has said
//! where it is, then waits for the composition that takes the move, so gpui's frame, shown right
//! after, lands on the same one as the page and the rows around it move together. WebView2 takes the wheel in its own process, so a page laid at its own
//! height hands the wheel's up and down back from its script, which sends it to the window as the
//! wheel's own message.
//!
//! The page talks to its host as a frame talks to its parent: `window.parent.postMessage` reaches
//! the host (`WebView::messages`), and the host's answers arrive as `message` events from that
//! parent. Each page is served from its own address (`http://page.switch.invalid/<n>`) by the
//! controller's resource handler, never the network; a sandboxed one with a CSP `sandbox` header
//! (an opaque origin), and that address counted a secure context. One that went blank is loaded
//! again (webview_health.rs).

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::{Rc, Weak};

use futures::channel::mpsc::{UnboundedReceiver, UnboundedSender, unbounded};
use gpui::{AnyElement, App, Bounds, Global, IntoElement, ParentElement, Pixels, Styled, Window, canvas, div, prelude::*, px};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use webview2_com::{
    ContextMenuRequestedEventHandler, CoreWebView2EnvironmentOptions, CreateCoreWebView2ControllerCompletedHandler, CreateCoreWebView2EnvironmentCompletedHandler, DownloadStartingEventHandler,
    FocusChangedEventHandler, NavigationStartingEventHandler, NewWindowRequestedEventHandler, PermissionRequestedEventHandler, ProcessFailedEventHandler, ScriptDialogOpeningEventHandler,
    WebMessageReceivedEventHandler, WebResourceRequestedEventHandler,
};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{CombineRgn, CreateRectRgn, DeleteObject, HGDIOBJ, RGN_DIFF, SetWindowRgn};
use windows::Win32::System::Com::{CoTaskMemFree, IStream};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::{EnableWindow, GetActiveWindow, GetAsyncKeyState, GetFocus, SetFocus, VK_LBUTTON, VK_MBUTTON, VK_RBUTTON};
use windows::Win32::UI::Shell::{DefSubclassProc, SHCreateMemStream, SetWindowSubclass};
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::{HSTRING, Interface, PCWSTR, PWSTR, w};

pub use crate::webview_health::on_trouble;
use crate::webview_health::{Health, WATCH, trouble};

/// Where every page is served from: the controller answers it, nothing goes out.
const PAGE_HOST: &str = "http://page.switch.invalid/";

/// A page's own message to its window: its wheel handed on (`{"__switchWheel":[dx,dy,mode]}`).
const WHEEL: &str = r#"{"__switchWheel":"#;

/// The clip window's messages: the keys back to the app, and a page's dialog answered.
const WM_KEYS_BACK: u32 = WM_APP + 0x51;
const WM_DIALOG_DONE: u32 = WM_APP + 0x52;

/// What a sandboxed page may do (an MCP App's `permissions`): use the camera, the microphone, where
/// this PC is, or write the clipboard. Anything else it may not, and it can't navigate.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Sandbox {
    pub camera: bool,
    pub microphone: bool,
    pub geolocation: bool,
    pub clipboard_write: bool,
}

/// What a page is made from.
pub enum Source<'a> {
    Html {
        html: &'a str,
        base: Option<&'a str>,
    },
    /// HTML from an app or the agent: an opaque origin, storage that's gone with it, held to its
    /// document, loading only what `allowed` (its CSP's domains) names, with what its permissions
    /// allow and nothing more.
    Sandboxed {
        html: &'a str,
        sandbox: Sandbox,
        allowed: &'a [String],
    },
    /// A page at an address shown as a sandboxed frame shows it (`sandbox="allow-scripts"`): in a
    /// frame of its own, at no origin, held to that address, given no permission. What it posts to
    /// its parent comes to the host.
    Framed(&'a str),
}

/// What a page's handlers share with it.
struct Shared {
    /// What the page posts to its parent.
    tx: UnboundedSender<String>,
    health: Health,
    /// The wheel's up and down go on to the window.
    forward_wheel: Cell<bool>,
    /// The app hands it the keys itself until then (a live screen opened, Copy sent).
    granted: Cell<Option<std::time::Instant>>,
    /// gpui's window and the one holding the page.
    host: HWND,
    clip: HWND,
    /// What's left of a forwarded wheel short of a whole step, in the wheel's units.
    wheel_rest: Cell<f64>,
}

/// The page once WebView2 has made it.
struct Core {
    controller: ICoreWebView2Controller,
    web: ICoreWebView2,
}

/// Where a page is put this frame: its window's box in gpui's client pixels, the page's box in that
/// window's, what of it shows (in gpui's points) and when it was laid out.
#[derive(Clone, Copy)]
struct Place {
    clip: RECT,
    web: RECT,
    seen: Bounds<Pixels>,
    order: u64,
    /// The page's size in points.
    size: (f64, f64),
    scale: f32,
}

thread_local! {
    /// The order pages and overlays are laid out in, which is the order they're drawn in.
    static ORDER: Cell<u64> = const { Cell::new(0) };
    /// Each window's draw, and the last one its pages were put in place for.
    static DRAWS: RefCell<HashMap<gpui::WindowId, (u64, u64)>> = RefCell::default();
    /// WebView2's environment, made once: what waits for it meanwhile.
    static ENV: RefCell<EnvState> = const { RefCell::new(EnvState::None) };
    /// The appearance pages are shown in: None follows the system.
    static SCHEME: Cell<Option<bool>> = const { Cell::new(None) };
    /// Every page made, for the appearance.
    static CORES: RefCell<Vec<Weak<RefCell<Option<Core>>>>> = RefCell::default();
    /// The pages' windows whose clicks give the keys back.
    static SUBCLASSED: RefCell<std::collections::HashSet<isize>> = RefCell::default();
    /// Each page's dialog while it's up: its deferral and what it's answered.
    static DIALOGS: RefCell<HashMap<u64, (ICoreWebView2ScriptDialogOpeningEventArgs, ICoreWebView2Deferral)>> = RefCell::default();
    static NEXT: Cell<u64> = const { Cell::new(0) };
    /// The page that had the keys when its window was last clicked (the band's ≡, say, opening the
    /// menu bar's menus): Edit ▸ Copy from those menus reaches it.
    static CLICKED_FROM: RefCell<Option<(isize, Weak<RefCell<Option<Core>>>)>> = const { RefCell::new(None) };
    /// Each page's window and the page it holds, for the keys its window is given.
    static BY_CLIP: RefCell<HashMap<isize, Weak<RefCell<Option<Core>>>>> = RefCell::default();
}

enum EnvState {
    None,
    Making(Vec<Box<dyn FnOnce(Option<ICoreWebView2Environment>)>>),
    Ready(ICoreWebView2Environment),
}

fn next_order() -> u64 {
    ORDER.with(|o| {
        o.set(o.get() + 1);
        o.get()
    })
}

fn next_id() -> u64 {
    NEXT.with(|n| {
        n.set(n.get() + 1);
        n.get()
    })
}

/// A string WebView2 hands back, freed.
fn take(f: impl FnOnce(*mut PWSTR) -> windows::core::Result<()>) -> String {
    let mut p = PWSTR::null();
    if f(&mut p).is_err() || p.is_null() {
        return String::new();
    }
    // SAFETY: WebView2 gave a CoTaskMem string, ours to free.
    let s = unsafe { p.to_string() }.unwrap_or_default();
    unsafe { CoTaskMemFree(Some(p.0 as *const _)) };
    s
}

/// Whether WebView2's runtime is installed: without it no page is made.
fn runtime() -> bool {
    thread_local! { static HAS: Cell<Option<bool>> = const { Cell::new(None) }; }
    HAS.with(|h| {
        if let Some(v) = h.get() {
            return v;
        }
        let v = !take(|p| unsafe { GetAvailableCoreWebView2BrowserVersionString(PCWSTR::null(), p) }).is_empty();
        if !v {
            trouble("No page can be shown: WebView2's runtime isn't installed");
        }
        h.set(Some(v));
        v
    })
}

/// Runs `f` with WebView2's environment once it's made (None if it can't be; the next page tries).
fn with_env(f: impl FnOnce(Option<ICoreWebView2Environment>) + 'static) {
    let start = ENV.with(|e| {
        let mut e = e.borrow_mut();
        match &mut *e {
            EnvState::Ready(env) => {
                let env = env.clone();
                drop(e);
                f(Some(env));
                false
            }
            EnvState::Making(waiting) => {
                waiting.push(Box::new(f));
                false
            }
            EnvState::None => {
                *e = EnvState::Making(vec![Box::new(f)]);
                true
            }
        }
    });
    if !start {
        return;
    }
    let done = |env: Option<ICoreWebView2Environment>| {
        let waiting = ENV.with(|e| {
            let was = std::mem::replace(
                &mut *e.borrow_mut(),
                match &env {
                    Some(env) => EnvState::Ready(env.clone()),
                    None => EnvState::None,
                },
            );
            match was {
                EnvState::Making(w) => w,
                _ => vec![],
            }
        });
        for w in waiting {
            w(env.clone());
        }
    };
    let options = CoreWebView2EnvironmentOptions::default();
    // Sound plays when the transport says, not only after a click in the page; no WebRTC's UDP (its
    // peer connections are gone from every page too, `guard_script`); and the pages' own address
    // counts as a secure context, as an app's frame in the desktop's page did.
    unsafe {
        options.set_additional_browser_arguments(format!(
            "--autoplay-policy=no-user-gesture-required --dns-prefetch-disable --disable-features=NavigationPredictor,AnchorElementInteraction,SpeculationRulesPointerDownHeuristics,SpeculationRulesPointerHoverHeuristics,PreconnectOnAnchorHover,LoadingPredictorPrefetch,Prerender2 --force-webrtc-ip-handling-policy=disable_non_proxied_udp --unsafely-treat-insecure-origin-as-secure={}",
            PAGE_HOST.trim_end_matches('/')
        ));
    }
    let folder = std::env::var_os("LOCALAPPDATA").map(std::path::PathBuf::from).unwrap_or_else(std::env::temp_dir).join("Switch").join("WebView2");
    let _ = std::fs::create_dir_all(&folder);
    let folder = HSTRING::from(folder.to_string_lossy().as_ref());
    let handler = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |result, env| {
        if let Err(e) = &result {
            log::warn!("webview: WebView2's environment failed: {e}");
        }
        done(result.ok().and(env));
        Ok(())
    }));
    let options: ICoreWebView2EnvironmentOptions = options.into();
    if let Err(e) = unsafe { CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), &folder, &options, &handler) } {
        log::warn!("webview: WebView2's environment failed: {e}");
        // Answered now: nothing will call back.
        let waiting = ENV.with(|e| match std::mem::replace(&mut *e.borrow_mut(), EnvState::None) {
            EnvState::Making(w) => w,
            _ => vec![],
        });
        for w in waiting {
            w(None);
        }
    }
}

/// Stands in for the page's parent: what it posts there comes to the host, and the host's answers
/// come as `message` events from that parent, as a frame's do. A hidden frame is the parent, so an
/// app checking `event.source === window.parent` hears them as its host's. The wheel's up and down
/// go on to the window when the page lies at its own height, unless a part of it under the pointer
/// scrolls itself and isn't at its end in the wheel's way. The main frame's only.
fn parent_shim(forward: bool) -> String {
    format!(
        r#"(() => {{
if (window.top !== window) return;
const wv = window.chrome && window.chrome.webview;
if (!wv) return;
const send = (m) => {{ try {{ wv.postMessage(m); }} catch (e) {{}} }};{WATCH}
const watch = watching((m) => send(JSON.stringify(m)));
const post = (m) => {{ watch.says(m); send(JSON.stringify(m)); }};
// The parent is made as it's first reached (a page's script, its document there by then): made
// as the document starts, it would be the document's root.
let host = null;
const parent = () => {{
  if (host) return host;
  try {{
    const f = document.createElement("iframe");
    f.style.display = "none";
    f.setAttribute("aria-hidden", "true");
    (document.body || document.documentElement).appendChild(f);
    host = f.contentWindow;
    host.postMessage = (m) => post(m);
  }} catch (e) {{ host = null; }}
  if (!host) host = {{ postMessage: (m) => post(m) }};
  return host;
}};
try {{ Object.defineProperty(window, "parent", {{ get: parent, configurable: true }}); }} catch (e) {{}}
let forward = {forward};
Object.defineProperty(window, "__switchForward", {{ value: (on) => {{ forward = on; }}, configurable: false }});
const scroller = (el) => {{
  for (let n = el; n && n !== document.documentElement && n !== document.body; n = n.parentElement) {{
    const s = getComputedStyle(n);
    if ((s.overflowY === "auto" || s.overflowY === "scroll") && n.scrollHeight > n.clientHeight + 1) return n;
  }}
  return null;
}};
window.addEventListener("wheel", (e) => {{
  if (!forward || e.ctrlKey || Math.abs(e.deltaY) < Math.abs(e.deltaX)) return;
  const n = scroller(e.target instanceof Element ? e.target : null);
  if (n !== null) {{
    const end = e.deltaY > 0 ? n.scrollTop + n.clientHeight >= n.scrollHeight - 1 : n.scrollTop <= 0;
    if (!end) return;
  }}
  e.preventDefault();
  send('{WHEEL}[' + e.deltaX + ',' + e.deltaY + ',' + e.deltaMode + ',' + Math.round(e.timeStamp) + ',' + e.isTrusted + ']}}');
}}, {{ passive: false, capture: true }});
const hear = (m) => {{
  let ev;
  const h = parent();
  try {{ ev = new MessageEvent("message", {{ data: m, origin: "*", source: h.window === h ? h : null }}); }} catch (e) {{ ev = new MessageEvent("message", {{ data: m, origin: "*" }}); }}
  window.dispatchEvent(ev);
  watch.hears(m);
}};
Object.defineProperty(window, "__switchHost", {{ value: hear, configurable: false }});
}})();"#
    )
}

/// What no page may do, in every frame as it starts: open a WebRTC peer connection (its connections
/// reach out past any CSP or rule), here or through a frame it makes.
fn guard_script() -> String {
    r#"(() => {
const strip = (w) => { try { for (const k of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCIceTransport", "RTCDtlsTransport", "RTCSctpTransport"]) { try { delete w[k]; } catch (e) {} try { Object.defineProperty(w, k, { value: undefined, writable: false, configurable: false }); } catch (e) {} } } catch (e) {} };
strip(window);
const frames = () => { try { for (let i = 0; i < window.length; i++) { try { strip(window[i]); } catch (e) {} } } catch (e) {} };
const after = (proto, names) => { for (const n of names) { const d = Object.getOwnPropertyDescriptor(proto, n); if (!d) continue; if (typeof d.value === "function") { const f = d.value; Object.defineProperty(proto, n, { ...d, value: function (...a) { const r = f.apply(this, a); frames(); return r; } }); } else if (d.set) { const s = d.set; Object.defineProperty(proto, n, { ...d, set: function (v) { s.call(this, v); frames(); } }); } } };
try {
  after(Node.prototype, ["appendChild", "insertBefore", "replaceChild"]);
  after(Element.prototype, ["append", "prepend", "before", "after", "replaceWith", "replaceChildren", "insertAdjacentElement", "insertAdjacentHTML", "innerHTML", "outerHTML"]);
  after(Document.prototype, ["write", "writeln"]);
  after(DocumentFragment.prototype, ["append", "prepend", "replaceChildren"]);
  const cw = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "contentWindow");
  Object.defineProperty(HTMLIFrameElement.prototype, "contentWindow", { ...cw, get: function () { const w = cw.get.call(this); if (w) strip(w); return w; } });
} catch (e) {}
})();"#
        .into()
}

/// What a sandboxed page can't reach is taken away before it runs: where this PC is, and writing the
/// clipboard, unless its permissions say. A link to a new window or the top is stopped as it's clicked.
fn sandbox_script(s: Sandbox) -> String {
    let mut js = String::from("(() => {");
    if !s.geolocation {
        js.push_str(r#"try { const no = function (_, fail) { if (fail) fail({ code: 1, message: "Not allowed" }); return 0; }; for (const k of ["getCurrentPosition", "watchPosition"]) Object.defineProperty(Geolocation.prototype, k, { value: no, writable: false, configurable: false }); } catch (e) {}"#);
    }
    if !s.clipboard_write {
        js.push_str(r#"try { const no = function () { return Promise.reject(new DOMException("Not allowed", "NotAllowedError")); }; for (const k of ["write", "writeText"]) Object.defineProperty(Clipboard.prototype, k, { value: no, writable: false, configurable: false }); } catch (e) {}"#);
    }
    js.push_str(r#"window.addEventListener("click", (e) => { const a = e.target && e.target.closest ? e.target.closest("a[href], area[href]") : null; if (!a) return; const t = (a.getAttribute("target") || "").toLowerCase(); if (t !== "" && t !== "_self") e.preventDefault(); }, true);"#);
    js.push_str("})();");
    js
}

/// A page holding `url` in a sandboxed frame filling it (scripts only: no origin, no forms, no top
/// navigation), what the frame posts to it passed to the host, and the keyboard given to it.
fn framed_page(url: &str) -> String {
    let src = url.replace('&', "&amp;").replace('"', "&quot;");
    format!(
        r#"<!doctype html><html><head><meta charset="utf-8"><style>html,body{{margin:0;height:100%;background:#000;overflow:hidden}}iframe{{border:0;width:100%;height:100%;display:block}}</style></head><body><iframe id="framed" sandbox="allow-scripts" src="{src}"></iframe><script>
const f = document.getElementById("framed");
window.addEventListener("message", (e) => {{ if (e.source === f.contentWindow) {{ try {{ window.chrome.webview.postMessage(JSON.stringify(e.data)); }} catch (x) {{}} }} }});
f.addEventListener("load", () => f.focus());
</script></body></html>"#
    )
}

/// Whether an address is one a CSP source names: a scheme (`https:`), or a host with its scheme or
/// not, `*.` for its subdomains; the host whole, not a prefix of a longer one.
fn source_matches(source: &str, url: &str) -> bool {
    let Ok(u) = url::Url::parse(url) else {
        return false;
    };
    let (scheme, rest) = match source.split_once("://") {
        Some((sc, r)) => (Some(sc), r),
        None if source.ends_with(':') => return u.scheme() == source.trim_end_matches(':'),
        None => (None, source),
    };
    if scheme.is_some_and(|sc| sc != u.scheme()) {
        return false;
    }
    let host = rest.split(['/', ':']).next().unwrap_or_default();
    let Some(h) = u.host_str() else { return false };
    match host.strip_prefix("*.") {
        Some(sub) => h.ends_with(&format!(".{sub}")),
        None => h.eq_ignore_ascii_case(host),
    }
}

/// Where it tried to go, its scheme and host only (an address may hold a credential).
fn where_to(url: &str) -> String {
    url::Url::parse(url).map(|u| format!("{}:{}", u.scheme(), u.host_str().unwrap_or(""))).unwrap_or_default()
}

/// Every page over each window, and this frame's overlays: their window, when each was laid out,
/// where, and whether it cuts the pages under it (else they hide).
struct Pages(RefCell<Vec<Weak<WebView>>>, RefCell<Vec<(gpui::WindowId, u64, Bounds<Pixels>, bool)>>);
impl Global for Pages {}

/// A page in a web view over a window.
pub struct WebView {
    shared: Rc<Shared>,
    core: Rc<RefCell<Option<Core>>>,
    /// Scripts asked for before the page was made.
    pending: RefCell<Vec<String>>,
    window: gpui::WindowId,
    /// Where this frame's prepaint put it.
    want: Cell<Option<Place>>,
    /// Where it is: its window's box and the page's.
    shown: Cell<Option<(RECT, RECT)>>,
    /// Its size in points, as last placed.
    size: Cell<(f64, f64)>,
    /// What's cut out of it, in its window's pixels.
    holes: RefCell<Vec<RECT>>,
    inbox: RefCell<Option<UnboundedReceiver<String>>>,
    title: RefCell<Option<String>>,
}

impl Drop for WebView {
    fn drop(&mut self) {
        if let Some(core) = self.core.borrow_mut().take() {
            unsafe {
                let _ = core.controller.Close();
            }
        }
        unsafe {
            let _ = DestroyWindow(self.shared.clip);
        }
    }
}

/// The clip window's class: it draws nothing of its own.
fn clip_class() -> PCWSTR {
    thread_local! { static DONE: Cell<bool> = const { Cell::new(false) }; }
    let name = w!("SwitchWebClip");
    if !DONE.with(|d| d.replace(true)) {
        let class = WNDCLASSW { lpfnWndProc: Some(clip_proc), hInstance: unsafe { GetModuleHandleW(None) }.map(|h| h.into()).unwrap_or_default(), lpszClassName: name, ..Default::default() };
        unsafe { RegisterClassW(&class) };
    }
    name
}

unsafe extern "system" fn clip_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_ERASEBKGND => LRESULT(1),
        WM_SETFOCUS => {
            // The keys given to the page's window go on into the page (before it's drawn, WebView2
            // leaves them here).
            if let Some(core) = BY_CLIP.with(|b| b.borrow().get(&(hwnd.0 as isize)).and_then(Weak::upgrade))
                && let Some(core) = &*core.borrow()
            {
                unsafe {
                    let _ = core.controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
                }
            }
            LRESULT(0)
        }
        WM_KEYS_BACK => {
            // A page took the keys on its own: back to the window holding it.
            let host = unsafe { GetParent(hwnd) }.unwrap_or_default();
            let f = unsafe { GetFocus() };
            if !f.is_invalid() && f != host && (f == hwnd || unsafe { IsChild(hwnd, f) }.as_bool()) {
                unsafe {
                    let _ = SetFocus(Some(host));
                }
            }
            LRESULT(0)
        }
        WM_DIALOG_DONE => {
            // A page's dialog answered: OK or not, and what its field held.
            let id = wparam.0 as u64;
            let said = unsafe { Box::from_raw(lparam.0 as *mut Option<String>) };
            if let Some((args, deferral)) = DIALOGS.with(|d| d.borrow_mut().remove(&id)) {
                unsafe {
                    if let Some(text) = *said {
                        let _ = args.SetResultText(&HSTRING::from(text));
                        let _ = args.Accept();
                    }
                    let _ = deferral.Complete();
                }
            }
            LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

/// gpui's window takes the keys back on a click anywhere on it, as a click out of a frame takes its
/// focus: a page holding them gives them up.
unsafe extern "system" fn host_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM, _id: usize, _data: usize) -> LRESULT {
    if matches!(msg, WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_XBUTTONDOWN) {
        let f = unsafe { GetFocus() };
        // Which page had the keys as it was clicked, if one did.
        let from = (!f.is_invalid() && f != hwnd && unsafe { IsChild(hwnd, f) }.as_bool())
            .then(|| {
                BY_CLIP.with(|b| {
                    b.borrow()
                        .iter()
                        .find(|(c, _)| {
                            let c = HWND(**c as *mut _);
                            c == f || unsafe { IsChild(c, f) }.as_bool()
                        })
                        .map(|(_, w)| w.clone())
                })
            })
            .flatten();
        CLICKED_FROM.with(|c| *c.borrow_mut() = from.map(|w| (hwnd.0 as isize, w)));
        if !f.is_invalid() && f != hwnd && unsafe { IsChild(hwnd, f) }.as_bool() {
            unsafe {
                let _ = SetFocus(Some(hwnd));
            }
        }
    }
    unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
}

fn host_of(window: &Window) -> Option<HWND> {
    let RawWindowHandle::Win32(h) = HasWindowHandle::window_handle(window).ok()?.as_raw() else {
        return None;
    };
    Some(HWND(h.hwnd.get() as *mut _))
}

/// The wheel's step the system counts lines by, as Chromium turns a notch into pixels.
fn wheel_lines() -> f64 {
    let mut lines: u32 = 3;
    unsafe {
        let _ = SystemParametersInfoW(SPI_GETWHEELSCROLLLINES, 0, Some(&mut lines as *mut u32 as *mut _), Default::default());
    }
    if lines == 0 || lines == u32::MAX { 3. } else { lines as f64 }
}

impl Shared {
    /// What the page posted: its wheel handed on goes to the window, the rest to the host.
    fn heard(&self, text: String) {
        if let Some(rest) = text.strip_prefix(WHEEL) {
            let v: Vec<f64> = rest.trim_end_matches('}').trim_matches(['[', ']']).split(',').filter_map(|x| x.trim().parse().ok()).collect();
            if let [_, dy, mode, ..] = v[..] {
                self.wheel(dy, mode);
            }
            return;
        }
        let _ = self.tx.unbounded_send(text);
    }

    /// The wheel's up and down as the window would have had it: Chromium's pixels back into the
    /// wheel's own units (120 a notch), the rest kept for the next.
    fn wheel(&self, dy: f64, mode: f64) {
        if !self.forward_wheel.get() {
            return;
        }
        let lines = wheel_lines();
        let units = match mode as u32 {
            // Lines, or a page (as many lines as a notch scrolls).
            1 => -dy * 120. / lines,
            2 => -dy * 120.,
            _ => -dy * 120. / (lines * 100. / 3.),
        } + self.wheel_rest.get();
        let whole = units.trunc();
        self.wheel_rest.set(units - whole);
        if whole == 0. {
            return;
        }
        let mut at = POINT::default();
        unsafe {
            let _ = GetCursorPos(&mut at);
        }
        let delta = (whole.clamp(-32000., 32000.) as i16) as u16 as usize;
        let lp = ((at.y as i16 as u16 as usize) << 16) | (at.x as i16 as u16 as usize);
        unsafe {
            let _ = PostMessageW(Some(self.host), WM_MOUSEWHEEL, WPARAM(delta << 16), LPARAM(lp as isize));
        }
    }

    /// The page took the keys: kept if the user clicked into it or the app handed them over, else
    /// given back to the window.
    fn got_focus(&self) {
        let granted = self.granted.get().is_some_and(|t| t.elapsed() < std::time::Duration::from_secs(2));
        let down = unsafe { [VK_LBUTTON, VK_RBUTTON, VK_MBUTTON].iter().any(|k| GetAsyncKeyState(k.0 as i32) as u16 & 0x8000 != 0) };
        let mut at = POINT::default();
        let mut r = RECT::default();
        let here = unsafe { GetCursorPos(&mut at).is_ok() && GetWindowRect(self.clip, &mut r).is_ok() } && at.x >= r.left && at.x < r.right && at.y >= r.top && at.y < r.bottom;
        // A grant lasts its two seconds: WebView2 may say it took the keys more than once.
        if granted || (down && here) {
            return;
        }
        // Not in the handler itself: WebView2 is in the middle of moving the focus.
        unsafe {
            let _ = PostMessageW(Some(self.clip), WM_KEYS_BACK, WPARAM(0), LPARAM(0));
        }
    }
}

/// A page's alert, confirm or prompt, as Windows' own: OK (and Cancel), and a field for a prompt;
/// shown off the app's thread, owned by its window, answered through the page's clip window.
fn dialog(args: ICoreWebView2ScriptDialogOpeningEventArgs, clip: HWND, host: HWND) {
    let kind = {
        let mut k = COREWEBVIEW2_SCRIPT_DIALOG_KIND::default();
        unsafe {
            let _ = args.Kind(&mut k);
        }
        k
    };
    if kind == COREWEBVIEW2_SCRIPT_DIALOG_KIND_BEFOREUNLOAD {
        return;
    }
    let message = take(|p| unsafe { args.Message(p) });
    let default = take(|p| unsafe { args.DefaultText(p) });
    let Ok(deferral) = (unsafe { args.GetDeferral() }) else {
        return;
    };
    let id = next_id();
    DIALOGS.with(|d| d.borrow_mut().insert(id, (args, deferral)));
    let title = {
        let mut buf = [0u16; 256];
        let n = unsafe { GetWindowTextW(host, &mut buf) };
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
    };
    let (clip, host) = (clip.0 as isize, host.0 as isize);
    std::thread::spawn(move || {
        let host = HWND(host as *mut _);
        let said: Option<String> = if kind == COREWEBVIEW2_SCRIPT_DIALOG_KIND_PROMPT {
            crate::webview_prompt::ask(host, &title, &message, &default)
        } else {
            let style = if kind == COREWEBVIEW2_SCRIPT_DIALOG_KIND_CONFIRM { MB_OKCANCEL } else { MB_OK };
            let r = unsafe { MessageBoxW(Some(host), &HSTRING::from(message.as_str()), &HSTRING::from(title.as_str()), style) };
            (r == IDOK).then(String::new)
        };
        let said = Box::into_raw(Box::new(said));
        unsafe {
            if PostMessageW(Some(HWND(clip as *mut _)), WM_DIALOG_DONE, WPARAM(id as usize), LPARAM(said as isize)).is_err() {
                drop(Box::from_raw(said));
            }
        }
    });
}

/// The items a page's context menu keeps: what's done to its words and pictures, nothing that
/// would navigate, save, print or inspect.
const MENU_KEPT: &[&str] = &["copy", "cut", "paste", "pasteAndMatchStyle", "selectAll", "copyLinkLocation", "copyImage", "copyImageLocation", "emoji", "undo", "redo", "spellCheck"];

fn trim_menu(args: &ICoreWebView2ContextMenuRequestedEventArgs) {
    let Ok(items) = (unsafe { args.MenuItems() }) else {
        return;
    };
    let mut n = 0u32;
    unsafe {
        let _ = items.Count(&mut n);
    }
    let mut kept = 0;
    let mut last_sep = true;
    let mut i = 0;
    while i < n {
        let Ok(item) = (unsafe { items.GetValueAtIndex(i) }) else {
            break;
        };
        let name = take(|p| unsafe { item.Name(p) });
        let mut kind = COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND::default();
        unsafe {
            let _ = item.Kind(&mut kind);
        }
        let sep = kind == COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SEPARATOR;
        let keep = if sep { !last_sep } else { MENU_KEPT.contains(&name.as_str()) || name.starts_with("spell") };
        if keep {
            last_sep = sep;
            if !sep {
                kept += 1;
            }
            i += 1;
        } else {
            unsafe {
                let _ = items.RemoveValueAtIndex(i);
            }
            n -= 1;
        }
    }
    if kept == 0 {
        unsafe {
            let _ = args.SetHandled(true);
        }
    }
}

impl WebView {
    /// A page over `window`, with `scripts` run first in it (after the parent's stand-in).
    pub fn new(window: &Window, source: Source, scripts: &[String], cx: &mut App) -> Option<Rc<Self>> {
        if !runtime() {
            return None;
        }
        let host = host_of(window)?;
        let clip = unsafe {
            CreateWindowExW(
                WS_EX_NOPARENTNOTIFY,
                clip_class(),
                PCWSTR::null(),
                WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
                0,
                0,
                0,
                0,
                Some(host),
                None,
                GetModuleHandleW(None).ok().map(|h| h.into()),
                None,
            )
        }
        .ok()?;
        // A click on the app gives a page's keys back.
        if SUBCLASSED.with(|s| s.borrow_mut().insert(host.0 as isize)) {
            unsafe {
                let _ = SetWindowSubclass(host, Some(host_proc), 0x5157, 0);
            }
        }
        let (tx, rx) = unbounded();
        let shared = Rc::new(Shared { health: Health::new(tx.clone()), tx, forward_wheel: Cell::new(true), granted: Cell::new(None), host, clip, wheel_rest: Cell::new(0.) });
        let sandbox = match &source {
            Source::Sandboxed { sandbox, .. } => Some(*sandbox),
            Source::Framed(_) => Some(Sandbox::default()),
            Source::Html { .. } => None,
        };
        let html = match &source {
            Source::Sandboxed { html, .. } => html.to_string(),
            Source::Framed(u) => framed_page(u),
            // Its relative addresses resolved against `base`, as WebKit's base URL does.
            Source::Html { html, base } => match base {
                Some(b) => format!(r#"<base href="{}">{html}"#, b.replace('&', "&amp;").replace('"', "&quot;")),
                None => html.to_string(),
            },
        };
        let allowed: Vec<String> = match &source {
            Source::Sandboxed { allowed, .. } => allowed.to_vec(),
            _ => vec![],
        };
        let frame = match &source {
            Source::Framed(u) => Some(url::Url::parse(u).map(|u| u.to_string()).unwrap_or_else(|_| u.to_string())),
            _ => None,
        };
        let page = format!("{PAGE_HOST}{}", next_id());
        let mut first: Vec<String> = vec![guard_script()];
        first.extend(sandbox.map(sandbox_script));
        first.extend(scripts.iter().cloned());
        let view = Rc::new(WebView {
            shared: shared.clone(),
            core: Rc::new(RefCell::new(None)),
            pending: RefCell::default(),
            window: gpui::Window::window_handle(window).window_id(),
            want: Cell::new(None),
            shown: Cell::new(None),
            size: Cell::new((0., 0.)),
            holes: RefCell::default(),
            inbox: RefCell::new(Some(rx)),
            title: RefCell::new(None),
        });
        let weak = Rc::downgrade(&view);
        with_env(move |env| {
            let Some(held) = weak.upgrade() else { return };
            let Some(env) = env else {
                held.shared.health.gone("WebView2's environment failed");
                return;
            };
            let weak2 = weak.clone();
            let env2 = env.clone();
            let made = CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |result, controller| {
                let Some(controller) = result.as_ref().ok().and(controller) else {
                    // A page gone before it was made is aborted, as it should be.
                    if let Some(view) = weak2.upgrade() {
                        view.shared.health.gone(&format!("WebView2 made no page: {:?}", result.err()));
                    }
                    return Ok(());
                };
                let Some(view) = weak2.upgrade() else {
                    unsafe {
                        let _ = controller.Close();
                    }
                    return Ok(());
                };
                if let Err(e) = view.made(controller, &env2, Made { html, page, sandbox, allowed, frame, first }) {
                    view.shared.health.gone(&format!("its setup failed: {e}"));
                }
                Ok(())
            }));
            let r = (|| -> windows::core::Result<()> {
                let env10: ICoreWebView2Environment10 = env.cast()?;
                let options = unsafe { env10.CreateCoreWebView2ControllerOptions() }?;
                // A sandboxed page's storage is gone with it.
                unsafe { options.SetIsInPrivateModeEnabled(sandbox.is_some()) }?;
                unsafe { env10.CreateCoreWebView2ControllerWithOptions(clip, &options, &made) }
            })();
            if let Err(e) = r {
                held.shared.health.gone(&format!("WebView2 made no page: {e}"));
            }
        });
        if !cx.has_global::<Pages>() {
            cx.set_global(Pages(RefCell::default(), RefCell::default()));
        }
        cx.global::<Pages>().0.borrow_mut().push(Rc::downgrade(&view));
        Some(view)
    }

    /// The page WebView2 made: set as the Mac's is, then loaded.
    fn made(self: &Rc<Self>, controller: ICoreWebView2Controller, env: &ICoreWebView2Environment, m: Made) -> windows::core::Result<()> {
        let web = unsafe { controller.CoreWebView2() }?;
        let shared = self.shared.clone();
        unsafe {
            // Its own background is none: what's under it shows until it draws.
            if let Ok(c2) = controller.cast::<ICoreWebView2Controller2>() {
                let _ = c2.SetDefaultBackgroundColor(COREWEBVIEW2_COLOR { A: 0, R: 255, G: 255, B: 255 });
            }
            let settings = web.Settings()?;
            let _ = settings.SetAreDevToolsEnabled(std::env::var_os("SWITCH_GPUI_DEVTOOLS").is_some());
            let _ = settings.SetAreDefaultScriptDialogsEnabled(false);
            let _ = settings.SetIsStatusBarEnabled(false);
            let _ = settings.SetIsZoomControlEnabled(false);
            let _ = settings.SetAreHostObjectsAllowed(false);
            let _ = settings.SetIsBuiltInErrorPageEnabled(false);
            if let Ok(s) = settings.cast::<ICoreWebView2Settings3>() {
                // No reload, print, find or devtools keys: the editing keys stay.
                let _ = s.SetAreBrowserAcceleratorKeysEnabled(false);
            }
            if let Ok(s) = settings.cast::<ICoreWebView2Settings4>() {
                let _ = s.SetIsPasswordAutosaveEnabled(false);
                let _ = s.SetIsGeneralAutofillEnabled(false);
            }
            if let Ok(s) = settings.cast::<ICoreWebView2Settings5>() {
                let _ = s.SetIsPinchZoomEnabled(false);
            }
            if let Ok(s) = settings.cast::<ICoreWebView2Settings6>() {
                let _ = s.SetIsSwipeNavigationEnabled(false);
            }
            scheme_of(&web);
            web.AddScriptToExecuteOnDocumentCreated(&HSTRING::from(parent_shim(shared.forward_wheel.get())), None)?;
            for js in &m.first {
                web.AddScriptToExecuteOnDocumentCreated(&HSTRING::from(js.as_str()), None)?;
            }
            let mut token = 0i64;
            // What the page posts to its parent, and whether it's up.
            let (s, page) = (shared.clone(), HSTRING::from(m.page.as_str()));
            web.add_WebMessageReceived(
                &WebMessageReceivedEventHandler::create(Box::new(move |web, args| {
                    let (Some(web), Some(args)) = (web, args) else { return Ok(()) };
                    let text = take(|p| args.TryGetWebMessageAsString(p));
                    match s.health.heard(&text) {
                        Some(true) => web.Navigate(&page)?,
                        Some(false) => {}
                        None if text.is_empty() => {}
                        None => s.heard(text),
                    }
                    Ok(())
                })),
                &mut token,
            )?;
            // Its process ended: it's loaded again, in a new one. The browser's own takes every page
            // with it, and the next page made starts another.
            let (s, page) = (shared.clone(), HSTRING::from(m.page.as_str()));
            web.add_ProcessFailed(
                &ProcessFailedEventHandler::create(Box::new(move |web, args| {
                    let (Some(web), Some(args)) = (web, args) else { return Ok(()) };
                    let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                    args.ProcessFailedKind(&mut kind)?;
                    match kind {
                        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED if s.health.blank("its process ended", true) => web.Navigate(&page)?,
                        COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => {
                            ENV.with(|e| {
                                let mut e = e.borrow_mut();
                                if matches!(*e, EnvState::Ready(_)) {
                                    *e = EnvState::None;
                                }
                            });
                            s.health.gone("WebView2's process ended");
                        }
                        _ => {}
                    }
                    Ok(())
                })),
                &mut token,
            )?;
            // Its document, served here; a sandboxed page's other loads only from what its CSP names.
            let (html, page, sandboxed, framed) = (m.html, m.page.clone(), m.sandbox.is_some(), matches!(m.frame, Some(_)));
            let allowed = m.allowed.clone();
            let env2 = env.clone();
            if sandboxed && !framed {
                match web.cast::<ICoreWebView2_22>() {
                    Ok(w22) => w22.AddWebResourceRequestedFilterWithRequestSourceKinds(w!("*"), COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL, COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL)?,
                    Err(_) => web.AddWebResourceRequestedFilter(w!("*"), COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL)?,
                }
            } else {
                web.AddWebResourceRequestedFilter(&HSTRING::from(format!("{page}*")), COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL)?;
            }
            web.add_WebResourceRequested(
                &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else { return Ok(()) };
                    let request = args.Request()?;
                    let url = take(|p| request.Uri(p));
                    if url == page {
                        let mut headers = String::from("Content-Type: text/html; charset=utf-8\r\nCache-Control: no-store");
                        if sandboxed && !framed {
                            // An opaque origin, as A2UI's frame (scripts, forms and modals; no
                            // popups, no top navigation, no same origin).
                            headers.push_str("\r\nContent-Security-Policy: sandbox allow-scripts allow-forms allow-modals");
                        }
                        let stream: Option<IStream> = SHCreateMemStream(Some(html.as_bytes()));
                        let response = env2.CreateWebResourceResponse(stream.as_ref(), 200, w!("OK"), &HSTRING::from(headers))?;
                        args.SetResponse(&response)?;
                        return Ok(());
                    }
                    if !sandboxed || framed {
                        return Ok(());
                    }
                    let ok = url.starts_with("data:") || url.starts_with("blob:") || url.starts_with("about:") || allowed.iter().any(|d| source_matches(d, &url));
                    if !ok {
                        // Its host's other addresses (a favicon) are nothing, quietly.
                        if !url.starts_with(PAGE_HOST) {
                            log::info!("page load refused: {}", where_to(&url));
                        }
                        let response = env2.CreateWebResourceResponse(None, 403, w!("Blocked"), w!(""))?;
                        args.SetResponse(&response)?;
                    }
                    Ok(())
                })),
                &mut token,
            )?;
            // No new windows, from any page.
            web.add_NewWindowRequested(
                &NewWindowRequestedEventHandler::create(Box::new(move |_, args| {
                    if let Some(args) = args {
                        let url = take(|p| args.Uri(p));
                        log::info!("page window refused: {}", where_to(&url));
                        args.SetHandled(true)?;
                    }
                    Ok(())
                })),
                &mut token,
            )?;
            if let Ok(w4) = web.cast::<ICoreWebView2_4>() {
                let _ = w4.add_DownloadStarting(
                    &DownloadStartingEventHandler::create(Box::new(move |_, args| {
                        if let Some(args) = args {
                            args.SetCancel(true)?;
                            args.SetHandled(true)?;
                        }
                        Ok(())
                    })),
                    &mut token,
                );
            }
            if let Ok(w11) = web.cast::<ICoreWebView2_11>() {
                let _ = w11.add_ContextMenuRequested(
                    &ContextMenuRequestedEventHandler::create(Box::new(move |_, args| {
                        if let Some(args) = args {
                            trim_menu(&args);
                        }
                        Ok(())
                    })),
                    &mut token,
                );
            }
            // The keys are the page's only when the user clicks into it, or the app hands them over.
            let s = shared.clone();
            controller.add_GotFocus(
                &FocusChangedEventHandler::create(Box::new(move |_, _| {
                    s.got_focus();
                    Ok(())
                })),
                &mut token,
            )?;
            let (host, clip) = (shared.host, shared.clip);
            if let Some(sandbox) = m.sandbox {
                // It stays on the document it was given, a framed page's address, and frames of its
                // own from sources it may frame.
                let main = m.page.clone();
                web.add_NavigationStarting(
                    &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                        let Some(args) = args else { return Ok(()) };
                        let url = take(|p| args.Uri(p));
                        if !(url == main || url.starts_with("about:")) {
                            log::info!("page navigation refused: {}", where_to(&url));
                            args.SetCancel(true)?;
                        }
                        Ok(())
                    })),
                    &mut token,
                )?;
                let (frame, frames) = (m.frame.clone(), m.allowed.clone());
                web.add_FrameNavigationStarting(
                    &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                        let Some(args) = args else { return Ok(()) };
                        let url = take(|p| args.Uri(p));
                        let ok = url.starts_with("about:") || frame.as_deref().is_some_and(|f| url == f) || frames.iter().any(|d| source_matches(d, &url));
                        if !ok {
                            log::info!("page navigation refused: {}", where_to(&url));
                            args.SetCancel(true)?;
                        }
                        Ok(())
                    })),
                    &mut token,
                )?;
                // The camera, the microphone and where this PC is only as its permissions say (the
                // user is asked), never anything else.
                web.add_PermissionRequested(
                    &PermissionRequestedEventHandler::create(Box::new(move |_, args| {
                        let Some(args) = args else { return Ok(()) };
                        let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                        args.PermissionKind(&mut kind)?;
                        let ok = match kind {
                            COREWEBVIEW2_PERMISSION_KIND_CAMERA => sandbox.camera,
                            COREWEBVIEW2_PERMISSION_KIND_MICROPHONE => sandbox.microphone,
                            COREWEBVIEW2_PERMISSION_KIND_GEOLOCATION => sandbox.geolocation,
                            _ => false,
                        };
                        args.SetState(if ok { COREWEBVIEW2_PERMISSION_STATE_DEFAULT } else { COREWEBVIEW2_PERMISSION_STATE_DENY })?;
                        Ok(())
                    })),
                    &mut token,
                )?;
                // Its alert, confirm and prompt, as a frame allowed modals shows them.
                web.add_ScriptDialogOpening(
                    &ScriptDialogOpeningEventHandler::create(Box::new(move |_, args| {
                        if let Some(args) = args {
                            dialog(args, clip, host);
                        }
                        Ok(())
                    })),
                    &mut token,
                )?;
            }
            // `$SWITCH_GPUI_WEBVIEW_PROBE` (shot builds): a script run in each page as it loads, its
            // answer logged.
            // Shot builds say when a page starts and stops playing sound.
            #[cfg(feature = "shot")]
            if let Ok(w8) = web.cast::<ICoreWebView2_8>() {
                let w = w8.clone();
                w8.add_IsDocumentPlayingAudioChanged(
                    &webview2_com::IsDocumentPlayingAudioChangedEventHandler::create(Box::new(move |_, _| {
                        let mut on = windows::core::BOOL::default();
                        let _ = w.IsDocumentPlayingAudio(&mut on);
                        log::info!("webview playing audio: {}", on.as_bool());
                        Ok(())
                    })),
                    &mut token,
                )?;
            }
            #[cfg(feature = "shot")]
            if let Ok(js) = std::env::var("SWITCH_GPUI_WEBVIEW_PROBE") {
                let w = web.clone();
                web.add_NavigationCompleted(
                    &webview2_com::NavigationCompletedEventHandler::create(Box::new(move |_, _| {
                        let _ = w.ExecuteScript(
                            &HSTRING::from(js.as_str()),
                            &webview2_com::ExecuteScriptCompletedHandler::create(Box::new(|r, out| {
                                log::info!("webview probe: {r:?} {out}");
                                Ok(())
                            })),
                        );
                        Ok(())
                    })),
                    &mut token,
                )?;
            }
            web.Navigate(&HSTRING::from(m.page.as_str()))?;
        }
        CORES.with(|c| {
            let mut c = c.borrow_mut();
            c.retain(|w| w.strong_count() > 0);
            c.push(Rc::downgrade(&self.core));
        });
        *self.core.borrow_mut() = Some(Core { controller, web });
        BY_CLIP.with(|b| {
            let mut b = b.borrow_mut();
            b.retain(|_, w| w.strong_count() > 0);
            b.insert(self.shared.clip.0 as isize, Rc::downgrade(&self.core));
        });
        // What was asked for meanwhile: where it goes, its name, its scripts.
        if let Some((_, r)) = self.shown.get() {
            self.bounds(r);
        }
        let title = self.title.borrow().clone();
        if let Some(t) = title {
            self.set_title(&t);
        }
        for js in self.pending.take() {
            self.eval(&js);
        }
        // The keys, if the app handed them over before it was made (a live screen opened).
        if self.shared.granted.get().is_some() {
            self.focus();
        }
        Ok(())
    }

    fn bounds(&self, r: RECT) {
        if let Some(core) = &*self.core.borrow() {
            unsafe {
                let _ = core.controller.SetBounds(r);
            }
        }
    }

    /// What the page posts to its parent, as JSON text, once (the host's to read). They end while the
    /// page is still held only when it's gone for good.
    pub fn messages(&self) -> Option<UnboundedReceiver<String>> {
        self.inbox.borrow_mut().take()
    }

    /// Hands the page a message from its parent.
    pub fn post(&self, message: &serde_json::Value) {
        self.eval(&format!("window.__switchHost && window.__switchHost({message});"));
    }

    /// Runs a script in the page.
    pub fn eval(&self, js: &str) {
        match &*self.core.borrow() {
            Some(core) => unsafe {
                let _ = core.web.ExecuteScript(&HSTRING::from(js), None);
            },
            None => self.pending.borrow_mut().push(js.to_string()),
        }
    }

    /// Whether the wheel's up and down go on to the window (a page at its own height), or stay the
    /// page's (a page that fills a window, a remote screen).
    pub fn forward_wheel(&self, on: bool) {
        if self.shared.forward_wheel.replace(on) != on {
            self.eval(&format!("window.__switchForward && window.__switchForward({on});"));
        }
    }

    /// What a screen reader calls it.
    pub fn set_title(&self, title: &str) {
        *self.title.borrow_mut() = Some(title.to_string());
        unsafe {
            let _ = SetWindowTextW(self.shared.clip, &HSTRING::from(title));
        }
    }

    /// What a report calls it.
    pub fn named(&self, name: &str) {
        self.shared.health.named(name);
    }

    /// Whether clicks go through to the window under it: a window that's off takes none.
    pub fn passthrough(&self, on: bool) {
        unsafe {
            let _ = EnableWindow(self.shared.clip, !on);
        }
    }

    /// Whether it's on screen now.
    pub fn is_shown(&self) -> bool {
        unsafe { IsWindowVisible(self.shared.clip) }.as_bool()
    }

    /// Copy as it reaches the page when it has the keys.
    #[cfg(feature = "shot")]
    pub fn copy(&self) {
        self.focus();
        if let Some(core) = &*self.core.borrow() {
            copy_in(&core.web);
        }
    }

    /// Takes the keyboard.
    pub fn focus(&self) {
        self.shared.granted.set(Some(std::time::Instant::now()));
        if let Some(core) = &*self.core.borrow() {
            unsafe {
                let _ = core.controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
            }
        }
    }

    /// Sets where the view goes: over `at`, clipped to `within`, both in the window's coordinates.
    /// It's put there in this frame's paint, once every overlay has said where it is.
    pub fn place(&self, at: Bounds<Pixels>, within: Bounds<Pixels>, window: &Window) {
        let s = window.scale_factor();
        let within = within.intersect(&Bounds::new(gpui::point(px(0.), px(0.)), window.viewport_size()));
        let seen = at.intersect(&within);
        let r = |b: Bounds<Pixels>| {
            let (x, y) = ((f32::from(b.origin.x) * s).round() as i32, (f32::from(b.origin.y) * s).round() as i32);
            let (x2, y2) = ((f32::from(b.origin.x + b.size.width) * s).round() as i32, (f32::from(b.origin.y + b.size.height) * s).round() as i32);
            RECT { left: x, top: y, right: x2, bottom: y2 }
        };
        let (clip, page) = (r(seen), r(at));
        self.want.set(Some(Place {
            clip,
            web: RECT { left: page.left - clip.left, top: page.top - clip.top, right: page.right - clip.left, bottom: page.bottom - clip.top },
            seen,
            order: next_order(),
            size: (f64::from(f32::from(at.size.width)), f64::from(f32::from(at.size.height))),
            scale: s,
        }));
    }

    /// The size it was last placed at, in points.
    pub fn size(&self) -> (f64, f64) {
        self.size.get()
    }

    fn apply(&self, covers: &[(u64, Bounds<Pixels>, bool)]) {
        // Under something drawn over the window (Ctrl+K, a menu, a popup, a tooltip), it hides: a
        // window over gpui's would otherwise draw over what's meant to be over it.
        let mut want = self.want.take().filter(|p| !covers.iter().any(|(o, c, cut)| !cut && *o > p.order && c.intersects(&p.seen)));
        let clip = self.shared.clip;
        // Laid out with nothing to see (a sound's page, at no height): still shown to WebView2, a
        // pixel with nothing in it, as a page never shown loads no media and plays none.
        if let Some(p) = want.as_mut()
            && (p.clip.right <= p.clip.left || p.clip.bottom <= p.clip.top)
        {
            let (x, y) = (p.clip.left, p.clip.top);
            p.clip = RECT { left: x, top: y, right: x + 1, bottom: y + 1 };
            p.web = RECT { left: 0, top: 0, right: 1, bottom: 1 };
            // Its whole pixel cut away (`cut` puts it back once it's seen).
            if *self.holes.borrow() != [RECT::default()] {
                unsafe {
                    SetWindowRgn(clip, Some(CreateRectRgn(0, 0, 0, 0)), false);
                }
                *self.holes.borrow_mut() = vec![RECT::default()];
            }
            if self.shown.get().is_none_or(|(c, _)| c != p.clip) {
                unsafe {
                    let _ = SetWindowPos(clip, None, x, y, 1, 1, SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOCOPYBITS);
                }
                self.bounds(p.web);
                self.shown.set(Some((p.clip, p.web)));
            }
            self.size.set(p.size);
            unsafe {
                if !IsWindowVisible(clip).as_bool() {
                    let _ = ShowWindow(clip, SW_SHOWNA);
                }
            }
            return;
        }
        match want {
            Some(p) => {
                // Something small over it (Latest, a scroll thumb) cuts it away there instead.
                let holes: Vec<RECT> = covers
                    .iter()
                    .filter(|(o, c, cut)| *cut && *o > p.order && c.intersects(&p.seen))
                    .map(|(_, c, _)| {
                        let c = c.intersect(&p.seen);
                        let s = p.scale;
                        RECT {
                            left: (f32::from(c.origin.x) * s).round() as i32 - p.clip.left,
                            top: (f32::from(c.origin.y) * s).round() as i32 - p.clip.top,
                            right: (f32::from(c.origin.x + c.size.width) * s).round() as i32 - p.clip.left,
                            bottom: (f32::from(c.origin.y + c.size.height) * s).round() as i32 - p.clip.top,
                        }
                    })
                    .collect();
                let sig = (p.clip, p.web);
                let was = self.shown.get();
                let moved = was.is_none_or(|(c, _)| c != p.clip);
                if moved {
                    unsafe {
                        let _ = SetWindowPos(clip, None, p.clip.left, p.clip.top, p.clip.right - p.clip.left, p.clip.bottom - p.clip.top, SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOCOPYBITS);
                        // A window's move reaches the screen a composition after a frame gpui
                        // shows now: waiting for the composition that takes it puts gpui's frame on
                        // the same one. Measured on Windows mid-scroll: without it the rows led
                        // the page by a step in about 4 captures of 10; with it, about 1 in 36.
                        let _ = windows::Win32::Graphics::Dwm::DwmFlush();
                    }
                }
                if was.is_none_or(|(_, w)| w != p.web) {
                    self.bounds(p.web);
                }
                self.cut(&p.clip, holes);
                self.shown.set(Some(sig));
                self.size.set(p.size);
                unsafe {
                    if !IsWindowVisible(clip).as_bool() {
                        let _ = ShowWindow(clip, SW_SHOWNA);
                        // The keys handed over while it was hidden, which a hidden window can't take.
                        if self.shared.granted.get().is_some() {
                            self.focus();
                        }
                    }
                }
            }
            None => unsafe {
                if IsWindowVisible(clip).as_bool() {
                    let _ = ShowWindow(clip, SW_HIDE);
                }
            },
        }
    }

    /// Cuts `holes` (in its window's pixels) out of what shows and what's clicked: its window's region.
    fn cut(&self, clip: &RECT, holes: Vec<RECT>) {
        if *self.holes.borrow() == holes {
            return;
        }
        unsafe {
            if holes.is_empty() {
                let _ = SetWindowRgn(self.shared.clip, None, true);
            } else {
                let all = CreateRectRgn(0, 0, clip.right - clip.left, clip.bottom - clip.top);
                for h in &holes {
                    let r = CreateRectRgn(h.left, h.top, h.right, h.bottom);
                    CombineRgn(Some(all), Some(all), Some(r), RGN_DIFF);
                    let _ = DeleteObject(HGDIOBJ(r.0));
                }
                // The window owns the region now.
                SetWindowRgn(self.shared.clip, Some(all), true);
            }
        }
        *self.holes.borrow_mut() = holes;
    }
}

struct Made {
    html: String,
    page: String,
    sandbox: Option<Sandbox>,
    allowed: Vec<String>,
    frame: Option<String>,
    first: Vec<String>,
}

/// A page's appearance: the app's, or the system's when it follows it. Its profile's preference
/// alone doesn't reach a page in a private profile, so its media is set as DevTools would.
fn scheme_of(web: &ICoreWebView2) {
    let dark = SCHEME.with(Cell::get);
    let scheme = match dark {
        Some(true) => COREWEBVIEW2_PREFERRED_COLOR_SCHEME_DARK,
        Some(false) => COREWEBVIEW2_PREFERRED_COLOR_SCHEME_LIGHT,
        None => COREWEBVIEW2_PREFERRED_COLOR_SCHEME_AUTO,
    };
    if let Ok(w13) = web.cast::<ICoreWebView2_13>()
        && let Ok(profile) = unsafe { w13.Profile() }
    {
        unsafe {
            let _ = profile.SetPreferredColorScheme(scheme);
        }
    }
    let value = match dark {
        Some(true) => "dark",
        Some(false) => "light",
        None => "",
    };
    let params = format!(r#"{{"features":[{{"name":"prefers-color-scheme","value":"{value}"}}]}}"#);
    unsafe {
        let _ = web.CallDevToolsProtocolMethod(w!("Emulation.setEmulatedMedia"), &HSTRING::from(params), None);
    }
}

/// The appearance the app shows (dark, light, or the system's when None): its pages' media query
/// says it too.
pub fn set_appearance(dark: Option<bool>) {
    if SCHEME.with(|s| s.replace(dark)) == dark {
        return;
    }
    CORES.with(|c| {
        for core in c.borrow().iter().filter_map(Weak::upgrade) {
            if let Some(core) = &*core.borrow() {
                scheme_of(&core.web);
            }
        }
    });
}

/// The pages of a window put where this draw laid them (a page it didn't draw is hidden), once a draw.
fn apply_window(id: gpui::WindowId, cx: &App) {
    let fresh = DRAWS.with(|d| {
        let mut d = d.borrow_mut();
        let e = d.entry(id).or_insert((0, 0));
        let fresh = e.1 != e.0;
        e.1 = e.0;
        fresh
    });
    if !fresh {
        return;
    }
    let Some(pages) = cx.try_global::<Pages>() else {
        return;
    };
    let covers: Vec<(u64, Bounds<Pixels>, bool)> = pages.1.borrow().iter().filter(|(w, ..)| *w == id).map(|(_, o, b, cut)| (*o, *b, *cut)).collect();
    let held: Vec<Rc<WebView>> = pages.0.borrow().iter().filter_map(Weak::upgrade).filter(|p| p.window == id).collect();
    for p in &held {
        p.apply(&covers);
    }
}

/// As a window's frame starts drawing: its overlays and pages say where they are as they're laid
/// out, and its pages are put there in its paint. A draw that paints none hides them as the next
/// frame starts. Called from each window's root render.
pub fn start_frame(window: &mut Window, cx: &mut App) {
    let Some(pages) = cx.try_global::<Pages>() else {
        return;
    };
    let id = gpui::Window::window_handle(window).window_id();
    let mut held = pages.0.borrow_mut();
    held.retain(|p| p.strong_count() > 0);
    let mine = held.iter().filter_map(Weak::upgrade).any(|p| p.window == id);
    drop(held);
    pages.1.borrow_mut().retain(|(w, ..)| *w != id);
    DRAWS.with(|d| d.borrow_mut().entry(id).or_insert((0, 0)).0 += 1);
    if !mine {
        return;
    }
    window.on_next_frame(move |_, cx| apply_window(id, cx));
}

/// Edit ▸ Copy from the menus a click on `window` opened, while a page had the keys: copies what's
/// selected in that page, as the Mac's Copy reaches the page with the keys. True if it did; false
/// when the keys were the app's (its own Copy then).
pub fn copy_from_menu(window: &Window) -> bool {
    let Some(host) = host_of(window) else {
        return false;
    };
    // From a menu: its window, not this one, is in front as it's chosen.
    if unsafe { GetForegroundWindow() } == host {
        return false;
    }
    let Some(core) = CLICKED_FROM.with(|c| c.borrow().as_ref().filter(|(h, _)| *h == host.0 as isize).and_then(|(_, w)| w.upgrade())) else {
        return false;
    };
    let Some(core) = &*core.borrow() else {
        return false;
    };
    copy_in(&core.web);
    true
}

/// Copy in a page as the user's own act, as their Copy is: the page's `copy` event runs, and the
/// clipboard isn't refused it for want of a gesture.
fn copy_in(web: &ICoreWebView2) {
    unsafe {
        let _ = web.CallDevToolsProtocolMethod(w!("Runtime.evaluate"), w!(r#"{"expression":"document.execCommand('copy')","userGesture":true}"#), None);
    }
}

/// gpui's window takes the keyboard back: its focus moved to one of its own fields while a page had
/// the keys.
pub fn keys_to_app(window: &Window) {
    let Some(host) = host_of(window) else { return };
    unsafe {
        let f = GetFocus();
        if !f.is_invalid() && f != host && IsChild(host, f).as_bool() {
            let _ = SetFocus(Some(host));
        }
    }
}

/// gpui's window takes the keyboard when nothing in it has it while it's the active one.
pub fn keys_from_nothing(window: &Window) {
    let Some(host) = host_of(window) else { return };
    unsafe {
        if GetFocus().is_invalid() && GetActiveWindow() == host {
            let _ = SetFocus(Some(host));
        }
    }
}

/// Says that something drawn over the window covers `bounds` this frame: a page under it hides.
pub fn cover(bounds: Bounds<Pixels>, window: &Window, cx: &App) {
    over(bounds, false, window, cx);
}

/// Says that something small drawn over the window (a scroll thumb) is at `bounds` this frame: it's
/// cut out of a page under it, which stays.
pub fn cut(bounds: Bounds<Pixels>, window: &Window, cx: &App) {
    over(bounds, true, window, cx);
}

fn over(bounds: Bounds<Pixels>, cut: bool, window: &Window, cx: &App) {
    if let Some(pages) = cx.try_global::<Pages>() {
        pages.1.borrow_mut().push((gpui::Window::window_handle(window).window_id(), next_order(), bounds, cut));
    }
}

/// Put in anything drawn over the window (a popup, a menu, a sheet, a tooltip): its whole box
/// covers the pages under it.
pub fn covering() -> impl IntoElement {
    canvas(|bounds, window, cx| cover(bounds, window, cx), |_, _, _, _| {}).absolute().top_0().left_0().size_full()
}

/// Put in something small drawn over the pages (Latest, a scroll thumb): its box is cut out of the
/// pages under it, which stay.
pub fn cutting() -> impl IntoElement {
    canvas(|bounds, window, cx| cut(bounds, window, cx), |_, _, _, _| {}).absolute().top_0().left_0().size_full()
}

/// A page's place in the layout: `height` tall (or all its parent's room), the full width; its
/// window goes over it, clipped to what clips the element (a list's edges).
pub fn slot(view: Rc<WebView>, height: Option<Pixels>) -> AnyElement {
    let id = view.window;
    div()
        .w_full()
        .map(|d| match height {
            Some(h) => d.h(h),
            None => d.size_full(),
        })
        .child(
            canvas(
                move |bounds, window, _| {
                    let within = window.content_mask().bounds;
                    view.place(bounds, within, window);
                },
                // Every page and overlay has said where it is by the paint: the pages go there now,
                // in the frame gpui shows next.
                move |_, _, _, cx| apply_window(id, cx),
            )
            .size_full(),
        )
        .into_any_element()
}
