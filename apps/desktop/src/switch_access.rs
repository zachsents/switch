//! Native app access to the same calls as widgets. No credentials, URLs,
//! thread ids, arbitrary paths or MCP metadata cross the local boundary.
mod peer;
use crate::net::Net;
use serde::Deserialize;
use serde_json::Value;
use std::{
    os::unix::{
        fs::{FileTypeExt, MetadataExt, PermissionsExt},
        io::AsRawFd,
    },
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    app: String,
    route: String,
    native: bool,
    args: serde_json::Map<String, Value>,
}

fn component(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 96
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
}

// A single fixed sync page, never a user-specified page or a widget route.
fn post_args(r: &Request) -> Option<Value> {
    let integer = |v: &Value| v.as_u64().is_some_and(|n| n <= 9_007_199_254_740_991);
    if r.app != "reader"
        || r.native
        || r.route != "switch/post"
        || !integer(r.args.get("seq")?)
        || r.args.get("revision").is_some_and(|v| !integer(v))
        || r.args
            .keys()
            .any(|k| !matches!(k.as_str(), "seq" | "revision"))
    {
        return None;
    }
    Some(Value::Object(r.args.clone()))
}

async fn serve(mut socket: UnixStream, net: Net) -> Option<()> {
    let mut bytes = Vec::new();
    (&mut socket)
        .take(1_048_577)
        .read_to_end(&mut bytes)
        .await
        .ok()?;
    if bytes.len() > 1_048_576 {
        return None;
    }
    let mut r: Request = serde_json::from_slice(&bytes).ok()?;
    let (app, tool) = r.route.split_once('/')?;
    if !component(&r.app)
        || !component(app)
        || app.contains('_')
        || !component(tool)
        || r.args.contains_key("_meta")
    {
        return None;
    }
    let policy = peer::policy()?;
    let grant = policy["grants"][&r.app].as_array()?;
    if !grant.iter().any(|v| v == &r.route) {
        return None;
    }
    // The signed client alone captures local input, not MCP's widget metadata.
    // Unattributed calls can only use routes also explicitly granted as reads.
    if !r.native
        && !policy["reads"][&r.app]
            .as_array()?
            .iter()
            .any(|v| v == &r.route)
    {
        return None;
    }
    let team = policy["team"].as_str()?;
    if !peer::accepts(socket.as_raw_fd(), team, &format!("ax.switch.{}", r.app)) {
        return None;
    }
    if app == "switch" {
        let args = post_args(&r)?;
        let value = net.page("post", args).await.ok()?.ok()?;
        if !value.is_null() && (!value.is_object() || value["seq"] != r.args["seq"]) {
            return None;
        }
        let bytes = serde_json::to_vec(&serde_json::json!({"structuredContent":value})).ok()?;
        if bytes.len() > 32 * 1024 * 1024 || peer::policy().as_ref() != Some(&policy) {
            return None;
        }
        socket.write_all(&bytes).await.ok()?;
        return socket.shutdown().await.ok();
    }
    // Constrain data sources independently from permission to call a route.
    // The host supplies the list: input may not expand or replace it.
    if r.route == "inbox/recall" {
        let sources = policy["sources"][&r.app].as_array()?;
        if sources.is_empty() || !r.args.is_empty() {
            return None;
        }
        r.args
            .insert("sources".into(), Value::Array(sources.clone()));
    }
    let body = serde_json::to_vec(&r.args).ok()?;
    let response = net
        .http("POST", format!("/widgets/{}", r.route), Some(body))
        .await
        .ok()?
        .ok()?;
    if !response.ok()
        || response.body.len() > 32 * 1024 * 1024
        || peer::policy().as_ref() != Some(&policy)
    {
        return None;
    }
    socket.write_all(&response.body).await.ok()?;
    socket.shutdown().await.ok()
}

pub fn start(net: &Net) {
    if peer::policy().is_none() {
        return;
    }
    let Some(dir) = peer::folder() else { return };
    let path = dir.join("switch-access.sock");
    let client = net.clone();
    net.rt.spawn(async move {
        if let Ok(meta) = path.symlink_metadata() {
            if !meta.file_type().is_socket()
                || meta.uid() != unsafe { libc::geteuid() }
                || UnixStream::connect(&path).await.is_ok()
            {
                return;
            }
            if std::fs::remove_file(&path).is_err() {
                return;
            }
        }
        let Ok(listener) = UnixListener::bind(&path) else {
            return;
        };
        if std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).is_err() {
            return;
        }
        let slots = std::sync::Arc::new(tokio::sync::Semaphore::new(8));
        while let Ok((socket, _)) = listener.accept().await {
            let Ok(slot) = slots.clone().try_acquire_owned() else {
                continue;
            };
            let net = client.clone();
            tokio::spawn(async move {
                let _slot = slot;
                let _ = tokio::time::timeout(Duration::from_secs(55), serve(socket, net)).await;
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn post_is_one_read_only_page() {
        let mut r: Request = serde_json::from_value(json!({
            "app":"reader","route":"switch/post","native":false,"args":{"seq":7,"revision":0}
        }))
        .unwrap();
        assert_eq!(post_args(&r), Some(json!({"seq":7,"revision":0})));
        r.native = true;
        assert!(post_args(&r).is_none());
        r.native = false;
        r.app = "people".into();
        assert!(post_args(&r).is_none());
        r.app = "reader".into();
        for bad in [
            json!({}),
            json!({"seq":"7"}),
            json!({"seq":2.1}),
            json!({"seq":7,"revision":null}),
            json!({"seq":7,"name":"other"}),
        ] {
            r.args = bad.as_object().unwrap().clone();
            assert!(post_args(&r).is_none());
        }
    }
}
