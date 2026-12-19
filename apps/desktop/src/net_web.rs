//! The brain's sync socket in a browser: net.rs's calls, on the page's WebSocket and fetch. The
//! same protocol (a snapshot, then live events, older history a page at a time, commands back out
//! with their receipts) and the same reconnecting with `?since=`; what differs is what a page can
//! do. Its WebSocket can't send headers, so the credential rides in the socket's address as
//! `token` (the core takes it there as from a header); its fetches go to the page's own origin,
//! which the dev server passes on to the core (web/README.md); and everything runs on the page's
//! one thread. Kept commands live as long as the page: the outbox has no disk here.
#![allow(dead_code)]

use std::collections::HashMap;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use futures::channel::mpsc::UnboundedSender as UiSender;
use futures::StreamExt;
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};
use wasm_bindgen::JsCast;
use wasm_bindgen::closure::Closure;

use crate::auth::{self, Auth};
use crate::brain::{Event, Link, Snapshot};
use crate::files::{UploadError, upload_kept};
use crate::json::{get, gs, gu, list};
use crate::outbox::{self, EntryKind};
use crate::rt::{JoinHandle, Runtime};

const BACKOFF_MIN: Duration = Duration::from_millis(250);
const BACKOFF_MAX: Duration = Duration::from_secs(5);
/// How long a drop may last before it shows.
pub const DOWN: Duration = Duration::from_secs(2);
pub const PING_EVERY: Duration = Duration::from_secs(15);
pub const SILENT_FOR: Duration = Duration::from_secs(45);

/// What the window hears from the network.
pub enum Incoming {
    Pairing(String),
    Authed,
    Snapshot(Box<Snapshot>),
    Events(Vec<Event>),
    Link(Link),
    Closed,
    Receipt(String, u64),
    Outbox,
    Restored(String),
}

enum Reply {
    Command(oneshot::Sender<Result<u64, String>>),
    Page(oneshot::Sender<Result<Value, String>>),
    None,
}

enum Out {
    Send { id: String, message: Value, reply: Reply },
    Fire { id: String, message: Value },
    Unscheduled(String),
    Kick,
    Watch(Vec<String>),
    Redial,
}

/// An HTTP answer from the core: its status, its headers (lowercase), its body.
#[derive(Clone, Debug)]
pub struct Answer {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

impl Answer {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).to_string()
    }
}

#[derive(Clone)]
pub struct Net {
    tx: mpsc::UnboundedSender<Out>,
    pub rt: Arc<Runtime>,
    auth: Arc<RwLock<Option<Auth>>>,
    http: reqwest::Client,
    callers: Arc<Mutex<HashMap<String, oneshot::Sender<Result<u64, String>>>>>,
}

impl gpui::Global for Net {}

impl Net {
    pub fn start(ui: UiSender<Incoming>) -> Self {
        let rt = Arc::new(Runtime);
        let (tx, rx) = mpsc::unbounded_channel();
        let auth = Arc::new(RwLock::new(None));
        let http = reqwest::Client::new();
        let callers = Arc::new(Mutex::new(HashMap::new()));
        {
            let (ui, tx) = (ui.clone(), tx.clone());
            outbox::subscribe(move |c| {
                let _ = ui.unbounded_send(match c {
                    outbox::Change::Kept => Incoming::Outbox,
                    outbox::Change::Restored(place) => Incoming::Restored(place.clone()),
                });
                let _ = tx.send(Out::Kick);
            });
        }
        let net = Net { tx, rt: rt.clone(), auth, http, callers };
        rt.spawn(run(rx, ui, net.clone()));
        net
    }

    pub fn auth(&self) -> Option<Auth> {
        self.auth.read().ok().and_then(|a| a.clone())
    }

    pub fn command(&self, id: String, command: &str, payload: Value) -> oneshot::Receiver<Result<u64, String>> {
        let (reply, rx) = oneshot::channel();
        if outbox::quiet() {
            let _ = reply.send(Ok(0));
            return rx;
        }
        if let Err(why) = crate::checks::checked(command, &payload) {
            let _ = reply.send(Err(why));
            return rx;
        }
        self.callers.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), reply);
        outbox::keep(outbox::Entry::command(id, command, payload));
        rx
    }

    pub fn emit(&self, event: &str, payload: Value, id: Option<String>) -> oneshot::Receiver<Result<u64, String>> {
        let (reply, rx) = oneshot::channel();
        let id = id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let message = json!({ "type": "emit", "id": id, "event": event, "payload": payload });
        let _ = self.tx.send(Out::Send { id, message, reply: Reply::Command(reply) });
        rx
    }

    pub fn page(&self, name: &str, args: Value) -> oneshot::Receiver<Result<Value, String>> {
        let (reply, rx) = oneshot::channel();
        let id = uuid::Uuid::new_v4().to_string();
        let message = json!({ "type": "page", "id": id, "name": name, "args": args });
        let _ = self.tx.send(Out::Send { id, message, reply: Reply::Page(reply) });
        rx
    }

    pub fn watch(&self, types: Vec<String>) {
        let _ = self.tx.send(Out::Watch(types));
    }

    pub fn redial(&self) {
        let _ = self.tx.send(Out::Redial);
    }

    pub fn fetch(&self, route: String) -> JoinHandle<Option<Vec<u8>>> {
        let job = self.send_http(reqwest::Method::GET, route, None);
        self.rt.spawn(async move {
            let a = job.await.ok()?.ok()?;
            a.ok().then_some(a.body)
        })
    }

    pub fn fetch_status(&self, route: String) -> JoinHandle<Result<Vec<u8>, u16>> {
        let job = self.send_http(reqwest::Method::GET, route, None);
        self.rt.spawn(async move {
            let a = job.await.map_err(|_| 0u16)?.map_err(|_| 0u16)?;
            if a.ok() { Ok(a.body) } else { Err(a.status) }
        })
    }

    pub fn send_http(&self, method: reqwest::Method, route: String, body: Option<(String, Vec<u8>)>) -> JoinHandle<Result<Answer, String>> {
        let auth = self.auth();
        let http = self.http.clone();
        self.rt.spawn(async move {
            let auth = auth.ok_or("Can't reach the core")?;
            let mut req = http.request(method, format!("{}{route}", auth.core)).bearer_auth(&auth.token);
            if let Some((kind, bytes)) = body {
                req = req.header("content-type", kind).body(bytes);
            }
            let res = req.send().await.map_err(|_| "Can't reach the core".to_string())?;
            let status = res.status().as_u16();
            let headers = res.headers().iter().filter_map(|(k, v)| Some((k.as_str().to_lowercase(), v.to_str().ok()?.to_string()))).collect();
            let body = res.bytes().await.map_err(|_| "Can't reach the core".to_string())?.to_vec();
            Ok(Answer { status, headers, body })
        })
    }

    pub fn http(&self, method: &str, route: String, body: Option<Vec<u8>>) -> JoinHandle<Result<Answer, String>> {
        let method = reqwest::Method::from_bytes(method.as_bytes()).unwrap_or(reqwest::Method::GET);
        self.send_http(method, route, body.map(|b| ("text/plain".to_string(), b)))
    }

    pub fn request(&self, route: String, body: Option<Value>) -> futures::channel::oneshot::Receiver<Result<Value, String>> {
        let (tx, rx) = futures::channel::oneshot::channel();
        let job = match &body {
            None => self.get(route),
            Some(b) => self.post(route, b),
        };
        self.rt.spawn(async move {
            let got = match job.await {
                Ok(Ok(a)) if a.ok() => Ok(a.json()),
                Ok(Ok(a)) => Err(a.json().get("error").and_then(Value::as_str).unwrap_or("Account operation failed").to_string()),
                _ => Err("Accounts connection failed".to_string()),
            };
            let _ = tx.send(got);
        });
        rx
    }

    pub fn fetch_url(&self, url: String) -> JoinHandle<Option<Vec<u8>>> {
        let auth = self.auth();
        let http = self.http.clone();
        self.rt.spawn(async move {
            let mut req = http.get(&url);
            if let Some(a) = auth.filter(|a| url.starts_with(&a.core)) {
                req = req.bearer_auth(&a.token);
            }
            let res = req.send().await.ok()?;
            if !res.status().is_success() {
                return None;
            }
            res.bytes().await.ok().map(|b| b.to_vec())
        })
    }

    pub fn page_kind(&self, url: String) -> JoinHandle<Option<String>> {
        let http = self.http.clone();
        self.rt.spawn(async move {
            let res = http.get(&url).send().await.ok()?;
            if !res.status().is_success() {
                return None;
            }
            res.headers().get("x-switch-page")?.to_str().ok().map(str::to_string)
        })
    }

    pub fn core(&self) -> Option<String> {
        self.auth().map(|a| a.core)
    }

    pub fn get(&self, route: impl Into<String>) -> JoinHandle<Result<Answer, String>> {
        self.send_http(reqwest::Method::GET, route.into(), None)
    }

    pub fn post(&self, route: impl Into<String>, body: &Value) -> JoinHandle<Result<Answer, String>> {
        self.send_http(reqwest::Method::POST, route.into(), Some(("text/plain".into(), body.to_string().into_bytes())))
    }

    pub fn core_url(&self, route: &str, params: &[(&str, &str)]) -> String {
        let Some(a) = self.auth() else { return String::new() };
        let Ok(mut url) = url::Url::parse(&a.core).and_then(|base| base.join(route)) else { return String::new() };
        {
            let mut q = url.query_pairs_mut();
            for (k, v) in params {
                q.append_pair(k, v);
            }
            q.append_pair("token", &a.token);
        }
        url.to_string()
    }

    pub fn portal_url(&self, item: &str, watch: bool) -> String {
        let Some(a) = self.auth() else { return String::new() };
        let mut hash = url::form_urlencoded::Serializer::new(String::new());
        hash.append_pair("item", item).append_pair("token", &a.token);
        if watch {
            hash.append_pair("watch", "1");
        }
        format!("{}/portal#{}", a.core, hash.finish())
    }

    pub fn client(&self) -> reqwest::Client {
        self.http.clone()
    }

    pub fn address(&self, route: &str, params: &[(&str, &str)]) -> Option<String> {
        let auth = self.auth()?;
        let mut q = url::form_urlencoded::Serializer::new(String::new());
        for (k, v) in params {
            q.append_pair(k, v);
        }
        q.append_pair("token", &auth.token);
        Some(format!("{}{route}?{}", auth.core, q.finish()))
    }
}

/// What the page's socket says, as its callbacks hear it.
enum Frame {
    Open,
    Text(String),
    Closed,
}

/// A socket and the callbacks it calls, kept alive together; closed as it's dropped.
struct Socket {
    ws: web_sys::WebSocket,
    _calls: Vec<Closure<dyn FnMut(web_sys::Event)>>,
}

impl Socket {
    fn open(url: &str, frames: futures::channel::mpsc::UnboundedSender<Frame>) -> Option<Self> {
        let ws = web_sys::WebSocket::new(url).ok()?;
        let on = |f: Box<dyn FnMut(web_sys::Event)>| Closure::wrap(f);
        let (a, b, c, d) = (frames.clone(), frames.clone(), frames.clone(), frames);
        let open = on(Box::new(move |_| {
            let _ = a.unbounded_send(Frame::Open);
        }));
        let message = on(Box::new(move |e: web_sys::Event| {
            if let Some(text) = e.dyn_ref::<web_sys::MessageEvent>().and_then(|m| m.data().as_string()) {
                let _ = b.unbounded_send(Frame::Text(text));
            }
        }));
        let close = on(Box::new(move |_| {
            let _ = c.unbounded_send(Frame::Closed);
        }));
        let error = on(Box::new(move |_| {
            let _ = d.unbounded_send(Frame::Closed);
        }));
        ws.set_onopen(Some(open.as_ref().unchecked_ref()));
        ws.set_onmessage(Some(message.as_ref().unchecked_ref()));
        ws.set_onclose(Some(close.as_ref().unchecked_ref()));
        ws.set_onerror(Some(error.as_ref().unchecked_ref()));
        Some(Socket { ws, _calls: vec![open, message, close, error] })
    }

    fn send(&self, text: &str) {
        let _ = self.ws.send_with_str(text);
    }
}

impl Drop for Socket {
    fn drop(&mut self) {
        self.ws.set_onopen(None);
        self.ws.set_onmessage(None);
        self.ws.set_onclose(None);
        self.ws.set_onerror(None);
        let _ = self.ws.close();
    }
}

async fn run(mut rx: mpsc::UnboundedReceiver<Out>, ui: UiSender<Incoming>, net: Net) {
    let core = auth::core();
    outbox::set_core(&core);
    let send = |m: Incoming| {
        let _ = ui.unbounded_send(m);
    };
    let pair = |ui: UiSender<Incoming>| {
        move |code| {
            let _ = ui.unbounded_send(Incoming::Pairing(code));
        }
    };
    let token = auth::credential(&net.http, &core, pair(ui.clone())).await;
    if let Ok(mut a) = net.auth.write() {
        *a = Some(Auth { core: core.clone(), token: token.clone() });
    }
    send(Incoming::Authed);
    let ws_base = auth::socket_base(&core);
    let mut cursor: Option<u64> = None;
    let mut waiting: HashMap<String, (Value, Reply)> = HashMap::new();
    let mut scheduled: HashMap<String, Arc<tokio::sync::Notify>> = HashMap::new();
    let mut watched: Vec<String> = vec![];
    let mut backoff = BACKOFF_MIN;
    pick_up(&net, &mut scheduled, &waiting, Duration::ZERO);
    loop {
        send(Incoming::Link(Link::Connecting));
        let mut url = format!("{ws_base}/?source=desktop");
        if let Some(c) = cursor {
            url.push_str(&format!("&since={c}"));
        }
        url.push_str(&format!("&token={}", url::form_urlencoded::byte_serialize(token.as_bytes()).collect::<String>()));
        let (ftx, mut frames) = futures::channel::mpsc::unbounded();
        let Some(socket) = Socket::open(&url, ftx) else {
            send(Incoming::Closed);
            crate::rt::sleep(backoff).await;
            backoff = (backoff * 2).min(BACKOFF_MAX);
            continue;
        };
        let opened = crate::rt::timeout(Duration::from_secs(10), frames.next()).await;
        if !matches!(opened, Ok(Some(Frame::Open))) {
            drop(socket);
            send(Incoming::Closed);
            crate::rt::sleep(backoff).await;
            backoff = (backoff * 2).min(BACKOFF_MAX);
            continue;
        }
        backoff = BACKOFF_MIN;
        send(Incoming::Link(Link::Open));
        if !watched.is_empty() {
            socket.send(&json!({ "type": "watch", "types": watched }).to_string());
        }
        for (message, _) in waiting.values() {
            socket.send(&message.to_string());
        }
        loop {
            tokio::select! {
                out = rx.recv() => {
                    let Some(out) = out else { return };
                    match out {
                        Out::Send { id, message, reply } => {
                            socket.send(&message.to_string());
                            waiting.insert(id, (message, reply));
                        }
                        Out::Fire { id, message } => {
                            scheduled.remove(&id);
                            if !waiting.contains_key(&id) {
                                socket.send(&message.to_string());
                                waiting.insert(id, (message, Reply::None));
                            }
                        }
                        Out::Unscheduled(id) => { scheduled.remove(&id); }
                        Out::Kick => pick_up(&net, &mut scheduled, &waiting, Duration::ZERO),
                        Out::Watch(types) => {
                            watched = types;
                            socket.send(&json!({ "type": "watch", "types": watched }).to_string());
                        }
                        Out::Redial => break,
                    }
                }
                frame = frames.next() => {
                    let Some(Frame::Text(text)) = frame else { break };
                    let Ok(m) = serde_json::from_str::<Value>(&text) else { continue };
                    match get(&m, "type").as_str().unwrap_or_default() {
                        "snapshot" => {
                            let seq = gu(&m, "seq");
                            cursor = Some(seq);
                            send(Incoming::Snapshot(Box::new(Snapshot::of(seq, get(&m, "state")))));
                        }
                        "events" => {
                            let after = cursor.unwrap_or(0);
                            let fresh: Vec<Event> = list(get(&m, "events")).iter().map(Event::of).filter(|e| e.seq > after).collect();
                            if let Some(last) = fresh.last() {
                                cursor = Some(last.seq);
                                send(Incoming::Events(fresh));
                            }
                        }
                        kind => answered(&net, &send, &mut waiting, kind, &m),
                    }
                }
            }
        }
        drop(socket);
        send(Incoming::Closed);
        crate::rt::sleep(backoff).await;
        backoff = (backoff * 2).min(BACKOFF_MAX);
    }
}

/// Never off a tailnet as the page sees it: the browser's network is its own.
pub fn tailnet_off() -> bool {
    false
}

/// The brain answered something asked: a receipt, a page, or no.
fn answered(net: &Net, send: &impl Fn(Incoming), waiting: &mut HashMap<String, (Value, Reply)>, kind: &str, m: &Value) {
    let id = gs(m, "id");
    let reply = waiting.remove(&id).map(|(_, r)| r);
    let caller = net.callers.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    match kind {
        "receipt" => {
            let seq = gu(m, "seq");
            send(Incoming::Receipt(id.clone(), seq));
            outbox::drop(&id, false);
            if let Some(Reply::Command(r)) = reply {
                let _ = r.send(Ok(seq));
            }
            if let Some(c) = caller {
                let _ = c.send(Ok(seq));
            }
        }
        "page" => {
            if let Some(Reply::Page(r)) = reply {
                let _ = r.send(Ok(get(m, "value").clone()));
            }
        }
        _ => {
            let reason = gs(m, "reason");
            if kind == "rejected" {
                let entry = outbox::find(&id);
                if entry.as_ref().is_some_and(|e| e.name == "thread.steer") {
                    outbox::refused_steer(&id);
                } else if entry.is_some_and(|e| e.name == "message.post") {
                    outbox::update(&id, |e| e.rejected = Some(reason.clone()));
                } else {
                    outbox::drop(&id, false);
                }
            }
            match reply {
                Some(Reply::Command(r)) => {
                    let _ = r.send(Err(reason.clone()));
                }
                Some(Reply::Page(r)) => {
                    let _ = r.send(Err(reason.clone()));
                }
                _ => {}
            }
            if let Some(c) = caller {
                let _ = c.send(Err(reason));
            }
        }
    }
}

/// What's kept and not yet answered, each scheduled for when it's due.
fn pick_up(net: &Net, scheduled: &mut HashMap<String, Arc<tokio::sync::Notify>>, waiting: &HashMap<String, (Value, Reply)>, after: Duration) {
    if outbox::quiet() {
        return;
    }
    for k in outbox::kept() {
        let ready = k.rejected.is_none() && k.kind != EntryKind::Call;
        if !ready || waiting.contains_key(&k.id) {
            continue;
        }
        match scheduled.get(&k.id) {
            Some(wake) => wake.notify_one(),
            None => {
                let wake = Arc::new(tokio::sync::Notify::new());
                scheduled.insert(k.id.clone(), wake.clone());
                net.rt.spawn(fire(net.clone(), k.id, after, wake));
            }
        }
    }
}

/// One kept command, when it's due: its files up, then sent.
async fn fire(net: Net, id: String, after: Duration, wake: Arc<tokio::sync::Notify>) {
    crate::rt::sleep(after).await;
    let k = loop {
        let Some(k) = outbox::find(&id).filter(|k| k.rejected.is_none()) else {
            let _ = net.tx.send(Out::Unscheduled(id));
            return;
        };
        let wait = k.due.unwrap_or(0.) - outbox::now_ms();
        if wait <= 0. {
            break k;
        }
        tokio::select! {
            _ = crate::rt::sleep(Duration::from_millis(wait as u64)) => {}
            _ = wake.notified() => {}
        }
    };
    let mut payload = k.payload.clone();
    let files = k.files.clone().unwrap_or_default();
    if !files.is_empty() && payload.is_object() {
        let Some(a) = net.auth() else {
            let _ = net.tx.send(Out::Unscheduled(id));
            return;
        };
        let mut done = vec![];
        for f in &files {
            match upload_kept(&net.http, &a.core, &a.token, f).await {
                Ok(up) => done.push(up.to_json()),
                Err(UploadError::Refused(reason)) | Err(UploadError::Later(reason)) => {
                    outbox::update(&id, |e| e.rejected = Some(reason));
                    let _ = net.tx.send(Out::Unscheduled(id));
                    return;
                }
            }
        }
        payload["attachments"] = Value::Array(done);
    }
    let message = match k.kind {
        EntryKind::Emit => json!({ "type": "emit", "id": id, "event": k.name, "payload": payload }),
        _ => json!({ "type": "command", "id": id, "command": k.name, "payload": payload }),
    };
    let _ = net.tx.send(Out::Fire { id, message });
}

/// A browser keeps no snapshot between loads, except one the page hands it (`?snapshot=`, a JSON
/// file beside it): the first frame drawn from a brain without a core, for looking at the app.
pub fn held_snapshot() -> Option<Snapshot> {
    let m = auth::page_snapshot()?;
    Some(Snapshot::of(gu(&m, "seq"), get(&m, "state")))
}
