//! One local JSON line in and out. Only an explicit space's draft, never a send,
//! a file path, a credential, or the contents of a space.
use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use futures::{StreamExt, channel::mpsc};
use gpui::{App, AppContext};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::oneshot;
use tokio::time::timeout;

use crate::{app::Root, files::Chosen, model::model, net::Net, outbox, platform};

const MIB: usize = 1024 * 1024;
type Answer = Result<Value, &'static str>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Image {
    name: String,
    png: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Share {
    space: String,
    #[serde(default)]
    text: String,
    files: Vec<Image>,
}

enum Request {
    Spaces,
    Append(String, String, Vec<Chosen>),
}

type Call = (Request, oneshot::Sender<Answer>);

pub fn start(cx: &mut App) {
    if !platform::helpers::is_live() || std::env::var_os("SWITCH_GPUI_DATA").is_some() {
        return;
    }
    let (tx, mut rx) = mpsc::unbounded::<Call>();
    cx.spawn(async move |cx| {
        while let Some((request, reply)) = rx.next().await {
            let result = cx.update(|cx| apply(request, cx));
            let _ = reply.send(result);
        }
    })
    .detach();
    cx.global::<Net>().rt.spawn(async move {
        if let Err(e) = serve(tx).await {
            log::warn!("Local draft socket: {e}");
        }
    });
}

fn apply(request: Request, cx: &mut App) -> Answer {
    let state = model(cx).read(cx);
    let brain = &state.brain;
    if !state.authed || !brain.ready || brain.kept {
        return Err("Not connected");
    }
    match request {
        Request::Spaces => {
            let mut spaces: Vec<_> = brain.spaces.values().filter(|s| !s.archived && !s.ephemeral).collect();
            spaces.sort_by_key(|s| s.name.to_lowercase());
            Ok(json!({"ok": true, "spaces": spaces.into_iter().map(|s| json!({"id":s.id,"title":s.name})).collect::<Vec<_>>() }))
        }
        Request::Append(space, text, files) => {
            if !brain.spaces.get(&space).is_some_and(|s| !s.archived && !s.ephemeral) {
                return Err("Unknown space");
            }
            let main = platform::lifecycle::main_window(cx)
                .and_then(|w| w.downcast::<Root>())
                .ok_or("No window")?;
            main.update(cx, |root, window, cx| root.add_draft(&space, &text, files, window, cx))
                .map_err(|_| "No window")??;
            platform::lifecycle::show_main(cx);
            Ok(json!({"ok":true}))
        }
    }
}

async fn serve(tx: mpsc::UnboundedSender<Call>) -> std::io::Result<()> {
    use std::fs;
    let dir = outbox::dir();
    fs::create_dir_all(&dir)?;
    let path = dir.join("draft.sock");
    let uid = unsafe { libc::geteuid() };
    let owner = fs::symlink_metadata(&dir)?;
    if !owner.is_dir() || owner.uid() != uid || owner.mode() & 0o022 != 0 {
        return Err(std::io::ErrorKind::PermissionDenied.into());
    }
    if let Ok(old) = fs::symlink_metadata(&path) {
        if !old.file_type().is_socket() || old.uid() != uid {
            return Err(std::io::ErrorKind::AlreadyExists.into());
        }
        match UnixStream::connect(&path).await {
            Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => fs::remove_file(&path)?,
            _ => return Err(std::io::ErrorKind::AddrInUse.into()),
        }
    }
    let listener = UnixListener::bind(&path)?;
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
    // Serialize imports: a burst cannot multiply the image decode budget.
    loop {
        let (mut stream, _) = listener.accept().await?;
        if !stream.peer_cred().is_ok_and(|peer| peer.uid() == uid) {
            continue;
        }
        let result = request(&mut stream, &tx).await.unwrap_or_else(|e| json!({"ok":false,"error":e}));
        let line = format!("{result}\n");
        let _ = timeout(Duration::from_secs(3), stream.write_all(line.as_bytes())).await;
    }
}

async fn request(stream: &mut UnixStream, tx: &mpsc::UnboundedSender<Call>) -> Answer {
    let mut raw = Vec::new();
    let mut reader = BufReader::new(stream.take((48 * MIB) as u64));
    timeout(Duration::from_secs(10), reader.read_until(b'\n', &mut raw))
        .await
        .map_err(|_| "Timed out")?
        .map_err(|_| "Read failed")?;
    if raw.last() != Some(&b'\n') {
        return Err("Expected one JSON line");
    }
    let request = tokio::task::spawn_blocking(move || prepare(&raw)).await.map_err(|_| "Import failed")??;
    let (reply, result) = oneshot::channel();
    let held = match &request {
        Request::Spaces => vec![],
        Request::Append(_, _, files) => files.clone(),
    };
    let answer = if tx.unbounded_send((request, reply)).is_ok() {
        result.await.unwrap_or(Err("Window closed"))
    } else {
        Err("No window")
    };
    if answer.is_err() {
        for file in held {
            outbox::drop_file(&file.id);
        }
    }
    answer
}

fn prepare(raw: &[u8]) -> Result<Request, &'static str> {
    if raw.len() < 256 && serde_json::from_slice::<Value>(raw).ok() == Some(json!({"op":"spaces"})) {
        return Ok(Request::Spaces);
    }
    let share: Share = serde_json::from_slice(raw).map_err(|_| "Invalid draft")?;
    if !(1..=16).contains(&share.files.len()) || share.space.is_empty() || share.text.len() > 65536 || share.text.contains('\0') {
        return Err("Invalid draft");
    }
    let mut total = 0;
    let mut held: Vec<Chosen> = vec![];
    for file in share.files {
        let result = keep(file, &mut total);
        match result {
            Ok(c) => held.push(c),
            Err(reason) => {
                for c in held {
                    outbox::drop_file(&c.id);
                }
                return Err(reason);
            }
        }
    }
    Ok(Request::Append(share.space, share.text, held))
}

fn keep(file: Image, total: &mut usize) -> Result<Chosen, &'static str> {
    if file.name.starts_with('.')
        || file.name.len() > 240
        || !file.name.to_ascii_lowercase().ends_with(".png")
        || file.name.chars().any(|c| c.is_control() || matches!(c, '/' | '\\' | ':'))
    {
        return Err("Invalid PNG name");
    }
    let bytes = STANDARD.decode(file.png).map_err(|_| "Invalid base64")?;
    *total += bytes.len();
    if *total > 32 * MIB {
        return Err("Over 32 MiB");
    }
    let reader = image::ImageReader::with_format(std::io::Cursor::new(&bytes), image::ImageFormat::Png);
    let (w, h) = reader.into_dimensions().map_err(|_| "Invalid PNG")?;
    if u64::from(w) * u64::from(h) > 32_000_000 {
        return Err("Image too large");
    }
    image::load_from_memory_with_format(&bytes, image::ImageFormat::Png).map_err(|_| "Invalid PNG")?;
    let id = uuid::Uuid::new_v4().to_string();
    if outbox::put_file(&id, &bytes).is_err() {
        outbox::drop_file(&id);
        return Err("Cannot save PNG");
    }
    Ok(Chosen {
        id,
        name: file.name,
        kind: "image/png".into(),
        size: bytes.len() as f64,
    })
}
