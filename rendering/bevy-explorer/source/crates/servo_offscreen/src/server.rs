use std::collections::hash_map::RandomState;
use std::fs;
use std::hash::{BuildHasher, Hasher};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;

use async_channel::Sender;
use bevy::platform::collections::HashSet;
use bevy::prelude::Entity;

use crate::ipc::IpcEventRaw;

/// In-process loopback HTTP server for:
/// 1. Serving local `assets/` files (replacing `cef://localhost/`), and
/// 2. Accepting authenticated `POST /__dcl_emit` envelopes from `window.cef.emit(...)`.
pub(crate) struct LocalHudServer {
    pub port: u16,
    pub token: String,
    webviews: Arc<Mutex<HashSet<Entity>>>,
}

impl LocalHudServer {
    pub fn start(assets_root: PathBuf, ipc_tx: Sender<IpcEventRaw>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind servo HUD loopback server");
        let port = listener.local_addr().expect("loopback local_addr").port();
        let token = generate_token();
        let webviews = Arc::new(Mutex::new(HashSet::default()));

        let server_token = token.clone();
        let server_webviews = webviews.clone();
        thread::Builder::new()
            .name("servo-hud-http".into())
            .spawn(move || {
                for stream in listener.incoming().flatten() {
                    let assets_root = assets_root.clone();
                    let ipc_tx = ipc_tx.clone();
                    let server_token = server_token.clone();
                    let server_webviews = server_webviews.clone();
                    thread::spawn(move || {
                        handle_connection(
                            stream,
                            &assets_root,
                            &ipc_tx,
                            &server_token,
                            &server_webviews,
                        );
                    });
                }
            })
            .expect("spawn servo-hud-http thread");

        Self {
            port,
            token,
            webviews,
        }
    }

    pub fn register_webview(&self, entity: Entity) {
        if let Ok(mut guard) = self.webviews.lock() {
            guard.insert(entity);
        }
    }

    pub fn unregister_webview(&self, entity: Entity) {
        if let Ok(mut guard) = self.webviews.lock() {
            guard.remove(&entity);
        }
    }

    /// Rewrites `cef://localhost/<rest>` or `servo://localhost/<rest>` to our loopback server.
    pub fn resolve_url(&self, uri: &str) -> String {
        if let Some(rest) = uri
            .strip_prefix("cef://localhost/")
            .or_else(|| uri.strip_prefix("servo://localhost/"))
        {
            format!("http://127.0.0.1:{}/{rest}", self.port)
        } else {
            uri.to_string()
        }
    }
}

fn generate_token() -> String {
    let a = RandomState::new().build_hasher().finish();
    let b = RandomState::new().build_hasher().finish();
    format!("{a:016x}{b:016x}")
}

fn handle_connection(
    stream: std::net::TcpStream,
    assets_root: &Path,
    ipc_tx: &Sender<IpcEventRaw>,
    token: &str,
    webviews: &Arc<Mutex<HashSet<Entity>>>,
) {
    let mut reader = BufReader::new(&stream);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).is_err() {
        return;
    }
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_target = parts.next().unwrap_or("/");

    let mut content_length: usize = 0;
    let mut header_token = String::new();
    let mut header_webview: Option<u64> = None;
    let mut line = String::new();
    while reader.read_line(&mut line).unwrap_or(0) > 0 {
        if line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((name, val)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                content_length = val.trim().parse().unwrap_or(0);
            } else if name.eq_ignore_ascii_case("x-dcl-token") {
                header_token = val.trim().to_string();
            } else if name.eq_ignore_ascii_case("x-dcl-webview") {
                header_webview = val.trim().parse().ok();
            }
        }
        line.clear();
    }

    let mut writer = &stream;
    let path_only = raw_target.split(['?', '#']).next().unwrap_or("/");

    if method == "OPTIONS" {
        let resp = "HTTP/1.1 204 No Content\r\n\
                    Access-Control-Allow-Origin: *\r\n\
                    Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
                    Access-Control-Allow-Headers: Content-Type, X-Dcl-Token, X-Dcl-Webview\r\n\
                    Connection: close\r\n\r\n";
        let _ = writer.write_all(resp.as_bytes());
        return;
    }

    if method == "POST" && path_only == "/__dcl_emit" {
        if header_token != token {
            let _ = writer.write_all(
                b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
            return;
        }
        // Cap IPC payload at 4 MiB to avoid unbounded allocations.
        let len = content_length.min(4 * 1024 * 1024);
        let mut body = vec![0u8; len];
        if reader.read_exact(&mut body).is_ok()
            && let Ok(payload) = String::from_utf8(body)
            && let Ok(guard) = webviews.lock()
        {
            let target = header_webview
                .and_then(|bits| {
                    let candidate = Entity::from_bits(bits);
                    guard.contains(&candidate).then_some(candidate)
                })
                .or_else(|| guard.iter().next().copied());
            if let Some(webview) = target {
                let _ = ipc_tx.try_send(IpcEventRaw { webview, payload });
            }
        }
        let resp = "HTTP/1.1 200 OK\r\n\
                    Access-Control-Allow-Origin: *\r\n\
                    Content-Length: 0\r\n\
                    Connection: close\r\n\r\n";
        let _ = writer.write_all(resp.as_bytes());
        return;
    }

    if method != "GET" && method != "HEAD" {
        let _ = writer.write_all(
            b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
        return;
    }

    let Some(rel) = sanitize_rel_path(path_only) else {
        let _ = writer.write_all(
            b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
        return;
    };
    let file_path = assets_root.join(rel);
    if let Ok(bytes) = fs::read(&file_path) {
        let mime = mime_for(&file_path);
        let header = format!(
            "HTTP/1.1 200 OK\r\n\
             Content-Type: {mime}\r\n\
             Content-Length: {}\r\n\
             Access-Control-Allow-Origin: *\r\n\
             Connection: close\r\n\r\n",
            bytes.len()
        );
        let _ = writer.write_all(header.as_bytes());
        if method == "GET" {
            let _ = writer.write_all(&bytes);
        }
    } else {
        let body = b"Not Found";
        let header = format!(
            "HTTP/1.1 404 Not Found\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        let _ = writer.write_all(header.as_bytes());
        if method == "GET" {
            let _ = writer.write_all(body);
        }
    }
}

fn sanitize_rel_path(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim_start_matches('/');
    let mut out = PathBuf::new();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(seg) => out.push(seg),
            Component::CurDir => {}
            _ => return None,
        }
    }
    Some(out)
}

fn mime_for(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "json" => "application/json",
        "wasm" => "application/wasm",
        "ico" => "image/x-icon",
        _ => "application/octet-stream",
    }
}

pub(crate) fn find_assets_root() -> PathBuf {
    let mut candidates = vec![PathBuf::from("assets")];
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        candidates.push(dir.join("assets"));
    }
    candidates
        .into_iter()
        .find(|p| p.is_dir())
        .unwrap_or_else(|| PathBuf::from("assets"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpStream;

    #[test]
    fn sanitize_rejects_traversal_and_normalizes_valid_paths() {
        assert_eq!(
            sanitize_rel_path("/react-hud/app.html"),
            Some(PathBuf::from("react-hud/app.html"))
        );
        assert_eq!(sanitize_rel_path("/../etc/passwd"), None);
        assert_eq!(sanitize_rel_path("/a/../../b"), None);
    }

    #[test]
    fn mime_types_cover_hud_assets() {
        assert_eq!(mime_for(Path::new("app.html")), "text/html; charset=utf-8");
        assert_eq!(
            mime_for(Path::new("bundle.mjs")),
            "application/javascript; charset=utf-8"
        );
        assert_eq!(mime_for(Path::new("style.css")), "text/css; charset=utf-8");
        assert_eq!(mime_for(Path::new("icon.svg")), "image/svg+xml");
        assert_eq!(mime_for(Path::new("font.woff2")), "font/woff2");
        assert_eq!(mime_for(Path::new("core.wasm")), "application/wasm");
    }

    #[test]
    fn resolve_url_rewrites_cef_and_servo_schemes() {
        let (tx, _rx) = async_channel::unbounded();
        let server = LocalHudServer::start(std::env::temp_dir(), tx);
        assert_eq!(
            server.resolve_url("cef://localhost/react-hud/app.html?native=1"),
            format!(
                "http://127.0.0.1:{}/react-hud/app.html?native=1",
                server.port
            )
        );
        assert_eq!(
            server.resolve_url("servo://localhost/react-hud/app.html"),
            format!("http://127.0.0.1:{}/react-hud/app.html", server.port)
        );
        assert_eq!(
            server.resolve_url("https://decentraland.org/"),
            "https://decentraland.org/"
        );
    }

    #[test]
    fn ipc_endpoint_requires_valid_token_and_routes_to_entity() {
        let (tx, rx) = async_channel::unbounded();
        let server = LocalHudServer::start(std::env::temp_dir(), tx);
        let entity = Entity::from_raw(42);
        server.register_webview(entity);

        // Unauthorized POST must be rejected with 403.
        let mut s = TcpStream::connect(("127.0.0.1", server.port)).unwrap();
        write!(
            s,
            "POST /__dcl_emit HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Dcl-Token: wrong\r\nContent-Length: 2\r\n\r\n{{}}"
        )
        .unwrap();
        let mut resp = String::new();
        s.read_to_string(&mut resp).unwrap();
        assert!(resp.starts_with("HTTP/1.1 403"));
        assert!(rx.try_recv().is_err());

        // Authorized POST routes payload to the registered entity.
        let payload = r#"{"type":"ping"}"#;
        let mut s = TcpStream::connect(("127.0.0.1", server.port)).unwrap();
        write!(
            s,
            "POST /__dcl_emit HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Dcl-Token: {}\r\nX-Dcl-Webview: {}\r\nContent-Length: {}\r\n\r\n{}",
            server.token,
            entity.to_bits(),
            payload.len(),
            payload
        )
        .unwrap();
        let mut resp = String::new();
        s.read_to_string(&mut resp).unwrap();
        assert!(resp.starts_with("HTTP/1.1 200"));
        let received = rx.try_recv().expect("ipc event delivered");
        assert_eq!(received.webview, entity);
        assert_eq!(received.payload, payload);
    }
}
