use super::*;
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    sync::{Arc, Mutex},
};

const HASH: &str = "0xhash";
const TOKEN: &str = "example-receipt";

enum Reply {
    Json(u16, Value),
    Empty(u16),
    /// The server dies with the call in hand.
    Dropped,
}

/// The auth server: `answer` replies to the n-th call to a route, and every call is recorded.
struct AuthServer {
    url: String,
    calls: Arc<Mutex<Vec<(String, Value)>>>,
}

impl AuthServer {
    fn start(answer: impl Fn(&str, usize) -> Reply + Send + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let calls = Arc::new(Mutex::new(Vec::new()));
        let seen = calls.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let (route, body) = read_call(&stream);
                let nth = {
                    let mut seen = seen.lock().unwrap();
                    seen.push((route.clone(), body));
                    seen.iter().filter(|(r, _)| *r == route).count()
                };
                let (status, body) = match answer(&route, nth) {
                    Reply::Json(status, body) => (status, body.to_string()),
                    Reply::Empty(status) => (status, String::new()),
                    Reply::Dropped => continue,
                };
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status} \r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        Self { url, calls }
    }

    fn count(&self, route: &str) -> usize {
        let calls = self.calls.lock().unwrap();
        calls.iter().filter(|(r, _)| r == route).count()
    }
}

fn read_call(stream: &TcpStream) -> (String, Value) {
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    let route = line.rsplit_once(' ').unwrap().0.to_owned();
    let mut length = 0;
    loop {
        let mut header = String::new();
        reader.read_line(&mut header).unwrap();
        let header = header.trim().to_ascii_lowercase();
        if header.is_empty() {
            break;
        }
        if let Some(value) = header.strip_prefix("content-length:") {
            length = value.trim().parse().unwrap();
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).unwrap();
    (route, serde_json::from_slice(&body).unwrap_or_default())
}

const CREATE: &str = "POST /requests?outcomeAck=1";
const RESUME: &str = "POST /v2/requests/id-1/resume";
const ACKNOWLEDGE: &str = "POST /v2/requests/id-1/acknowledge";
const LEGACY_POLL: &str = "GET /requests/id-1";

fn created(id: &str) -> Reply {
    Reply::Json(
        201,
        json!({ "requestId": id, "code": 7, "resumeToken": TOKEN }),
    )
}

/// What a server without receipts answers: it ignores the parameter.
fn created_without_receipt() -> Reply {
    Reply::Json(201, json!({ "requestId": "id-1", "code": 7 }))
}

fn approved() -> Reply {
    Reply::Json(
        200,
        json!({ "requestId": "id-1", "sender": "0x1", "result": HASH }),
    )
}

fn timing(lifetime: Duration) -> RequestTiming {
    RequestTiming {
        poll_interval: Duration::from_millis(10),
        longest_wait: Duration::from_millis(40),
        call_timeout: Duration::from_secs(5),
        acknowledge_timeout: Duration::from_secs(5),
        lifetime,
    }
}

const LONG: Duration = Duration::from_secs(30);

/// A scene's payment: its answer, and the requests whose page opened.
fn pay(
    server: &AuthServer,
    timing: &RequestTiming,
    scene_gone: bool,
) -> (Result<Value, String>, Vec<String>) {
    let opened = RefCell::new(Vec::new());
    let request = CreateRequest {
        method: "eth_sendTransaction".to_owned(),
        params: vec![json!({ "to": "0x2" })],
        auth_chain: None,
    };
    let result = bevy::tasks::block_on(platform::compat(approve_in_browser(
        &server.url,
        request,
        timing,
        || scene_gone,
        |id| {
            opened.borrow_mut().push(id.to_owned());
            Ok(())
        },
    )));
    (result.map_err(|e| e.to_string()), opened.into_inner())
}

#[test]
fn a_payment_survives_failed_polls_with_one_request() {
    let server = AuthServer::start(|route, nth| match (route, nth) {
        (CREATE, _) => created("id-1"),
        (RESUME, 1) => Reply::Empty(204),
        (RESUME, 2) => Reply::Empty(502),
        (RESUME, 3) => Reply::Dropped,
        (RESUME, 4) => Reply::Empty(503),
        (RESUME, 5) => Reply::Empty(429),
        // a replica that doesn't have the route yet
        (RESUME, 6) => Reply::Empty(404),
        (RESUME, _) => approved(),
        (ACKNOWLEDGE, _) => Reply::Empty(204),
        _ => Reply::Empty(400),
    });
    let (result, opened) = pay(&server, &timing(LONG), false);
    assert_eq!(result, Ok(json!(HASH)));
    assert_eq!(opened, ["id-1"]);
    assert_eq!(server.count(CREATE), 1);
    let calls = server.calls.lock().unwrap();
    assert_eq!(
        calls.last().unwrap(),
        &(ACKNOWLEDGE.to_owned(), json!({ "resumeToken": TOKEN }))
    );
}

#[test]
fn an_outcome_lost_with_its_server_is_read_again() {
    let server = AuthServer::start(|route, nth| match (route, nth) {
        (CREATE, _) => created("id-1"),
        (RESUME, 1) => Reply::Dropped,
        (RESUME, _) => approved(),
        // the acknowledgement is lost too
        (ACKNOWLEDGE, _) => Reply::Dropped,
        _ => Reply::Empty(400),
    });
    let (result, opened) = pay(&server, &timing(LONG), false);
    assert_eq!(result, Ok(json!(HASH)));
    assert_eq!(opened, ["id-1"]);
    assert_eq!(server.count(CREATE), 1);
}

#[test]
fn a_server_without_receipts_is_polled_by_id() {
    let server = AuthServer::start(|route, nth| match (route, nth) {
        (CREATE, _) => created_without_receipt(),
        (LEGACY_POLL, 1) => Reply::Empty(502),
        (LEGACY_POLL, 2) => Reply::Empty(204),
        (LEGACY_POLL, _) => approved(),
        _ => Reply::Empty(404),
    });
    let (result, opened) = pay(&server, &timing(LONG), false);
    assert_eq!(result, Ok(json!(HASH)));
    assert_eq!(opened, ["id-1"]);
    assert_eq!(server.calls.lock().unwrap().len(), 4, "no receipt call");
}

#[test]
fn an_outcome_a_server_gives_out_once_and_loses_is_unknown() {
    let server = AuthServer::start(|route, nth| match (route, nth) {
        (CREATE, _) => created_without_receipt(),
        (LEGACY_POLL, 1) => Reply::Dropped,
        _ => Reply::Json(410, json!({ "error": "already been fulfilled" })),
    });
    let (result, _) = pay(&server, &timing(LONG), false);
    assert!(result
        .unwrap_err()
        .contains("outcome of this request is unknown"));
    assert_eq!(server.count(LEGACY_POLL), 2);
}

#[test]
fn a_request_with_no_answer_by_its_expiry_is_unknown() {
    for reply in [
        || Reply::Empty(502),
        || Reply::Dropped,
        || Reply::Empty(204),
    ] {
        let server = AuthServer::start(move |route, _| match route {
            CREATE => created("id-1"),
            _ => reply(),
        });
        let lifetime = Duration::from_millis(300);
        let start = std::time::Instant::now();
        let (result, opened) = pay(&server, &timing(lifetime), false);
        assert!(start.elapsed() >= lifetime);
        assert!(result
            .unwrap_err()
            .contains("outcome of this request is unknown"));
        assert_eq!(opened, ["id-1"]);
        assert_eq!(server.count(CREATE), 1);
    }
}

#[test]
fn a_refusal_ends_the_wait_at_once() {
    let server = AuthServer::start(|route, _| match route {
        CREATE => created("id-1"),
        RESUME => Reply::Json(
            200,
            json!({ "sender": "0x1", "error": { "code": 4001, "message": "rejected" } }),
        ),
        ACKNOWLEDGE => Reply::Empty(204),
        _ => Reply::Empty(400),
    });
    let (result, _) = pay(&server, &timing(LONG), false);
    assert_eq!(
        result,
        Err("remote server returned error: rejected".to_owned())
    );
    assert_eq!(server.count(RESUME), 1);
    assert_eq!(server.count(ACKNOWLEDGE), 1);
}

#[test]
fn a_request_whose_creation_answer_was_lost_is_never_opened() {
    let server = AuthServer::start(|route, nth| match (route, nth) {
        // the server stored `id-0` before it died
        (CREATE, 1) => Reply::Dropped,
        (CREATE, _) => created("id-1"),
        _ => approved(),
    });
    let (result, opened) = pay(&server, &timing(LONG), false);
    assert!(result.unwrap_err().starts_with("nothing was opened"));
    assert!(opened.is_empty());
    assert_eq!(
        server.calls.lock().unwrap().len(),
        1,
        "created once, not polled"
    );

    // the scene asks again: only the new request can be approved
    let (result, opened) = pay(&server, &timing(LONG), false);
    assert_eq!(result, Ok(json!(HASH)));
    assert_eq!(opened, ["id-1"]);
}

#[test]
fn a_scene_gone_before_its_page_opens_opens_none() {
    let server = AuthServer::start(|_, _| created("id-1"));
    let (result, opened) = pay(&server, &timing(LONG), true);
    assert!(result.unwrap_err().starts_with("nothing was opened"));
    assert!(opened.is_empty());
    assert_eq!(server.calls.lock().unwrap().len(), 1);
}

#[test]
fn a_null_result_is_unknown_not_a_payment() {
    let server = AuthServer::start(|route, _| match route {
        CREATE => created("id-1"),
        RESUME => Reply::Json(200, json!({ "sender": "0x1", "result": null })),
        ACKNOWLEDGE => Reply::Empty(204),
        _ => Reply::Empty(400),
    });
    let (result, _) = pay(&server, &timing(LONG), false);
    assert!(result
        .unwrap_err()
        .contains("outcome of this request is unknown"));
    assert_eq!(server.count(RESUME), 1);
    assert_eq!(server.count(ACKNOWLEDGE), 1);

    assert_eq!(
        parse_outcome(r#"{"result":null,"error":{"message":"rejected"}}"#).unwrap(),
        Some(Err("rejected".to_owned()))
    );
    assert!(parse_outcome(r#"{"sender":"0x1"}"#).is_err());
}
