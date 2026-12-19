//! The desktop as an extension (the desktop's `bun/extension.ts`): tools the agent drives this
//! window with. It dials the core's /extensions as `desktop-<machine>` and speaks MCP over that
//! socket (rmcp, the official Rust SDK), again a few seconds after it drops.
//!
//! - `screenshot`: a picture of Switch's window as it is now, even behind other windows, drawn by
//!   the app (snapshot.rs), so it asks for no Screen Recording; or an ask's own window's.
//! - `open_view`: an extension's widget in a window of its own (a document in the reader); refused,
//!   naming what is offered, for a widget the core doesn't list.
//! - `notify`: a macOS notification about a space, held back while that space is in front, and
//!   shown here only if the user sends them to this Mac and, while the app is in front, only if they
//!   aren't quiet then (the brain's `pref notifications`).
//! - `terminal_open`, `terminal_list`, `terminal_read`, `terminal_send`, `terminal_close`: the
//!   terminals on this Mac (`crate::terminal`), and their events `terminal.opened` and
//!   `terminal.exited`.
//!
//! A quiet copy dials no core; with `SWITCH_GPUI_MCP=<socket>` it serves the same tools on a Unix
//! socket of its own (a JSON-RPC message a line), to try them without the core.

use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::channel::mpsc::{UnboundedSender, unbounded};
use futures::{SinkExt, StreamExt};
use gpui::App;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, CustomRequest, CustomResult, Implementation, ListToolsResult, PaginatedRequestParams, ServerCapabilities, ServerConfig,
    Tool, ToolAnnotations,
};
use rmcp::service::{RequestContext, RoleServer, RxJsonRpcMessage, TxJsonRpcMessage};
use rmcp::{ErrorData as McpError, ServerHandler};
use serde_json::{Map, Value, json};
use tokio::sync::oneshot;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

use super::notify::{Notice, post};
use crate::model::model;
use crate::net::Net;

const EVENTS: &str = "io.modelcontextprotocol/events";

/// What a tool asks of the window, on the main thread.
enum Ask {
    /// The main window's, an ask's window's, or a view's window's.
    Screenshot(Option<String>, Option<crate::widgets::window::View>, oneshot::Sender<Result<String, String>>),
    /// A quiet copy's input into its window, or a view's, step by step.
    Drive(Option<crate::widgets::window::View>, Vec<Value>, oneshot::Sender<Result<(), String>>),
    Notify(Notice, oneshot::Sender<bool>),
    /// An extension's widget, in a window of its own.
    OpenView(crate::widgets::window::View, oneshot::Sender<Result<(), String>>),
    /// A terminal tool's call, by its name.
    Terminal(String, Map<String, Value>, oneshot::Sender<Result<Value, String>>),
}

/// The core's subscriptions to this extension's events.
#[derive(Default)]
struct Events {
    streams: Vec<(String, rmcp::service::Peer<RoleServer>)>,
    rt: Option<tokio::runtime::Handle>,
}

static EVENTS_OUT: std::sync::LazyLock<std::sync::Mutex<Events>> = std::sync::LazyLock::new(Default::default);

/// Emits one of this extension's events to the core's subscription to it, if it has one now.
pub fn emit(name: &str, data: Value) {
    let events = EVENTS_OUT.lock().unwrap_or_else(|e| e.into_inner());
    let Some(rt) = events.rt.clone() else { return };
    let occurrence = json!({
        "eventId": uuid::Uuid::new_v4().to_string(),
        "name": name,
        "timestamp": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        "data": data,
        "cursor": Value::Null,
    });
    for (n, peer) in &events.streams {
        if n != name {
            continue;
        }
        let peer = peer.clone();
        let note = rmcp::model::ServerNotification::CustomNotification(rmcp::model::CustomNotification::new("notifications/events/event", Some(occurrence.clone())));
        rt.spawn(async move {
            let _ = peer.send_notification(note).await;
        });
    }
}

fn event_list() -> Value {
    let s = |props: Value| json!({ "type": "object", "properties": props, "required": ["id", "mac"] });
    let text = json!({ "type": "string" });
    json!({ "events": [
        { "name": "terminal.opened", "description": "A terminal's shell started on this Mac.", "delivery": ["push"], "inputSchema": { "type": "object", "properties": {} },
          "payloadSchema": s(json!({ "id": text, "mac": text, "cwd": text, "command": text, "space": text })), "_meta": { "ax.switch/version": 1 } },
        { "name": "terminal.exited", "description": "A terminal's shell ended, with its exit code.", "delivery": ["push"], "inputSchema": { "type": "object", "properties": {} },
          "payloadSchema": s(json!({ "id": text, "mac": text, "code": { "type": "number" }, "space": text })), "_meta": { "ax.switch/version": 1 } },
    ] })
}

#[derive(Clone)]
struct Desktop {
    ui: UnboundedSender<Ask>,
}

fn object(v: Value) -> Arc<Map<String, Value>> {
    Arc::new(v.as_object().cloned().unwrap_or_default())
}

/// A view, as open_view takes one.
fn view_schema() -> Value {
    json!({ "type": "object", "properties": { "app": { "type": "string" }, "name": { "type": "string" }, "input": { "type": "object" } }, "required": ["app", "name"] })
}

fn view_of(v: Option<&Value>) -> Option<crate::widgets::window::View> {
    let v = v?;
    Some(crate::widgets::window::View { app: v.get("app")?.as_str()?.to_string(), name: v.get("name")?.as_str()?.to_string(), input: v.get("input").filter(|i| i.is_object()).cloned() })
}

fn tools() -> Vec<Tool> {
    let mut tools = vec![
        Tool::new(
            "screenshot",
            "A picture of Switch's window as it is now, even behind other windows; with `item`, that ask's own window, while it's open; with `view` (as open_view takes it), the window showing that widget.",
            object(json!({ "type": "object", "properties": { "item": { "type": "string" }, "view": view_schema() }, "additionalProperties": false })),
        )
        .with_annotations(ToolAnnotations::new().read_only(true)),
        Tool::new(
            "notify",
            "A macOS notification from Switch, about a space. Held back while that space is in front.",
            object(json!({
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "body": { "type": "string" },
                    "subtitle": { "type": "string" },
                    "space": { "type": "string" },
                    "item": { "type": "string" }
                },
                "required": ["title"],
                "additionalProperties": false
            })),
        )
        .with_annotations(ToolAnnotations::new().read_only(false)),
        Tool::new(
            "open_view",
            "Opens an extension's widget in a window of its own on this Mac, in front: `app` and `name` as a tool's `view` gives them, with its `input`. Refused, naming what is offered, when the core has no such widget.",
            object(json!({
                "type": "object",
                "properties": {
                    "app": { "type": "string" },
                    "name": { "type": "string" },
                    "input": { "type": "object" }
                },
                "required": ["app", "name"],
                "additionalProperties": false
            })),
        )
        .with_annotations(ToolAnnotations::new().read_only(false)),
        Tool::new(
            "terminal_open",
            "Opens a terminal on this Mac: the user's login shell in `cwd` (home by default), `command` typed into it once it starts. With `space`, it's pinned in that space's widgets (`rows` tall, 18 by default); else in a window of its own. Its `id` is what the other terminal tools take.",
            object(json!({
                "type": "object",
                "properties": {
                    "cwd": { "type": "string" },
                    "command": { "type": "string" },
                    "space": { "type": "string" },
                    "rows": { "type": "number" }
                },
                "additionalProperties": false
            })),
        )
        .with_annotations(ToolAnnotations::new().read_only(false)),
        Tool::new("terminal_list", "The terminals on this Mac: each one's id, what's running in front, its folder, its space, and its exit code once its shell has ended.", object(json!({ "type": "object", "properties": {} })))
            .with_annotations(ToolAnnotations::new().read_only(true)),
        Tool::new(
            "terminal_read",
            "A terminal's screen as text, the cursor, and up to `history` lines above the screen (40 by default).",
            object(json!({
                "type": "object",
                "properties": { "id": { "type": "string" }, "history": { "type": "number" } },
                "required": ["id"],
                "additionalProperties": false
            })),
        )
        .with_annotations(ToolAnnotations::new().read_only(true)),
        Tool::new(
            "terminal_send",
            "Types into a terminal, as the user would: `text` as typed (end a line with \\r to run it), then `keys` pressed in order (`enter`, `escape`, `tab`, `up`, `ctrl-c`, `ctrl-d`, `alt-b`, `f1`, …). Answers with its screen once its output has been quiet for 300 ms (at most `wait_ms`, 3000 by default; 0 answers at once). A terminal whose shell has ended starts a new one first.",
            object(json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "text": { "type": "string" },
                    "keys": { "type": "array", "items": { "type": "string" } },
                    "wait_ms": { "type": "number" }
                },
                "required": ["id"],
                "additionalProperties": false
            })),
        )
        .with_annotations(ToolAnnotations::new().read_only(false)),
        Tool::new(
            "terminal_close",
            "Ends a terminal's shell and closes it: its window, or its place in its space.",
            object(json!({
                "type": "object",
                "properties": { "id": { "type": "string" } },
                "required": ["id"],
                "additionalProperties": false
            })),
        )
        .with_annotations(ToolAnnotations::new().read_only(false)),
    ];
    // A quiet copy is driven by its tester, its screen perhaps locked: input of its own.
    if super::helpers::quiet() {
        tools.push(
            Tool::new(
                "drive",
                "Input into this quiet copy's window (or `view`'s), in order: `move`, `down`, `up`, `click` (`count` 2 for a double) at `x`,`y` (points from the window's top left); `drag` from `x`,`y` to `to_x`,`to_y`; `keys` (`cmd-alt-m`, `escape`, `enter`); `type` (`text`); `wait` (`ms`).",
                object(json!({
                    "type": "object",
                    "properties": { "view": view_schema(), "steps": { "type": "array", "items": { "type": "object" } } },
                    "required": ["steps"],
                    "additionalProperties": false
                })),
            )
            .with_annotations(ToolAnnotations::new().read_only(false)),
        );
    }
    tools
}

fn failed(text: &str) -> CallToolResult {
    CallToolResult::error(vec![ContentBlock::text(text)])
}

fn answer(value: Value, content: Vec<ContentBlock>) -> CallToolResult {
    let mut r = CallToolResult::success(content);
    r.structured_content = Some(value);
    r
}

impl ServerHandler for Desktop {
    fn get_info(&self) -> ServerConfig {
        let mut extensions = std::collections::BTreeMap::new();
        extensions.insert(EVENTS.to_string(), json!({ "listChanged": false }).as_object().cloned().unwrap_or_default());
        let caps = ServerCapabilities::builder().enable_tools().enable_resources().enable_extensions_with(extensions).build();
        ServerConfig::new(caps).with_server_info(Implementation::new("desktop", "1")).with_instructions("Switch's window on this Mac: look at it, open a widget in a window of its own, or notify the user.")
    }

    async fn list_tools(&self, _: Option<PaginatedRequestParams>, _: RequestContext<RoleServer>) -> Result<ListToolsResult, McpError> {
        Ok(ListToolsResult::with_all_items(tools()))
    }

    async fn call_tool(&self, request: CallToolRequestParams, _: RequestContext<RoleServer>) -> Result<CallToolResponse, McpError> {
        let input = request.arguments.unwrap_or_default();
        let s = |k: &str| input.get(k).and_then(Value::as_str).map(str::to_string);
        let result = match request.name.as_ref() {
            "screenshot" => {
                let (tx, rx) = oneshot::channel();
                let item = s("item");
                let view = view_of(input.get("view"));
                let window = if item.is_some() { "Ask" } else if view.is_some() { "View" } else { "Switch" };
                let _ = self.ui.unbounded_send(Ask::Screenshot(item, view, tx));
                match rx.await {
                    Ok(Ok(data)) => answer(json!({ "window": window }), vec![ContentBlock::image(data, "image/jpeg")]),
                    Ok(Err(e)) => failed(&e),
                    Err(_) => failed("No Switch window"),
                }
            }
            "notify" => {
                let Some(title) = s("title") else { return Err(McpError::invalid_params("title is required", None)) };
                let (tx, rx) = oneshot::channel();
                let _ = self.ui.unbounded_send(Ask::Notify(Notice { title, body: s("body"), subtitle: s("subtitle"), space: s("space") }, tx));
                let shown = rx.await.unwrap_or(false);
                let v = json!({ "shown": shown });
                answer(v.clone(), vec![ContentBlock::text(v.to_string())])
            }
            "open_view" => {
                let (Some(app), Some(name)) = (s("app"), s("name")) else { return Err(McpError::invalid_params("app and name are required", None)) };
                let view = crate::widgets::window::View { app, name, input: input.get("input").filter(|i| i.is_object()).cloned() };
                let (tx, rx) = oneshot::channel();
                let _ = self.ui.unbounded_send(Ask::OpenView(view, tx));
                match rx.await {
                    Ok(Ok(())) => {
                        let v = json!({ "opened": true });
                        answer(v.clone(), vec![ContentBlock::text(v.to_string())])
                    }
                    Ok(Err(e)) => failed(&e),
                    Err(_) => failed("No Switch window"),
                }
            }
            "drive" if super::helpers::quiet() => {
                let steps = input.get("steps").and_then(Value::as_array).cloned().unwrap_or_default();
                let (tx, rx) = oneshot::channel();
                let _ = self.ui.unbounded_send(Ask::Drive(view_of(input.get("view")), steps, tx));
                match rx.await {
                    Ok(Ok(())) => answer(json!({ "done": true }), vec![ContentBlock::text("done")]),
                    Ok(Err(e)) => failed(&e),
                    Err(_) => failed("No Switch window"),
                }
            }
            name if name.starts_with("terminal_") => {
                let (tx, rx) = oneshot::channel();
                let _ = self.ui.unbounded_send(Ask::Terminal(name.to_string(), input.clone(), tx));
                match rx.await {
                    Ok(Ok(v)) => answer(v.clone(), vec![ContentBlock::text(v.to_string())]),
                    Ok(Err(e)) => failed(&e),
                    Err(_) => failed("No Switch window"),
                }
            }
            _ => return Err(McpError::method_not_found::<rmcp::model::CallToolRequestMethod>()),
        };
        Ok(result.into())
    }

    async fn on_custom_request(&self, request: CustomRequest, ctx: RequestContext<RoleServer>) -> Result<CustomResult, McpError> {
        if request.method == "events/list" {
            return Ok(CustomResult::new(event_list()));
        }
        // A push subscription to one of its events: confirmed, then each one as it's emitted, a
        // heartbeat when quiet, until the core cancels it or the socket closes.
        if request.method == "events/stream" {
            let name = request.params.as_ref().and_then(|p| p.get("name")).and_then(Value::as_str).unwrap_or_default().to_string();
            if !event_list()["events"].as_array().is_some_and(|l| l.iter().any(|e| e["name"] == name.as_str())) {
                return Err(McpError::new(rmcp::model::ErrorCode(-32_023), "NotFound", None));
            }
            let active = rmcp::model::CustomNotification::new("notifications/events/active", Some(json!({ "cursor": null, "truncated": false, "heartbeatMs": 30_000 })));
            let _ = ctx.peer.send_notification(rmcp::model::ServerNotification::CustomNotification(active)).await;
            {
                let mut ev = EVENTS_OUT.lock().unwrap_or_else(|e| e.into_inner());
                ev.rt = Some(tokio::runtime::Handle::current());
                ev.streams.retain(|(_, p)| !p.is_transport_closed());
                ev.streams.push((name.clone(), ctx.peer.clone()));
            }
            let mut beat = tokio::time::interval(Duration::from_secs(30));
            beat.tick().await;
            loop {
                tokio::select! {
                    () = ctx.ct.cancelled() => break,
                    _ = beat.tick() => {
                        let note = rmcp::model::CustomNotification::new("notifications/events/heartbeat", Some(json!({ "cursor": null })));
                        if ctx.peer.send_notification(rmcp::model::ServerNotification::CustomNotification(note)).await.is_err() {
                            break;
                        }
                    }
                }
            }
            EVENTS_OUT.lock().unwrap_or_else(|e| e.into_inner()).streams.retain(|(_, p)| !p.is_transport_closed());
            return Ok(CustomResult::new(json!({})));
        }
        Err(McpError::new(rmcp::model::ErrorCode::METHOD_NOT_FOUND, request.method, None))
    }
}

/// Where notifications go and whether they're quiet while the app is open (`pref notifications`).
fn wanted(cx: &App) -> bool {
    let pref = model(cx).read(cx).brain.prefs.get("notifications").cloned().unwrap_or(Value::Null);
    let here = pref.get("here") != Some(&Value::Bool(false));
    let quiet_open = pref.get("quietOpen") == Some(&Value::Bool(true));
    here && !(quiet_open && super::watch::focused())
}

fn heard(ask: Ask, cx: &mut App) {
    match ask {
        Ask::Screenshot(item, view, tx) => {
            // A quiet copy opens the ask's window for it: a test run has no one to open it.
            let opened = item.as_deref().is_some_and(|id| crate::asks::window::handle(id, cx).is_none() && crate::outbox::quiet());
            if let Some(id) = item.as_deref().filter(|_| opened) {
                crate::asks::window::open(id, cx);
            }
            if let Some(view) = view {
                let had = crate::widgets::window::find(&view, cx);
                let fresh = had.is_none();
                let opening = (fresh && crate::outbox::quiet()).then(|| crate::widgets::window::open(view.clone(), cx));
                cx.spawn(async move |cx| {
                    let shown = match opening {
                        Some(opening) => opening.await,
                        None => had,
                    };
                    let Some(w) = shown else {
                        let _ = tx.send(Err("That view's window isn't open".into()));
                        return;
                    };
                    if fresh {
                        // Its widget in and drawn.
                        cx.background_executor().timer(Duration::from_millis(2500)).await;
                    }
                    let shot = cx.update(|cx| super::snapshot::window_shot(Some(w), cx));
                    let _ = tx.send(shot.await);
                })
                .detach();
                return;
            }
            cx.spawn(async move |cx| {
                if opened {
                    // Fitted to its card and on screen, its widgets in.
                    cx.background_executor().timer(Duration::from_millis(2500)).await;
                }
                let shot = cx.update(|cx| match item.as_deref() {
                    Some(id) => match crate::asks::window::handle(id, cx) {
                        Some(w) => super::snapshot::window_shot(Some(w), cx),
                        None => gpui::Task::ready(Err("That ask's window isn't open".into())),
                    },
                    None => super::snapshot::window_shot(None, cx),
                });
                let _ = tx.send(shot.await);
            })
            .detach();
        }
        Ask::Notify(n, tx) => {
            if !wanted(cx) || n.space.as_ref().is_some_and(|s| super::watch::in_front().as_ref() == Some(s)) {
                let _ = tx.send(false);
                return;
            }
            post(n, cx);
            let _ = tx.send(true);
        }
        Ask::OpenView(view, tx) => {
            // The core says what's offered: a widget it doesn't have isn't opened (its window would
            // only fail "No widget" on every look), and the caller is told. A core that can't be
            // asked decides nothing: the window opens and shows what it finds.
            let job = cx.global::<Net>().http("GET", "/widgets".into(), None);
            cx.spawn(async move |cx| {
                let listed = job.await.ok().and_then(Result::ok).filter(|a| a.status < 300).and_then(|a| serde_json::from_slice::<Value>(&a.body).ok());
                let _ = cx.update(|cx| {
                    if let Some(why) = listed.as_ref().and_then(|l| crate::widgets::host::missing(l, &view.app, &view.name)) {
                        let _ = tx.send(Err(why));
                        return;
                    }
                    crate::widgets::window::open(view, cx).detach();
                    cx.activate(true);
                    let _ = tx.send(Ok(()));
                });
            })
            .detach();
        }
        Ask::Terminal(name, input, tx) => terminal_tool(&name, &input, tx, cx),
        Ask::Drive(view, steps, tx) => drive(view, steps, tx, cx),
    }
}

/// A keystroke from words like `cmd-alt-m`: its modifiers, then its key.
fn keystroke(words: &str) -> gpui::Keystroke {
    let mut k = gpui::Keystroke::default();
    let mut parts: Vec<&str> = words.split('-').collect();
    let key = parts.pop().unwrap_or_default();
    for m in parts {
        match m {
            "cmd" => k.modifiers.platform = true,
            "alt" => k.modifiers.alt = true,
            "ctrl" => k.modifiers.control = true,
            "shift" => k.modifiers.shift = true,
            _ => {}
        }
    }
    k.key = key.to_string();
    if key.chars().count() == 1 && !k.modifiers.platform && !k.modifiers.control {
        k.key_char = Some(key.to_string());
    }
    k
}

/// A quiet copy's input, step by step, into its main window or a view's.
fn drive(view: Option<crate::widgets::window::View>, steps: Vec<Value>, tx: oneshot::Sender<Result<(), String>>, cx: &mut App) {
    use gpui::{AppContext, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, PlatformInput, point, px};
    let target = match &view {
        Some(v) => crate::widgets::window::find(v, cx),
        None => super::lifecycle::main_window(cx),
    };
    let Some(w) = target else {
        let _ = tx.send(Err("No such window".into()));
        return;
    };
    cx.spawn(async move |cx| {
        let num = |s: &Value, k: &str| s.get(k).and_then(Value::as_f64).unwrap_or(0.) as f32;
        for s in &steps {
            let op = s.get("op").and_then(Value::as_str).unwrap_or_default().to_string();
            let at = point(px(num(s, "x")), px(num(s, "y")));
            let count = s.get("count").and_then(Value::as_u64).unwrap_or(1) as usize;
            let mut events: Vec<PlatformInput> = vec![];
            let down = |at| PlatformInput::MouseDown(MouseDownEvent { button: MouseButton::Left, position: at, modifiers: Default::default(), click_count: count, first_mouse: false });
            let up = |at| PlatformInput::MouseUp(MouseUpEvent { button: MouseButton::Left, position: at, modifiers: Default::default(), click_count: count });
            let moved = |at, held: bool| PlatformInput::MouseMove(MouseMoveEvent { position: at, pressed_button: held.then_some(MouseButton::Left), modifiers: Default::default() });
            match op.as_str() {
                "move" => events.push(moved(at, false)),
                "down" => events.push(down(at)),
                "up" => events.push(up(at)),
                "click" => events.extend([moved(at, false), down(at), up(at)]),
                "drag" => {
                    let to = point(px(num(s, "to_x")), px(num(s, "to_y")));
                    events.extend([moved(at, false), down(at)]);
                    for i in 1..=8 {
                        let t = i as f32 / 8.;
                        events.push(moved(point(at.x + (to.x - at.x) * t, at.y + (to.y - at.y) * t), true));
                    }
                    events.push(up(to));
                }
                "wait" => {
                    cx.background_executor().timer(Duration::from_millis(s.get("ms").and_then(Value::as_u64).unwrap_or(300))).await;
                    continue;
                }
                "keys" | "type" => {
                    let strokes: Vec<gpui::Keystroke> = if op == "keys" {
                        s.get("keys").and_then(Value::as_str).unwrap_or_default().split_whitespace().map(keystroke).collect()
                    } else {
                        s.get("text").and_then(Value::as_str).unwrap_or_default().chars().map(|c| gpui::Keystroke { key: c.to_string(), key_char: Some(c.to_string()), ..Default::default() }).collect()
                    };
                    for k in strokes {
                        let _ = cx.update_window(w, |_, window, cx| {
                            window.dispatch_keystroke(k, cx);
                            window.refresh();
                        });
                        cx.background_executor().timer(Duration::from_millis(20)).await;
                    }
                }
                _ => {
                    let _ = tx.send(Err(format!("No step {op}")));
                    return;
                }
            }
            for e in events {
                let _ = cx.update_window(w, |_, window, cx| {
                    window.dispatch_event(e, cx);
                    window.refresh();
                });
                cx.background_executor().timer(Duration::from_millis(30)).await;
            }
            cx.background_executor().timer(Duration::from_millis(120)).await;
        }
        let _ = tx.send(Ok(()));
    })
    .detach();
}

/// A terminal tool's call, on the main thread.
fn terminal_tool(name: &str, input: &Map<String, Value>, tx: oneshot::Sender<Result<Value, String>>, cx: &mut App) {
    use crate::terminal::{self, session};
    let s = |k: &str| input.get(k).and_then(Value::as_str).map(str::to_string).filter(|v| !v.trim().is_empty());
    let n = |k: &str| input.get(k).and_then(Value::as_f64);
    if name == "terminal_list" {
        let _ = tx.send(Ok(json!({ "mac": terminal::mac(), "terminals": terminal::list(cx) })));
        return;
    }
    if name == "terminal_open" {
        let start = session::Start { cwd: s("cwd").map(|c| session::folder(&c)), command: s("command"), space: None };
        if let Some(c) = &start.cwd
            && !c.is_dir()
        {
            let _ = tx.send(Err(format!("No folder {}", c.display())));
            return;
        }
        let id = match s("space") {
            Some(space) => {
                let found = crate::model::model(cx).read(cx).brain.spaces.values().find(|sp| sp.id == space || sp.name.eq_ignore_ascii_case(&space)).map(|sp| sp.id.clone());
                let Some(space) = found else {
                    let _ = tx.send(Err(format!("No space {space}")));
                    return;
                };
                terminal::pin(&space, start, n("rows").map(|r| r as usize), cx)
            }
            None => terminal::open(start, cx),
        };
        let _ = tx.send(Ok(json!({ "id": id, "mac": terminal::mac() })));
        return;
    }
    let Some(id) = s("id") else {
        let _ = tx.send(Err("id is required".into()));
        return;
    };
    let Some(session) = terminal::session(&id, cx) else {
        let _ = tx.send(Err(format!("No terminal {id}")));
        return;
    };
    match name {
        "terminal_read" => {
            let history = n("history").map_or(40, |h| h.max(0.) as usize);
            let _ = tx.send(Ok(session.read(cx).read(history)));
        }
        "terminal_close" => {
            terminal::close(&id, cx);
            let _ = tx.send(Ok(json!({ "closed": id })));
        }
        "terminal_send" => {
            let mut keys = vec![];
            for k in input.get("keys").and_then(Value::as_array).into_iter().flatten() {
                let Some(k) = k.as_str() else { continue };
                let Ok(ks) = gpui::Keystroke::parse_with_os(k, gpui::OperatingSystem::Mac) else {
                    let _ = tx.send(Err(format!("No key {k}")));
                    return;
                };
                keys.push(ks);
            }
            session.update(cx, |s, cx| {
                if s.exited.is_some() {
                    s.restart(cx);
                }
                if let Some(t) = input.get("text").and_then(Value::as_str) {
                    s.typed(t.as_bytes().to_vec());
                }
                for ks in &keys {
                    // A key that isn't one of the terminal's own is its letter.
                    let bytes = terminal::keys::bytes(ks, s.mode()).or_else(|| ks.key_char.clone().map(String::into_bytes)).unwrap_or_else(|| ks.key.clone().into_bytes());
                    s.typed(bytes);
                }
            });
            // Its screen once its output has been quiet a moment: each word it draws starts the
            // quiet again, up to the wait.
            let wait = Duration::from_millis(n("wait_ms").map_or(3000, |w| w.clamp(0., 30_000.) as u64));
            let (ping, mut pings) = unbounded::<()>();
            let heard = cx.observe(&session, move |_, _| {
                let _ = ping.unbounded_send(());
            });
            cx.spawn(async move |cx| {
                let _heard = heard;
                let until = Instant::now() + wait;
                loop {
                    let left = until.saturating_duration_since(Instant::now());
                    if left.is_zero() {
                        break;
                    }
                    let quiet = cx.background_executor().timer(Duration::from_millis(300).min(left));
                    match futures::future::select(pings.next(), quiet).await {
                        futures::future::Either::Left((Some(()), _)) => {}
                        // Quiet, but its words are still held for the shell's first prompt: on.
                        futures::future::Either::Right(_) if cx.update(|cx| session.read(cx).holding()) => {}
                        _ => break,
                    }
                }
                let screen = cx.update(|cx| session.read(cx).read(40));
                let _ = tx.send(Ok(screen));
            })
            .detach();
        }
        other => {
            let _ = tx.send(Err(format!("No tool {other}")));
        }
    }
}

/// One MCP session over the socket, until it closes or goes silent. A Mac asleep while the core
/// lets its socket go never hears it close, and wakes to one that looks open and is never spoken to
/// again (half-open): this side only answers, so nothing would ever find out. A ping every
/// `net::PING_EVERY` finds out, and a socket that hears nothing for `net::SILENT_FOR` is let go and
/// dialed again. The watch runs from the moment the socket opens, through the handshake: a socket
/// that went half-open before the core's `initialize` came would otherwise wait for it forever.
async fn session(desktop: Desktop, url: String, token: String) -> Result<(), String> {
    let mut request = url.into_client_request().map_err(|e| e.to_string())?;
    request.headers_mut().insert("authorization", format!("Bearer {token}").parse().map_err(|_| "header")?);
    let (ws, _) = tokio::time::timeout(Duration::from_secs(10), tokio_tungstenite::connect_async(request)).await.map_err(|_| "Can't reach the core")?.map_err(|_| "Can't reach the core")?;
    let (mut ws_sink, stream) = ws.split();
    // One writer, so the pings and the session's messages share the socket.
    let (out, mut outgoing) = unbounded::<Message>();
    let writer = tokio::spawn(async move {
        while let Some(m) = outgoing.next().await {
            if ws_sink.send(m).await.is_err() {
                break;
            }
        }
    });
    let _writer = AbortOnDrop(writer);
    let heard = Arc::new(std::sync::Mutex::new(Instant::now()));
    let sink = Box::pin(out.clone().with(|m: TxJsonRpcMessage<RoleServer>| async move { Ok::<_, futures::channel::mpsc::SendError>(Message::text(serde_json::to_string(&m).unwrap_or_default())) }));
    let seen = heard.clone();
    let stream = Box::pin(stream.take_while(|f| futures::future::ready(f.is_ok())).filter_map(move |f| {
        if let Ok(mut at) = seen.lock() {
            *at = Instant::now();
        }
        async move {
            match f {
                Ok(Message::Text(t)) => serde_json::from_str::<RxJsonRpcMessage<RoleServer>>(t.as_str()).ok(),
                _ => None,
            }
        }
    }));
    let served = async {
        let running = rmcp::serve_server(desktop, (sink, stream)).await.map_err(|e| e.to_string())?;
        let _ = running.waiting().await;
        Ok::<(), String>(())
    };
    let alive = async {
        loop {
            tokio::time::sleep(crate::net::PING_EVERY).await;
            let quiet = heard.lock().map(|at| at.elapsed()).unwrap_or_default();
            if quiet > crate::net::SILENT_FOR || out.unbounded_send(Message::Ping(Default::default())).is_err() {
                return quiet;
            }
        }
    };
    tokio::select! {
        served = served => served,
        quiet = alive => {
            log::info!("desktop extension: nothing heard in {} s, dialing again", quiet.as_secs());
            Ok(())
        }
    }
}

/// A task that ends with what started it.
struct AbortOnDrop(tokio::task::JoinHandle<()>);
impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Keeps the desktop extension dialed in to its core as `desktop-<machine>`, again a few seconds
/// after it drops, once the app is paired. A test copy beside the live app ($SWITCH_QUIET) doesn't.
pub fn start(cx: &mut App) {
    let test = std::env::var("SWITCH_GPUI_MCP").ok().filter(|_| super::helpers::quiet());
    if super::helpers::quiet() && test.is_none() {
        return;
    }
    let (ui, mut asks) = unbounded::<Ask>();
    cx.spawn(async move |cx| {
        while let Some(ask) = asks.next().await {
            let _ = cx.update(|cx| heard(ask, cx));
        }
    })
    .detach();
    let net = cx.global::<Net>().clone();
    let desktop = Desktop { ui };
    if let Some(path) = test {
        net.rt.clone().spawn(serve_socket(desktop, path));
        return;
    }
    let machine = crate::terminal::mac().to_string();
    net.rt.clone().spawn(async move {
        loop {
            if let Some(a) = net.auth() {
                let base = a.core.replacen("https://", "wss://", 1).replacen("http://", "ws://", 1);
                let url = format!("{base}/extensions?name=desktop-{machine}");
                if let Err(e) = session(desktop.clone(), url, a.token.clone()).await {
                    log::debug!("desktop extension: {e}");
                }
            }
            tokio::time::sleep(Duration::from_secs(3)).await;
        }
    });
}

/// A quiet copy's own socket: none where there are no Unix sockets.
#[cfg(not(unix))]
async fn serve_socket(_desktop: Desktop, path: String) {
    log::warn!("desktop extension socket {path}: no Unix sockets here");
}

/// A quiet copy's own socket: each connection one MCP session, a JSON-RPC message a line.
#[cfg(unix)]
async fn serve_socket(desktop: Desktop, path: String) {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let _ = std::fs::remove_file(&path);
    let listener = match tokio::net::UnixListener::bind(&path) {
        Ok(l) => l,
        Err(e) => {
            log::warn!("desktop extension socket {path}: {e}");
            return;
        }
    };
    while let Ok((stream, _)) = listener.accept().await {
        let desktop = desktop.clone();
        tokio::spawn(async move {
            let (read, write) = stream.into_split();
            let lines = futures::stream::unfold(BufReader::new(read).lines(), |mut l| async move { l.next_line().await.ok().flatten().map(|line| (line, l)) });
            let stream = Box::pin(lines.filter_map(|l| async move { serde_json::from_str::<RxJsonRpcMessage<RoleServer>>(&l).ok() }));
            let sink = Box::pin(futures::sink::unfold(write, |mut w, m: TxJsonRpcMessage<RoleServer>| async move {
                let mut line = serde_json::to_string(&m).unwrap_or_default();
                line.push('\n');
                w.write_all(line.as_bytes()).await?;
                Ok::<_, std::io::Error>(w)
            }));
            if let Ok(running) = rmcp::serve_server(desktop, (sink, stream)).await {
                let _ = running.waiting().await;
            }
        });
    }
}
