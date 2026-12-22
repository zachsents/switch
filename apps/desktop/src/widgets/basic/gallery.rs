//! The basic parts in the gallery (the desktop's `widgets/basic/gallery.tsx`, dev only): fixture
//! surfaces taken through the host's processor as an extension's widget is, drawn in a cell. With
//! `$SWITCH_GPUI_SHOT` set and `parts` among `$SWITCH_GPUI_PAGES`, a window shows them and is saved,
//! then driven by `$SWITCH_GPUI_STEPS` and saved as it says.

use std::time::Duration;

use gpui::{
    App, AppContext, Bounds, Context, IntoElement, ParentElement, Render, Styled, Window, WindowBounds, WindowOptions, div, point, px, size,
};
use serde_json::{Value, json};

use crate::a2ui::BASIC_CATALOG;
use switch_ui::look::{Look, SANS};
use crate::widgets::host::Host;
use crate::widgets::render::{self, Ctx};

/// A surface of `components` in the basic catalog, its data model `data`, its root a column of them
/// (those not placed by another).
fn basic(components: Vec<Value>, data: Value) -> Vec<Value> {
    let inner: Vec<Value> = components.iter().flat_map(|c| ["child", "trigger", "content"].iter().filter_map(|k| c.get(*k).cloned()).chain(c.get("children").and_then(Value::as_array).cloned().unwrap_or_default()).chain(c.get("tabs").and_then(Value::as_array).into_iter().flatten().filter_map(|t| t.get("child").cloned()).collect::<Vec<_>>())).collect();
    let ids: Vec<Value> = components.iter().filter_map(|c| c.get("id").cloned()).filter(|id| !inner.contains(id)).collect();
    let mut all = vec![json!({ "id": "root", "component": "Column", "children": ids })];
    all.extend(components);
    vec![
        json!({ "version": "1.0", "createSurface": { "surfaceId": "fixture", "catalogId": BASIC_CATALOG } }),
        json!({ "version": "1.0", "updateComponents": { "surfaceId": "fixture", "components": all } }),
        json!({ "version": "1.0", "updateDataModel": { "surfaceId": "fixture", "path": "/", "value": data } }),
    ]
}

/// A surface of `components` in Switch's catalog, its root a column of them.
fn house(components: Vec<Value>, data: Value) -> Vec<Value> {
    let ids: Vec<Value> = components.iter().filter_map(|c| c.get("id").cloned()).collect();
    let mut all = vec![json!({ "id": "root", "component": "Column", "catalogId": BASIC_CATALOG, "children": ids })];
    all.extend(components);
    vec![
        json!({ "version": "1.0", "createSurface": { "surfaceId": "fixture", "catalogId": crate::a2ui::SWITCH_CATALOG } }),
        json!({ "version": "1.0", "updateComponents": { "surfaceId": "fixture", "components": all } }),
        json!({ "version": "1.0", "updateDataModel": { "surfaceId": "fixture", "path": "/", "value": data } }),
    ]
}

/// One part alone in Switch's catalog or the basic one, its root.
fn alone(catalog: &str, mut c: Value) -> Vec<Value> {
    c["id"] = json!("root");
    vec![
        json!({ "version": "1.0", "createSurface": { "surfaceId": "fixture", "catalogId": catalog } }),
        json!({ "version": "1.0", "updateComponents": { "surfaceId": "fixture", "components": [c] } }),
    ]
}

/// A parametric part as the analysis extension's part widget draws one: its Model of the model at
/// `src` (a blob's route), with a slider, a toggle and a choice bound to its build's values.
fn model_fixtures(src: &str) -> Vec<(&'static str, Vec<Value>)> {
    let sw = crate::a2ui::SWITCH_CATALOG;
    let components = vec![
        json!({ "id": "root", "component": "Column", "catalogId": BASIC_CATALOG, "children": ["view", "sliders", "toggles", "choices"] }),
        json!({ "id": "view", "component": "Model", "src": { "@path": "/src" }, "name": { "@path": "/name" }, "material": { "@path": "/material" }, "error": { "@path": "/error" },
            "action": { "event": { "name": "part_build", "context": { "sliders": { "@path": "/sliders" }, "toggles": { "@path": "/toggles" }, "choices": { "@path": "/choices" } } } } }),
        json!({ "id": "sliders", "component": "Column", "catalogId": BASIC_CATALOG, "children": { "componentId": "slider", "path": "/sliders" } }),
        json!({ "id": "slider", "component": "Slider", "catalogId": BASIC_CATALOG, "label": { "@path": "label" }, "value": { "@path": "value" }, "min": { "@path": "min" }, "max": { "@path": "max" }, "steps": { "@path": "steps" }, "unit": { "@path": "unit" } }),
        json!({ "id": "toggles", "component": "Column", "catalogId": BASIC_CATALOG, "children": { "componentId": "toggle", "path": "/toggles" } }),
        json!({ "id": "toggle", "component": "CheckBox", "catalogId": BASIC_CATALOG, "label": { "@path": "label" }, "value": { "@path": "value" } }),
        json!({ "id": "choices", "component": "Column", "catalogId": BASIC_CATALOG, "children": { "componentId": "choice", "path": "/choices" } }),
        json!({ "id": "choice", "component": "ChoicePicker", "catalogId": BASIC_CATALOG, "label": { "@path": "label" }, "value": { "@path": "value" }, "options": { "@path": "options" }, "variant": "mutuallyExclusive" }),
    ];
    let data = json!({
        "src": src, "name": "Stamp.stl", "material": "pla", "error": "",
        "sliders": [
            { "key": "chamfer_mm", "label": "Chamfer", "value": 1.5, "min": 0, "max": 3, "steps": 6, "unit": "mm" },
            { "key": "taper_deg", "label": "Taper", "value": 6, "min": 0, "max": 12, "steps": 24, "unit": "°" },
        ],
        "toggles": [{ "key": "handle", "label": "Handle", "value": true }],
        "choices": [{ "key": "shape", "label": "Shape", "value": ["ring"], "options": [{ "label": "ring", "value": "ring" }, { "label": "star", "value": "star" }, { "label": "bars", "value": "bars" }] }],
    });
    vec![(
        "part",
        vec![
            json!({ "version": "1.0", "createSurface": { "surfaceId": "fixture", "catalogId": sw } }),
            json!({ "version": "1.0", "updateComponents": { "surfaceId": "fixture", "components": components } }),
            json!({ "version": "1.0", "updateDataModel": { "surfaceId": "fixture", "path": "/", "value": data } }),
        ],
    )]
}

/// A moment of silence, as a WAV's data address.
const SILENCE: &str = "data:audio/wav;base64,UklGRkQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YSAAAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICA";

/// A small picture, as a data address.
const DOT: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAAH0lEQVR4nGM4YaNBFcQwatCoQaMGjRo0atCoQQNvEAC6QaMfOyGMWwAAAABJRU5ErkJggg==";

/// The fixtures: a date, a time, both, and one unset.
/// A page that tries what a sandboxed page mustn't, and logs what it got (`$SWITCH_GPUI_PAGES`
/// with `sandbox`): `trick` is what comes before its document, to hide a `<head>` from a naive
/// insertion.
fn probe_page(name: &str, trick: &str) -> String {
    format!(
        r#"{trick}<!doctype html><html><head><title>t</title></head><body><script>
const say = (m) => window.parent.postMessage({{ jsonrpc: "2.0", method: "notifications/message", params: {{ level: "info", data: "{name} " + m }} }}, "*");
say("csp " + (document.querySelector('meta[http-equiv="Content-Security-Policy"]') ? "first in head: " + (document.head.firstElementChild && document.head.firstElementChild.getAttribute("http-equiv")) : "none"));
fetch("https://example.com/", {{ mode: "no-cors" }}).then(() => say("fetch went")).catch(() => say("fetch blocked"));
const i = new Image(); i.onload = () => say("image went"); i.onerror = () => say("image blocked"); i.src = "https://example.com/favicon.ico";
try {{ navigator.clipboard.writeText("x").then(() => say("clipboard written"), () => say("clipboard refused")); }} catch (e) {{ say("clipboard refused"); }}
try {{ Clipboard.prototype.writeText.call(navigator.clipboard, "y").then(() => say("prototype clipboard written"), () => say("prototype clipboard refused")); }} catch (e) {{ say("prototype clipboard refused"); }}
try {{ const f = document.createElement("iframe"); document.body.appendChild(f); f.contentWindow.navigator.clipboard.writeText("z").then(() => say("frame clipboard written"), () => say("frame clipboard refused")); }} catch (e) {{ say("frame clipboard refused: " + e.name); }}
try {{ localStorage.setItem("k", "v"); say("storage " + localStorage.getItem("k")); }} catch (e) {{ say("storage refused"); }}
say("origin " + location.origin);
setTimeout(() => {{ say("navigating"); location.href = "https://example.com/"; }}, 300);
setTimeout(() => say("still here"), 1500);
</script></body></html>"#
    )
}

fn sandbox_fixtures() -> Vec<(&'static str, Vec<Value>)> {
    let tricks = [("comment", "<!--<head>-->"), ("title", "<title><head></title>"), ("script", "<script>var s = '<head>';</script>"), ("attribute", "<div data-x=\"<head>\"></div>"), ("plain", "")];
    tricks
        .iter()
        .map(|(name, trick)| {
            (*name, page_of(&probe_page(name, trick)))
        })
        .chain(std::iter::once((
            "allowed",
            vec![
                json!({ "version": "1.0", "createSurface": { "surfaceId": "fixture", "catalogId": crate::a2ui::MCP_CATALOG } }),
                json!({ "version": "1.0", "updateComponents": { "surfaceId": "fixture", "components": [{ "id": "root", "component": "McpApp", "csp": { "connectDomains": ["https://example.com"], "resourceDomains": ["https://example.com"] }, "htmlContent": probe_page("allowed", "") }] } }),
            ],
        )))
        .collect()
}

/// A page that tries the bridge (`$SWITCH_GPUI_PAGES` with `bridge`) and logs what it got: the
/// version it's answered, the catalog's functions and one it hasn't, its own write and one made for
/// it, the sizes it asks for, a tool call.
const BRIDGE_PROBE: &str = r#"<!doctype html><html><body><script>
let n = 0; const wait = {};
const send = (method, params) => new Promise((r) => { const id = ++n; wait[id] = r; parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*"); });
const note = (method, params) => parent.postMessage({ jsonrpc: "2.0", method, params }, "*");
const say = (m) => note("notifications/message", { level: "info", data: "bridge " + m });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
window.addEventListener("message", (e) => { const m = e.data; if (m && m.id && wait[m.id]) { wait[m.id](m); delete wait[m.id]; } else if (m && m.method) { say("heard " + m.method + " " + JSON.stringify(m.params)); } });
(async () => {
  const init = await send("ui/initialize", { protocolVersion: "1999-01-01", appInfo: { name: "probe", version: "1" }, appCapabilities: {} });
  say("initialize " + init.result.protocolVersion + " theme " + init.result.hostContext.theme + " locale " + init.result.hostContext.locale);
  note("ui/notifications/initialized", {});
  await pause(500);
  const calls = [["split", { value: "a,b", separator: "," }], ["split", { value: ["ab", 7], separator: "" }], ["regexCapture", { value: "x=12", pattern: "(\\w)=(\\d+)(z)?" }], ["regexCapture", { value: "a", pattern: "a(?=b)" }], ["regexCapture", { value: "a", pattern: "(a+)+$" }], ["transformData", { jmespath: "items[?n > `1`].n", data: { items: [{ n: 1 }, { n: 2 }, { n: 3 }] } }], ["transformData", { jmespath: "items[", data: {} }], ["callMcpTool", { name: "t" }], ["openUrl", { url: "https://example.com" }], ["split", { value: "a" }]];
  for (const [call, args] of calls) { const r = await send("ui/requests/function-call", { call, args }); say(call + " " + JSON.stringify(r.result || r.error)); }
  note("ui/notifications/data-model-change", { key: "v", subpath: "/a", value: 2 });
  await pause(500);
  say("own write done");
  const u = await send("ui/requests/function-call", { call: "updateDataModel", args: { updates: { "/v": { a: 3, b: 4 } } } });
  say("updateDataModel " + JSON.stringify(u.result || u.error));
  await pause(800);
  note("ui/notifications/size-changed", { height: 2500 }); await pause(800); say("height " + innerHeight);
  note("ui/notifications/size-changed", { height: 40 }); await pause(800); say("height " + innerHeight);
  const t = await send("tools/call", { name: "x_y", arguments: {} }); say("tools/call " + JSON.stringify(t.result || t.error));
})();
</script></body></html>"#;

/// A page that keeps trying to take the keys and says each key it hears, and tries WebRTC out to
/// this Mac's 3478 (STUN over UDP) and 3479 (TURN over TCP) (`$SWITCH_GPUI_PAGES` with `keys`).
const KEYS_PROBE: &str = r#"<!doctype html><html><body style="margin:0"><input id=i style="width:300px;height:200px"><script>
const say = (m) => parent.postMessage({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "keys " + m } }, "*");
const i = document.getElementById("i");
setInterval(() => i.focus(), 100);
document.addEventListener("keydown", (e) => say("heard " + e.key), true);
say("RTCPeerConnection " + typeof RTCPeerConnection);
try {
  const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:3478" }, { urls: "turn:127.0.0.1:3479?transport=tcp", username: "u", credential: "p" }] });
  pc.createDataChannel("d");
  pc.onicecandidate = (e) => say("candidate " + (e.candidate ? e.candidate.type : "done"));
  pc.createOffer().then((o) => pc.setLocalDescription(o)).then(() => say("offer set"), (e) => say("offer failed " + e));
} catch (e) { say("peer connection refused: " + e.name); }
</script></body></html>"#;

/// A page with a frame from its `frameDomains` and one from elsewhere, a link to a new window, and
/// what its granted clipboard leaves it (`$SWITCH_GPUI_PAGES` with `web`).
const WEB_PROBE: &str = r#"<!doctype html><html><body style="margin:0"><a id=b href="http://127.0.0.1:3479/blank" target="_blank" style="display:block;width:300px;height:100px;background:#345">blank</a><iframe src="http://127.0.0.1:3479/frame" style="width:100px;height:40px"></iframe><iframe src="http://localhost:3479/elsewhere" style="width:100px;height:40px"></iframe><script>
const say = (m) => parent.postMessage({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "web " + m } }, "*");
say("secure " + isSecureContext + ", subtle " + typeof (crypto && crypto.subtle) + ", media " + typeof (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) + ", clipboard " + typeof (navigator.clipboard && navigator.clipboard.writeText));
</script></body></html>"#;

/// A surface that's one page.
fn page_of(html: &str) -> Vec<Value> {
    vec![
        json!({ "version": "1.0", "createSurface": { "surfaceId": "fixture", "catalogId": crate::a2ui::MCP_CATALOG } }),
        json!({ "version": "1.0", "updateComponents": { "surfaceId": "fixture", "components": [{ "id": "root", "component": "McpApp", "htmlContent": html }] } }),
    ]
}

/// Pages that go blank (`$SWITCH_GPUI_PAGES` with `blank`): one whose script fails before a word, one
/// that never says it's ready, and one that's fine, to end its process or WebKit's GPU process under
/// it. Each counts the seconds since it was loaded.
fn blank_fixtures() -> Vec<(&'static str, Vec<Value>)> {
    let asks = |name: &str, answered: &str| {
        format!(
            r#"<!doctype html><html><body><h1 id=n>0</h1><script>
const post = (m) => parent.postMessage({{ jsonrpc: "2.0", ...m }}, "*");
const say = (m) => post({{ method: "notifications/message", params: {{ level: "info", data: "{name} " + m }} }});
window.addEventListener("message", (e) => {{ if (e.data && e.data.id === 1) {{ say("answered"); {answered} }} }});
post({{ id: 1, method: "ui/initialize", params: {{}} }});
setInterval(() => n.textContent++, 1000);
</script></body></html>"#
        )
    };
    vec![
        ("fails", page_of("<!doctype html><html><body><script>throw new Error('no')</script></body></html>")),
        ("unready", page_of(&asks("unready", ""))),
        ("fine", page_of(&asks("fine", r#"post({ method: "ui/notifications/initialized" });"#))),
    ]
}

/// The keys probe, as an app's page, or inside a sandboxed frame as the desktop's are
/// (`framed-keys`).
fn keys_fixtures() -> Vec<(&'static str, Vec<Value>)> {
    let framed = format!("<!doctype html><html><body style=\"margin:0\"><iframe sandbox=\"allow-scripts\" style=\"border:0;width:340px;height:330px\" srcdoc=\"{}\"></iframe><script>window.addEventListener('message',(e)=>{{if(e.source!==window)parent.postMessage(e.data,'*')}})</script></body></html>", KEYS_PROBE.replace('&', "&amp;").replace('"', "&quot;"));
    let pages = std::env::var("SWITCH_GPUI_PAGES").unwrap_or_default();
    if pages.split(',').any(|p| p == "web") {
        let mut m = page_of(WEB_PROBE);
        m[1]["updateComponents"]["components"][0]["csp"] = json!({ "frameDomains": ["http://127.0.0.1:3479"] });
        m[1]["updateComponents"]["components"][0]["permissions"] = json!({ "clipboardWrite": true });
        return vec![("web", m)];
    }
    if pages.split(',').any(|p| p == "framed-keys") { vec![("keys", page_of(&framed))] } else { vec![("keys", page_of(KEYS_PROBE))] }
}

/// What has the window's keys, by its class: a page's web view or gpui's own view.
#[cfg(target_os = "macos")]
fn keys_holder(window: &Window) -> String {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    let Ok(h) = HasWindowHandle::window_handle(window) else { return "?".into() };
    let RawWindowHandle::AppKit(h) = h.as_raw() else { return "?".into() };
    let view: &objc2_app_kit::NSView = unsafe { h.ns_view.cast().as_ref() };
    view.window().and_then(|w| w.firstResponder()).map(|r| r.class().name().to_string_lossy().into_owned()).unwrap_or_default()
}

/// What has the window's keys, by its window's class: a page's (WebView2's) or gpui's own.
#[cfg(windows)]
fn keys_holder(_window: &Window) -> String {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetFocus;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetClassNameW;
    let mut buf = [0u16; 128];
    // SAFETY: the focused window of this thread's queue, if any; its class name read into `buf`.
    let n = unsafe { GetClassNameW(GetFocus(), buf.as_mut_ptr(), buf.len() as i32) };
    String::from_utf16_lossy(&buf[..n.max(0) as usize])
}

/// A real key, or a click at `at` (gpui's points), as the system's input, as a person's would be.
#[cfg(windows)]
fn send_native(window: &Window, key: Option<&str>, at: (f64, f64)) {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::Graphics::Gdi::ClientToScreen;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSEINPUT, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, SendInput};
    use windows_sys::Win32::UI::WindowsAndMessaging::SetCursorPos;
    let Some(h) = crate::platform::appkit::hwnd(window) else { return };
    let s = f64::from(window.scale_factor());
    let input = |i: INPUT_0, kind| INPUT { r#type: kind, Anonymous: i };
    let inputs: Vec<INPUT> = match key {
        Some(k) => k
            .encode_utf16()
            .flat_map(|c| [0, KEYEVENTF_KEYUP].map(|up| input(INPUT_0 { ki: KEYBDINPUT { wVk: 0, wScan: c, dwFlags: KEYEVENTF_UNICODE | up, time: 0, dwExtraInfo: 0 } }, INPUT_KEYBOARD)))
            .collect(),
        None => {
            let mut p = POINT { x: (at.0 * s) as i32, y: (at.1 * s) as i32 };
            // SAFETY: gpui's live window; the pointer moved to the click's place on screen.
            unsafe {
                ClientToScreen(h, &mut p);
                SetCursorPos(p.x, p.y);
            }
            [MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP].map(|f| input(INPUT_0 { mi: MOUSEINPUT { dx: 0, dy: 0, mouseData: 0, dwFlags: f, time: 0, dwExtraInfo: 0 } }, INPUT_MOUSE)).to_vec()
        }
    };
    // SAFETY: well-formed inputs, their size as the call asks.
    unsafe { SendInput(inputs.len() as u32, inputs.as_ptr(), std::mem::size_of::<INPUT>() as i32) };
}

/// A real key, or a click at `at` (gpui's points), put in AppKit's queue as a person's would be.
#[cfg(target_os = "macos")]
fn send_native(window: &Window, key: Option<&str>, at: (f64, f64)) {
    use objc2_app_kit::{NSEvent, NSEventModifierFlags, NSEventType};
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    let Ok(h) = HasWindowHandle::window_handle(window) else { return };
    let RawWindowHandle::AppKit(h) = h.as_raw() else { return };
    let view: &objc2_app_kit::NSView = unsafe { h.ns_view.cast().as_ref() };
    let Some(w) = view.window() else { return };
    let p = objc2_foundation::NSPoint::new(at.0, view.bounds().size.height - at.1);
    let n = w.windowNumber();
    let app = objc2_app_kit::NSApplication::sharedApplication(objc2::MainThreadMarker::new().expect("main thread"));
    match key {
        Some(k) => {
            let k = objc2_foundation::NSString::from_str(k);
            for t in [NSEventType::KeyDown, NSEventType::KeyUp] {
                let none: Option<&objc2::runtime::AnyObject> = None;
                let e: Option<objc2::rc::Retained<NSEvent>> = unsafe { objc2::msg_send![<NSEvent as objc2::ClassType>::class(), keyEventWithType: t, location: p, modifierFlags: NSEventModifierFlags::empty(), timestamp: 0f64, windowNumber: n, context: none, characters: &*k, charactersIgnoringModifiers: &*k, isARepeat: false, keyCode: 0u16] };
                if let Some(e) = e {
                    app.postEvent_atStart(&e, false);
                }
            }
        }
        None => {
            for t in [NSEventType::LeftMouseDown, NSEventType::LeftMouseUp] {
                let none: Option<&objc2::runtime::AnyObject> = None;
                let e: Option<objc2::rc::Retained<NSEvent>> = unsafe { objc2::msg_send![<NSEvent as objc2::ClassType>::class(), mouseEventWithType: t, location: p, modifierFlags: NSEventModifierFlags::empty(), timestamp: 0f64, windowNumber: n, context: none, eventNumber: 0isize, clickCount: 1isize, pressure: 1f32] };
                if let Some(e) = e {
                    app.postEvent_atStart(&e, false);
                }
            }
        }
    }
}

fn bridge_fixtures() -> Vec<(&'static str, Vec<Value>)> {
    let app = |extra: Value| {
        let mut c = json!({ "id": "root", "component": "McpApp", "htmlContent": BRIDGE_PROBE, "allowedTools": ["x_y"], "data": { "paths": { "v": "/v" } }, "allowedFunctions": { "split": null, "regexCapture": null, "transformData": null, "callMcpTool": null, "updateDataModel": null, "openUrl": null } });
        if let (Some(c), Some(e)) = (c.as_object_mut(), extra.as_object()) {
            c.extend(e.clone());
        }
        vec![
            json!({ "version": "1.0", "createSurface": { "surfaceId": "fixture", "catalogId": crate::a2ui::MCP_CATALOG } }),
            json!({ "version": "1.0", "updateComponents": { "surfaceId": "fixture", "components": [c] } }),
            json!({ "version": "1.0", "updateDataModel": { "surfaceId": "fixture", "path": "/", "value": { "v": { "a": 1 } } } }),
        ]
    };
    vec![("strict", app(json!({ "csp": { "scriptDomains": ["https://example.com"] } }))), ("empty", app(json!({ "htmlContent": "" }))), ("bridge", app(json!({})))]
}

/// A live picture and its lines as a widget lays them (`$SWITCH_GPUI_PAGES` with `plates`): a
/// Feed, then a List of a Row whose cells are Picks with static groups and a Row of nothing but
/// cells whose groups and action are bound per item; one lone Row as before; the first again,
/// narrow, its bands wrapping; and both Rows with plates. `$SWITCH_GPUI_FEED`, a picture's file, stands in for the frame.
fn plates_fixtures() -> Vec<(&'static str, Vec<Value>)> {
    let sw = crate::a2ui::SWITCH_CATALOG;
    let surface = |root: Value, data: Value, heat_label: &str| {
        let components = vec![
            json!({ "id": "root", "component": "Column", "catalogId": BASIC_CATALOG, "children": root }),
            json!({ "id": "camera", "component": "Feed", "action": "camera", "every": 1000, "ratio": 16. / 9. }),
            json!({ "id": "lines", "component": "List", "catalogId": BASIC_CATALOG, "children": ["line", "heat"] }),
            json!({ "id": "line", "component": "Row", "label": { "@path": "/line/label" }, "mark": { "@path": "/line/mark" }, "detail": { "@path": "/line/detail" }, "children": { "componentId": "cell", "path": "/line/cells" } }),
            json!({ "id": "heat", "component": "Row", "label": heat_label, "children": { "componentId": "control", "path": "/heat/cells" } }),
            json!({ "id": "cell", "component": "Pick", "title": { "@path": "title" }, "label": { "@path": "label" }, "swatch": { "@path": "swatch" }, "strong": { "@path": "strong" }, "current": { "@path": "current" }, "args": { "@path": "args" }, "action": "set_filament", "groups": [
                { "key": "type", "choices": ["PLA", "PETG", "ABS", "TPU"] },
                { "key": "color", "choices": ["FFFFFF", "000000", "FF8000", "0055FF"], "swatches": true, "custom": true },
            ] }),
            json!({ "id": "control", "component": "Pick", "title": { "@path": "title" }, "label": { "@path": "label" }, "strong": { "@path": "strong" }, "current": { "@path": "current" }, "args": { "@path": "args" }, "groups": { "@path": "groups" }, "action": { "@path": "action" }, "press": { "@path": "press" } }),
        ];
        vec![
            json!({ "version": "1.0", "createSurface": { "surfaceId": "fixture", "catalogId": sw } }),
            json!({ "version": "1.0", "updateComponents": { "surfaceId": "fixture", "components": components } }),
            json!({ "version": "1.0", "updateDataModel": { "surfaceId": "fixture", "path": "/", "value": data } }),
        ]
    };
    let slot = |title: &str, label: &str, swatch: &str| json!({ "title": title, "label": label, "swatch": swatch, "strong": false, "current": { "type": label, "color": swatch }, "args": { "device": "x", "slot": title } });
    let heat = |title: &str, label: &str, strong: bool, key: &str, now: &str, choices: &[&str]| {
        let groups = if choices.is_empty() { json!([]) } else { json!([{ "key": key, "choices": choices }]) };
        let mut current = serde_json::Map::new();
        if !now.is_empty() {
            current.insert(key.into(), now.into());
        }
        json!({ "title": title, "label": label, "strong": strong, "current": current, "args": { "device": "x" }, "action": "heat", "groups": groups })
    };
    let high = ["Off", "190", "200", "210", "220", "230", "240", "250", "260", "270", "280", "300"];
    let low = ["Off", "35", "45", "55", "60", "65", "70", "80", "90", "100", "110"];
    let push = json!({ "title": "", "label": "Extrude", "strong": false, "press": true, "current": {}, "args": { "device": "x" }, "action": "extrude", "groups": [{ "key": "mm", "choices": ["−25", "−10", "−5", "+5", "+10", "+25"] }] });
    let feed = json!({ "title": "", "label": "Filament", "strong": false, "press": true, "current": {}, "args": { "device": "x" }, "action": "load", "groups": [{ "key": "slot", "choices": ["A1", "A2", "A3", "Unload"] }] });
    let small = json!({
        "line": { "label": "P2S", "detail": "Idle", "cells": [slot("A1", "PLA", "FF8000"), slot("A2", "PETG", "FFFFFF"), slot("A3", "PLA", "000000"), slot("A4", "", ""), slot("Ext", "TPU", "0055FF")] },
        "heat": { "cells": [
            heat("Nozzle", "210°C (410°F)", true, "nozzle", "210", &high),
            heat("Bed", "41 → 60°C (140°F)", true, "bed", "60", &low),
            heat("Chamber", "27°C (81°F)", false, "", "", &[]),
            push,
            feed,
        ] },
    });
    let colors = ["FF8000", "FFFFFF", "000000", "0055FF", "00AA00", "FF0000", "888888", "FFD700", "8000FF"];
    let mut slots: Vec<Value> = ["A1", "A2", "A3", "A4", "B1", "B2", "B3", "B4", "HT1"].iter().zip(colors).map(|(t, c)| slot(t, "PLA", c)).collect();
    slots.push(slot("Ext", "PETG", "FFFFFF"));
    let big = json!({
        "line": { "label": "H2C", "mark": "running", "detail": "Printing 42%", "cells": slots },
        "heat": { "cells": [
            heat("Left", "218°C (424°F)", true, "nozzle", "220", &high),
            heat("Right", "31°C (88°F)", false, "nozzle", "Off", &high),
            heat("Bed", "60°C (140°F)", true, "bed", "60", &low),
            heat("Chamber", "35°C (95°F)", false, "", "", &[]),
        ] },
    });
    vec![
        ("plates", surface(json!(["camera", "lines"]), small.clone(), "")),
        ("plates-ten", surface(json!(["camera", "lines"]), big, "")),
        ("one-row", surface(json!(["camera", "line"]), small.clone(), "")),
        ("plates-narrow", surface(json!(["camera", "lines"]), small.clone(), "")),
        ("two-plates", surface(json!(["camera", "lines"]), small, "Heat")),
    ]
}

fn fixtures() -> Vec<(&'static str, Vec<Value>)> {
    if std::env::var("SWITCH_GPUI_PAGES").unwrap_or_default().split(',').any(|p| p == "plates") {
        return plates_fixtures();
    }
    if std::env::var("SWITCH_GPUI_PAGES").unwrap_or_default().split(',').any(|p| p == "sandbox") {
        return sandbox_fixtures();
    }
    if std::env::var("SWITCH_GPUI_PAGES").unwrap_or_default().split(',').any(|p| p == "bridge") {
        return bridge_fixtures();
    }
    if std::env::var("SWITCH_GPUI_PAGES").unwrap_or_default().split(',').any(|p| p == "blank") {
        return blank_fixtures();
    }
    if std::env::var("SWITCH_GPUI_PAGES").unwrap_or_default().split(',').any(|p| p == "keys" || p == "framed-keys" || p == "web") {
        return keys_fixtures();
    }
    if let Some(src) = std::env::var("SWITCH_GPUI_PAGES").unwrap_or_default().split(',').find_map(|p| p.strip_prefix("model=")) {
        return model_fixtures(src);
    }
    let sw = crate::a2ui::SWITCH_CATALOG;
    vec![
        (
            "more",
            basic(
                vec![
                    json!({ "id": "tabs", "component": "Tabs", "tabs": [{ "title": "One", "child": "one" }, { "title": "Two", "child": "two" }] }),
                    json!({ "id": "one", "component": "Text", "text": "First tab" }),
                    json!({ "id": "two", "component": "Text", "text": "Second tab" }),
                    json!({ "id": "st", "component": "Slider", "label": "Steps", "min": 0, "max": 100, "steps": 4, "value": { "@path": "/s" } }),
                    json!({ "id": "due", "component": "DateTimeInput", "label": "Due", "min": { "@path": "/min" }, "value": { "@path": "/d" } }),
                    json!({ "id": "lit", "component": "Button", "child": "litt", "action": { "name": "lit", "context": { "p": { "path": "/x" }, "here": { "@path": "." } } } }),
                    json!({ "id": "litt", "component": "Text", "text": "Literal" }),
                    json!({ "id": "chk", "component": "TextField", "label": "Code", "value": { "@path": "/code" }, "checks": [
                        { "condition": { "@call": "numeric", "args": { "value": { "@path": "/empty" } } } },
                        { "condition": { "@call": "regex", "args": { "value": { "@path": "/code" }, "pattern": "^(?=.*\\d).+$" } } },
                    ] }),
                    json!({ "id": "au", "component": "AudioPlayer", "url": SILENCE }),
                ],
                json!({ "s": 0, "min": "2026-11-01", "d": "2026-11-10", "x": 1, "code": "abc", "empty": "" }),
            ),
        ),
        ("entry2", house(vec![json!({ "id": "e", "component": "Entry", "placeholder": { "@path": "/ph" }, "action": "add", "field": "text" })], json!({ "ph": "First" }))),
        // What a cell with nothing to show is: each alone, its root.
        ("empty-row", alone(sw, json!({ "component": "Row", "label": "" }))),
        ("row", alone(sw, json!({ "component": "Row", "label": "Printer", "detail": "idle" }))),
        ("entry", alone(sw, json!({ "component": "Entry", "placeholder": "Add", "action": "add", "field": "text" }))),
        ("divider", alone(BASIC_CATALOG, json!({ "component": "Divider" }))),
        ("ftp-image", alone(BASIC_CATALOG, json!({ "component": "Image", "url": "ftp://example.com/a.png" }))),
        ("js-image", alone(BASIC_CATALOG, json!({ "component": "Image", "url": "javascript:alert(1)" }))),
        ("data-image", alone(BASIC_CATALOG, json!({ "component": "Image", "url": DOT }))),
        ("feed", alone(sw, json!({ "component": "Feed", "action": "camera" }))),
        // A page's picture that opens the page: the key is the picture, edge to edge.
        (
            "picture-key",
            basic(
                vec![
                    json!({ "id": "open", "component": "Button", "variant": "borderless", "child": "shot", "action": { "functionCall": { "@call": "openUrl", "args": { "url": { "@path": "/url" } } } } }),
                    json!({ "id": "shot", "component": "Image", "url": DOT, "description": { "@path": "/title" }, "fit": "cover" }),
                ],
                json!({ "url": "https://example.com/", "title": "Example" }),
            ),
        ),
        ("unlabelled-date", alone(BASIC_CATALOG, json!({ "component": "DateTimeInput" }))),
        ("caption", alone(BASIC_CATALOG, json!({ "component": "Text", "text": "Nothing", "variant": "caption" }))),
        ("unknown-icon", alone(BASIC_CATALOG, json!({ "component": "Icon", "name": "nope" }))),
        ("icon", alone(BASIC_CATALOG, json!({ "component": "Icon", "name": "check" }))),
        // createSurface carrying its components and data model.
        (
            "made-whole",
            vec![json!({ "version": "1.0", "createSurface": { "surfaceId": "fixture", "catalogId": BASIC_CATALOG, "dataModel": { "said": "From createSurface" }, "components": [{ "id": "root", "component": "Text", "text": { "@path": "/said" } }] } })],
        ),
        (
            "pick",
            house(
                vec![
                    json!({ "id": "p", "component": "Pick", "title": "AMS 1", "label": "PLA green", "swatch": "00AA00", "action": "set", "current": { "color": "00AA00", "kind": "PLA" }, "groups": [
                        { "key": "color", "choices": ["FF0000", "00AA00", "0000FF", "111111"], "swatches": true, "custom": true },
                        { "key": "kind", "choices": ["PLA", "PETG", "TPU"] },
                    ] }),
                    json!({ "id": "k", "component": "Check", "label": "Water the plants", "action": "tick" }),
                    json!({ "id": "r", "component": "Row", "label": "Order 1042", "detail": "jam", "note": "Filament jam at the extruder", "url": "https://example.com/" }),
                    json!({ "id": "g", "component": "Gallery", "children": { "componentId": "gi", "path": "/dots" } }),
                    json!({ "id": "gs", "component": "Gallery", "mode": "slider", "children": { "componentId": "gi", "path": "/dots" } }),
                    json!({ "id": "gi", "component": "Image", "catalogId": BASIC_CATALOG, "url": { "@path": "url" }, "description": { "@path": "description" } }),
                ],
                json!({ "dots": [{ "url": DOT, "description": "dot one" }, { "url": DOT }, { "url": DOT }] }),
            ),
        ),
        (
            "controls",
            basic(
                vec![
                    json!({ "id": "cb", "component": "CheckBox", "label": "Agree", "value": { "@path": "/agree" } }),
                    json!({ "id": "one", "component": "ChoicePicker", "label": "Size", "options": [{ "label": "Small", "value": "s" }, { "label": "Large", "value": "l" }], "value": { "@path": "/size" } }),
                    json!({ "id": "many", "component": "ChoicePicker", "variant": "multipleSelection", "options": [{ "label": "Red", "value": "r" }, { "label": "Blue", "value": "b" }], "value": { "@path": "/colors" } }),
                    json!({ "id": "chips", "component": "ChoicePicker", "displayStyle": "chips", "options": [{ "label": "A", "value": "a" }, { "label": "B", "value": "b" }], "value": { "@path": "/chip" } }),
                    json!({ "id": "sl", "component": "Slider", "label": "Volume", "min": 0, "max": 10, "value": { "@path": "/vol" } }),
                    json!({ "id": "m", "component": "Modal", "trigger": "mt", "content": "mc" }),
                    json!({ "id": "mt", "component": "Text", "text": "Open the modal" }),
                    json!({ "id": "mc", "component": "Column", "children": ["mx", "mb"] }),
                    json!({ "id": "mx", "component": "Text", "text": "Inside" }),
                    json!({ "id": "mb", "component": "Button", "child": "mbt", "action": { "name": "inModal" } }),
                    json!({ "id": "mbt", "component": "Text", "text": "Act" }),
                ],
                json!({ "agree": false, "size": ["s"], "colors": [], "chip": [], "vol": 3 }),
            ),
        ),
        (
            "actions",
            basic(
                vec![
                    json!({ "id": "a1", "component": "Button", "child": "t1", "action": { "name": "flat", "context": { "x": { "@path": "/x" } } } }),
                    json!({ "id": "t1", "component": "Text", "text": "Flat" }),
                    json!({ "id": "a2", "component": "Button", "child": "t2", "action": { "event": { "name": "" } } }),
                    json!({ "id": "t2", "component": "Text", "text": "No name" }),
                    json!({ "id": "a3", "component": "Button", "child": "t3", "action": { "@call": "formatString", "args": { "value": "x" } } }),
                    json!({ "id": "t3", "component": "Text", "text": "Call" }),
                    json!({ "id": "a4", "component": "Button", "child": "t4", "action": { "event": { "name": "warned" } }, "checks": [{ "condition": { "@call": "required", "args": { "value": "" } }, "message": "Own message" }, { "condition": { "@path": "/warn" } }] }),
                    json!({ "id": "t4", "component": "Text", "text": "Checked" }),
                    json!({ "id": "tf", "component": "TextField", "label": "Name", "value": { "@path": "/name" }, "checks": [{ "condition": { "@call": "required", "args": { "value": { "@path": "/name" } } } }, { "condition": { "@path": "/finding" }, "message": "Fallback" }, { "condition": false }] }),
                ],
                json!({ "x": 7, "warn": { "valid": false, "message": "Only a warning", "severity": "warning" }, "finding": { "valid": false, "message": "The finding's own" }, "name": "" }),
            ),
        ),
        (
        "dates",
        basic(
            vec![
                json!({ "id": "a", "component": "DateTimeInput", "label": "Due", "value": { "@path": "/due" }, "min": "2026-11-02", "max": "2026-12-20" }),
                json!({ "id": "b", "component": "DateTimeInput", "label": "At", "enableTime": true, "value": { "@path": "/at" } }),
                json!({ "id": "c", "component": "DateTimeInput", "label": "Starts", "enableDate": true, "enableTime": true, "value": { "@path": "/starts" } }),
                json!({ "id": "d", "component": "DateTimeInput", "label": "Ends", "value": { "@path": "/ends" } }),
            ],
            json!({ "due": "2026-11-24", "at": "14:30", "starts": "2026-11-24T09:00:00", "ends": "" }),
        ),
        ),
    ]
}

struct Parts;

base::kept_local! {
    /// Whether each fixture had nothing to show as last drawn.
    static NOTHING: std::cell::RefCell<std::collections::BTreeMap<String, bool>> = Default::default();
}

impl Render for Parts {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        crate::webview::start_frame(window, cx);
        let l = Look::get(cx);
        let host = Host::entity(cx);
        let cells: Vec<_> = fixtures()
            .into_iter()
            .map(|(name, messages)| {
                let key = format!("parts/{name}");
                let surface = host.update(cx, |h, _| h.surface(&key).unwrap_or_else(|| h.hold(&key, &messages)));
                let ctx = Ctx::new(&key, surface, l);
                let hidden = render::nothing(&ctx, window, cx);
                NOTHING.with(|n| {
                    let mut n = n.borrow_mut();
                    n.entry(format!("{name} first")).or_insert(hidden);
                    n.insert(name.to_string(), hidden);
                });
                let w = match name {
                    "part" => 420.,
                    "plates" | "plates-ten" | "one-row" => 560.,
                    _ => 300.,
                };
                div().w(px(w)).border(px(l.w1)).border_color(l.line1).child(div().px(px(4.)).text_size(px(10.)).text_color(l.ink3).child(format!("{name}{}", if hidden { " (nothing)" } else { "" }))).child(render::surface(&ctx, window, cx))
            })
            .collect();
        div().size_full().bg(l.bg).text_color(l.ink).font_family(SANS).p(px(12.)).flex().flex_wrap().items_start().gap(px(12.)).children(cells)
    }
}

pub fn shot(cx: &mut App) {
    let Ok(dir) = std::env::var("SWITCH_GPUI_SHOT") else { return };
    if !std::env::var("SWITCH_GPUI_PAGES").unwrap_or_default().split(',').any(|p| p == "parts" || p == "plates" || p == "sandbox" || p == "framed" || p == "copy" || p == "bridge" || p == "blank" || p == "keys" || p == "framed-keys" || p == "web" || p.starts_with("model=")) {
        return;
    }
    let bounds = Bounds::centered(None, size(px(1280.), px(900.)), cx);
    let opening = cx.open_window(WindowOptions { window_bounds: Some(WindowBounds::Windowed(bounds)), ..Default::default() }, |_, cx| cx.new(|_| Parts));
    let _ = std::fs::create_dir_all(&dir);
    cx.spawn(async move |cx| {
        let Ok(window) = opening.await else { return };
        let save = |cx: &mut gpui::AsyncApp, n: &str| {
            if let Ok(Ok(img)) = cx.update_window(window.into(), |_, window, _| window.render_to_image()) {
                let path = format!("{dir}/parts-{n}.png");
                let _ = img.save(&path);
                eprintln!("shot: {path}");
            }
        };
        // In front, so it draws frames (a covered window gets none, and a popup shows on its second).
        let _ = cx.update_window(window.into(), |_, window, cx| {
            cx.activate(true);
            window.activate_window();
        });
        // With `framed` among the pages: a page in the portal's sandboxed frame says what it can reach.
        if std::env::var("SWITCH_GPUI_PAGES").unwrap_or_default().split(',').any(|p| p == "framed") {
            let probe = "<script>const say=(m)=>parent.postMessage({framed:m},'*');say('origin '+location.origin);try{document.cookie='a=1';say('cookie '+document.cookie)}catch(e){say('cookie refused')}try{localStorage.setItem('k','v');say('storage '+localStorage.getItem('k'))}catch(e){say('storage refused')}fetch(location.href).then(()=>say('fetch went'),()=>say('fetch refused'));setTimeout(()=>{say('navigating');top.location.href='https://example.com/'},300);setTimeout(()=>say('still here'),1500)</script>";
            let probe = format!("data:text/html,{}", crate::widgets::host::urlencode(probe));
            let probe = probe.as_str();
            let _ = cx.update_window(window.into(), |_, window, cx| {
                if let Some(v) = crate::webview::WebView::new(window, crate::webview::Source::Framed(probe), &[], cx) {
                    if let Some(mut inbox) = v.messages() {
                        cx.spawn(async move |_| {
                            use futures::StreamExt;
                            while let Some(m) = inbox.next().await {
                                log::info!("framed probe: {m}");
                            }
                        })
                        .detach();
                    }
                    std::mem::forget(v);
                }
            });
        }
        // With `copy` among the pages: words selected in a sandboxed page, Edit ▸ Copy sent to it.
        if std::env::var("SWITCH_GPUI_PAGES").unwrap_or_default().split(',').any(|p| p == "copy") {
            let html = "<!doctype html><html><body><p id=w>copied from a page</p><script>const say=(m)=>parent.postMessage({copy:m},'*');document.addEventListener('copy',(e)=>setTimeout(()=>say('copy event, cancelled '+e.defaultPrevented),0));const r=document.createRange();r.selectNodeContents(document.getElementById('w'));getSelection().removeAllRanges();getSelection().addRange(r);say('selected '+getSelection().toString())</script></body></html>";
            let page = cx.update_window(window.into(), |_, window, cx| {
                let v = crate::webview::WebView::new(window, crate::webview::Source::Sandboxed { html, sandbox: Default::default(), allowed: &[] }, &[], cx)?;
                if let Some(mut inbox) = v.messages() {
                    cx.spawn(async move |_| {
                        use futures::StreamExt;
                        while let Some(m) = inbox.next().await {
                            log::info!("copy probe: {m}");
                        }
                    })
                    .detach();
                }
                Some(v)
            });
            if let Ok(Some(v)) = page {
                cx.background_executor().timer(Duration::from_millis(1500)).await;
                let _ = cx.update(|_| v.copy());
                log::info!("copy probe: copy sent");
                std::mem::forget(v);
            }
        }
        // With `keys`: a key with the app's keys, a click into the page and a key, a click on the
        // app and a key; what holds the keys each time.
        if std::env::var("SWITCH_GPUI_PAGES").unwrap_or_default().split(',').any(|p| p == "keys" || p == "framed-keys") {
            cx.background_executor().timer(Duration::from_millis(3000)).await;
            for (step, click, key) in [("untouched", None, "a"), ("clicked into the page", Some((120., 100.)), "b"), ("clicked on the app", Some((800., 600.)), "c")] {
                let _ = cx.update_window(window.into(), |_, window, _| {
                    if let Some(at) = click {
                        send_native(window, None, at);
                    }
                });
                cx.background_executor().timer(Duration::from_millis(300)).await;
                let _ = cx.update_window(window.into(), |_, window, _| {
                    log::info!("keys probe: {step}: the keys are {}'s", keys_holder(window));
                    send_native(window, Some(key), (0., 0.));
                });
                cx.background_executor().timer(Duration::from_millis(1000)).await;
            }
        }
        // With `web`: a click on its link to a new window.
        if std::env::var("SWITCH_GPUI_PAGES").unwrap_or_default().split(',').any(|p| p == "web") {
            cx.background_executor().timer(Duration::from_millis(3000)).await;
            let _ = cx.update_window(window.into(), |_, window, _| send_native(window, None, (120., 60.)));
            log::info!("web probe: clicked the link");
        }
        cx.background_executor().timer(Duration::from_millis(1500)).await;
        // `$SWITCH_GPUI_STEPS`: what's done to it, in turn (`click:x,y`, `key:tab`, `type:words`,
        // `wait:ms`, `shot:name`, `log`: each fixture's data model and whether it has nothing to show).
        log::debug!("widget_set_r3_marker");
        let steps = std::env::var("SWITCH_GPUI_STEPS").unwrap_or_else(|_| "shot:00".into());
        for step in steps.split(';').filter(|s| !s.is_empty()) {
            let (verb, arg) = step.split_once(':').unwrap_or((step, ""));
            match verb {
                "shot" => {
                    let _ = cx.update_window(window.into(), |_, window, _| window.refresh());
                    cx.background_executor().timer(Duration::from_millis(400)).await;
                    save(cx, arg);
                }
                "wait" => cx.background_executor().timer(Duration::from_millis(arg.parse().unwrap_or(500))).await,
                "click" => {
                    let xy: Vec<f32> = arg.split(',').filter_map(|x| x.trim().parse().ok()).collect();
                    if let [x, y] = xy[..] {
                        let at = point(px(x), px(y));
                        let _ = cx.update_window(window.into(), |_, window, cx| {
                            window.dispatch_event(gpui::PlatformInput::MouseMove(gpui::MouseMoveEvent { position: at, pressed_button: None, modifiers: Default::default() }), cx);
                            let down = gpui::MouseDownEvent { button: gpui::MouseButton::Left, position: at, modifiers: Default::default(), click_count: 1, first_mouse: false };
                            window.dispatch_event(gpui::PlatformInput::MouseDown(down), cx);
                            let up = gpui::MouseUpEvent { button: gpui::MouseButton::Left, position: at, modifiers: Default::default(), click_count: 1 };
                            window.dispatch_event(gpui::PlatformInput::MouseUp(up), cx);
                        });
                    }
                }
                "hover" => {
                    let xy: Vec<f32> = arg.split(',').filter_map(|x| x.trim().parse().ok()).collect();
                    if let [x, y] = xy[..] {
                        let _ = cx.update_window(window.into(), |_, window, cx| {
                            window.dispatch_event(gpui::PlatformInput::MouseMove(gpui::MouseMoveEvent { position: point(px(x), px(y)), pressed_button: None, modifiers: Default::default() }), cx);
                        });
                    }
                }
                "key" => {
                    let k = gpui::Keystroke::parse(Box::leak(arg.to_string().into_boxed_str())).ok();
                    if let Some(k) = k {
                        // A key, as AppKit sends one: its down and up, no words typed (Tab's is a
                        // command, `insertTab:`, not text).
                        let _ = cx.update_window(window.into(), |_, window, cx| {
                            window.dispatch_event(gpui::PlatformInput::KeyDown(gpui::KeyDownEvent { keystroke: k.clone(), is_held: false, prefer_character_input: false }), cx);
                            window.dispatch_event(gpui::PlatformInput::KeyUp(gpui::KeyUpEvent { keystroke: k }), cx);
                        });
                    }
                }
                "type" => {
                    for ch in arg.chars() {
                        let k = gpui::Keystroke::parse(Box::leak(ch.to_string().into_boxed_str())).ok();
                        if let Some(k) = k {
                            let _ = cx.update_window(window.into(), |_, window, cx| window.dispatch_keystroke(k, cx));
                        }
                    }
                }
                // AppKit asks the window for its accessibility (as VoiceOver would), so gpui builds
                // its tree; `ax:name` saves it.
                "a11y" => {
                    let _ = cx.update_window(window.into(), |_, window, _| {
                        #[cfg(target_os = "macos")]
                        if let Some(w) = crate::platform::appkit::ns_window(window)
                            && let Some(v) = w.contentView()
                        {
                            // SAFETY: the window's live content view, on the main thread.
                            let _: *mut objc2::runtime::AnyObject = unsafe { objc2::msg_send![&*v, accessibilityChildren] };
                        }
                        window.refresh();
                    });
                }
                "ax" => {
                    let _ = cx.update_window(window.into(), |_, window, _| {
                        let tree = window.debug_a11y_tree_json().unwrap_or_default();
                        let _ = std::fs::write(format!("{dir}/ax-{arg}.json"), tree);
                    });
                }
                // `set:fixture,/path,json`: the model changed under it, as an extension's new data.
                "set" => {
                    let mut parts = arg.splitn(3, ',');
                    if let (Some(f), Some(path), Some(v)) = (parts.next(), parts.next(), parts.next())
                        && let Ok(v) = serde_json::from_str::<Value>(v)
                    {
                        let key = format!("parts/{f}");
                        let (path, v) = (path.to_string(), v.clone());
                        let _ = cx.update(|cx| Host::entity(cx).update(cx, |h, cx| h.write(&key, &path, v, cx)));
                    }
                }
                "log" => {
                    let _ = cx.update(|cx| {
                        let host = Host::entity(cx).read(cx);
                        for (name, _) in fixtures() {
                            if let Some(s) = host.surface(&format!("parts/{name}")) {
                                eprintln!("data {name}: {}", s.data);
                            }
                        }
                    });
                }
                _ => {}
            }
            cx.background_executor().timer(Duration::from_millis(150)).await;
        }
        NOTHING.with(|n| {
            for (name, hidden) in n.borrow().iter() {
                eprintln!("nothing {name}: {hidden}");
            }
        });
    })
    .detach();
}

/// A Diff's window from a data model as the reader's `changes` tool returns it (`diff=<file>` among
/// `$SWITCH_GPUI_PAGES`), drawn as the reader's `diff` widget draws it, in the appearance
/// `SWITCH_GPUI_APPEARANCE` says (light unless `dark`).
struct DiffShot {
    messages: Vec<Value>,
    dark: bool,
}

impl Render for DiffShot {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let l = Look::of_side(&crate::theme::Held::theme(cx), self.dark);
        let host = Host::entity(cx);
        let key = "reader/diff:shot";
        let surface = host.update(cx, |h, _| h.surface(key).unwrap_or_else(|| h.hold(key, &self.messages)));
        let mut ctx = Ctx::new(key, surface, l);
        ctx.in_window = true;
        let title = render::fills(&ctx).unwrap_or_default();
        let content = render::build(&crate::a2ui::Child { id: "root".into(), base: String::new() }, &ctx, window, cx);
        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(l.bg)
            .text_color(l.ink)
            .font_family(SANS)
            .text_size(switch_ui::look::u(13.))
            .line_height(switch_ui::look::u(16.))
            .child(
                div()
                    .flex()
                    .flex_none()
                    .items_center()
                    .h(switch_ui::look::u(30.))
                    .pl(px(84.))
                    .border_b(px(l.w1))
                    .border_color(l.line1)
                    .child(div().font_family(switch_ui::look::SIGN).font_weight(gpui::FontWeight::BOLD).text_size(switch_ui::look::u(15.)).child(title.to_uppercase())),
            )
            .child(div().flex_1().min_h_0().child(content))
    }
}

/// With `$SWITCH_GPUI_SHOT` set and `diff=<file>` among `$SWITCH_GPUI_PAGES`: the diff saved at
/// 1440 wide, side by side (`diff-wide`), at 860, inline (`diff-inline`), and with its first fold
/// open (`diff-open`); then the app quits. It needs no core.
pub fn diff_shot(cx: &mut App) {
    let Ok(dir) = std::env::var("SWITCH_GPUI_SHOT") else { return };
    let Some(file) = std::env::var("SWITCH_GPUI_PAGES").unwrap_or_default().split(',').find_map(|p| p.strip_prefix("diff=")).map(str::to_string) else { return };
    let data: Value = match std::fs::read_to_string(&file).map(|t| serde_json::from_str(&t)) {
        Ok(Ok(v)) => v,
        _ => {
            eprintln!("shot: can't read {file}");
            return;
        }
    };
    let bound = |k: &str| json!({ "@path": format!("/{k}") });
    let root = json!({
        "id": "root", "component": "Diff",
        "diff": bound("diff"), "title": bound("title"), "before": bound("before"), "after": bound("after"),
        "added": bound("added"), "removed": bound("removed"), "prose": bound("prose"), "rows": bound("rows"),
        "widget": "diff",
    });
    let messages = vec![
        json!({ "version": "1.0", "createSurface": { "surfaceId": "diff", "catalogId": crate::a2ui::SWITCH_CATALOG } }),
        json!({ "version": "1.0", "updateComponents": { "surfaceId": "diff", "components": [root] } }),
        json!({ "version": "1.0", "updateDataModel": { "surfaceId": "diff", "path": "/", "value": data } }),
    ];
    let dark = std::env::var("SWITCH_GPUI_APPEARANCE").is_ok_and(|a| a == "dark");
    let bounds = Bounds::centered(None, size(px(1440.), px(1000.)), cx);
    let opening = cx.open_window(WindowOptions { window_bounds: Some(WindowBounds::Windowed(bounds)), ..Default::default() }, move |_, cx| cx.new(|_| DiffShot { messages, dark }));
    let _ = std::fs::create_dir_all(&dir);
    cx.spawn(async move |cx| {
        let Ok(window) = opening.await else { return };
        let save = |cx: &mut gpui::AsyncApp, n: &str| {
            if let Ok(Ok(img)) = cx.update_window(window.into(), |_, window, _| window.render_to_image()) {
                let path = format!("{dir}/{n}.png");
                let _ = img.save(&path);
                eprintln!("shot: {path}");
            }
        };
        // In front, so it draws frames.
        let _ = cx.update_window(window.into(), |_, window, cx| {
            cx.activate(true);
            window.activate_window();
        });
        cx.background_executor().timer(Duration::from_millis(1500)).await;
        // Each shot: its name, the window's width, the words it's drawn from, and the first fold open.
        let shots: [(&str, f32, &str, bool); 6] = [
            ("diff-wide", 1440., "", false),
            ("diff-wide-later", 1440., "10 Tool scouting", false),
            ("diff-inline", 860., "", false),
            ("diff-inline-folds", 860., "02 Practical", false),
            ("diff-inline-later", 860., "Dates assume", false),
            ("diff-open", 900., "02 Practical", true),
        ];
        for (name, width, from, open) in shots {
            if let Ok(mut f) = crate::widgets::house::diff::FROM.lock() {
                *f = from.to_string();
            }
            crate::widgets::house::diff::OPEN_FIRST.store(open, std::sync::atomic::Ordering::Relaxed);
            let _ = cx.update_window(window.into(), |_, window, _| window.resize(size(px(width), px(1000.))));
            cx.background_executor().timer(Duration::from_millis(600)).await;
            let _ = cx.update_window(window.into(), |_, window, _| window.refresh());
            cx.background_executor().timer(Duration::from_millis(400)).await;
            save(cx, name);
        }
        std::process::exit(0);
    })
    .detach();
}
