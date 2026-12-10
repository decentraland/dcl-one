use std::{future::Future, time::Duration};

use futures_util::{
    future::{select, Either},
    pin_mut, StreamExt,
};

/// Internal marker: the [`with_timeout`] timer fired before the future resolved.
struct Elapsed;

/// Race `fut` against a `dur` timer, returning `Err(Elapsed)` if the timer wins.
///
/// The timer uses `async-std` on native and `setTimeout` on WASM.
async fn with_timeout<F: Future>(dur: Duration, fut: F) -> Result<F::Output, Elapsed> {
    let timer = async_std::task::sleep(dur);
    pin_mut!(fut, timer);
    match select(fut, timer).await {
        Either::Left((out, _)) => Ok(out),
        Either::Right(_) => Err(Elapsed),
    }
}

/// `fut`'s output if it resolves within `dur`, else `None`. The future is dropped when the
/// timer wins.
pub async fn within<F: Future>(dur: Duration, fut: F) -> Option<F::Output> {
    with_timeout(dur, fut).await.ok()
}

/// A successfully-fetched response: its headers and fully-read body.
pub struct FetchedResponse {
    pub headers: reqwest::header::HeaderMap,
    pub body: Vec<u8>,
}

/// Why a [`fetch`] failed. `E` is the error type of the supplied send future,
/// `reqwest::Error` for a bare `RequestBuilder::send`, or e.g. `anyhow::Error` when
/// the send is routed through a wrapper.
pub enum FetchError<E> {
    /// Timed out awaiting the response headers (connect + time-to-first-byte).
    Headers,
    /// The send itself failed before any response was obtained.
    Send(E),
    /// The server returned a non-success status; the body is not read.
    Status(reqwest::StatusCode, reqwest::header::HeaderMap),
    /// The body transfer stalled because no chunk arrived within the idle window.
    Stalled,
    /// The body stream errored mid-transfer.
    Body(reqwest::Error),
}

/// A grant issued by the scheduler that admitted this individual attempt.
pub trait HttpAttemptPermit {}

/// Trace one transport attempt while its scheduler grant is held.
///
/// Buffer the response body so the permit covers the full transfer. Call `on_chunk`
/// as chunks arrive so callers count partial transfers even when the request fails.
pub async fn fetch_with_permit<P, E, F>(
    _permit: P,
    request: reqwest::Request,
    send: impl FnOnce(reqwest::Request) -> F,
    headers_timeout: Duration,
    idle_timeout: Duration,
    on_chunk: impl FnMut(usize),
) -> Result<FetchedResponse, FetchError<E>>
where
    P: HttpAttemptPermit,
    F: Future<Output = Result<reqwest::Response, E>>,
{
    fetch_traced(request, send, headers_timeout, idle_timeout, None, on_chunk).await
}

/// [`fetch_with_permit`] that reads the body only up to `max_body` bytes and drops the rest of
/// the response, for a request that needs a file's first bytes from a host that may answer a
/// `Range` request with the whole body.
pub async fn fetch_prefix_with_permit<P, E, F>(
    _permit: P,
    request: reqwest::Request,
    send: impl FnOnce(reqwest::Request) -> F,
    headers_timeout: Duration,
    idle_timeout: Duration,
    max_body: usize,
    on_chunk: impl FnMut(usize),
) -> Result<FetchedResponse, FetchError<E>>
where
    P: HttpAttemptPermit,
    F: Future<Output = Result<reqwest::Response, E>>,
{
    fetch_traced(
        request,
        send,
        headers_timeout,
        idle_timeout,
        Some(max_body),
        on_chunk,
    )
    .await
}

/// Fetch a request with separate timeouts for headers and inactivity between body chunks.
pub async fn fetch(
    builder: reqwest::RequestBuilder,
    headers_timeout: Duration,
    idle_timeout: Duration,
) -> Result<FetchedResponse, FetchError<reqwest::Error>> {
    let (client, request) = builder.build_split();
    fetch_traced(
        request.map_err(FetchError::Send)?,
        |request| client.execute(request),
        headers_timeout,
        idle_timeout,
        None,
        |_| {},
    )
    .await
}

/// Trace one dispatch and its body read.
async fn fetch_traced<E, F: Future<Output = Result<reqwest::Response, E>>>(
    request: reqwest::Request,
    send: impl FnOnce(reqwest::Request) -> F,
    headers_timeout: Duration,
    idle_timeout: Duration,
    max_body: Option<usize>,
    on_chunk: impl FnMut(usize),
) -> Result<FetchedResponse, FetchError<E>> {
    let mut trace = crate::Trace::start(&request);
    let result = async {
        let response = match with_timeout(headers_timeout, send(request)).await {
            Ok(Ok(response)) => response,
            Ok(Err(e)) => return Err(FetchError::Send(e)),
            Err(Elapsed) => return Err(FetchError::Headers),
        };

        if let Some(trace) = trace.as_ref() {
            trace.response(&response);
        }

        read_response(response, idle_timeout, max_body, on_chunk).await
    }
    .await;
    if let Some(trace) = trace.as_mut() {
        match &result {
            Ok(response) => trace.finish(response.body.len() as u64),
            Err(FetchError::Status(..)) => trace.finish(0), // headers arrived, body discarded by policy
            Err(FetchError::Headers | FetchError::Stalled) => trace.fail("Request timed out"),
            Err(FetchError::Send(_) | FetchError::Body(_)) => trace.fail("Network error"),
        }
    }
    result
}

async fn read_response<E>(
    response: reqwest::Response,
    idle_timeout: Duration,
    max_body: Option<usize>,
    mut on_chunk: impl FnMut(usize),
) -> Result<FetchedResponse, FetchError<E>> {
    if !response.status().is_success() {
        return Err(FetchError::Status(
            response.status(),
            response.headers().clone(),
        ));
    }
    let headers = response.headers().clone();
    let mut stream = Box::pin(response.bytes_stream());
    let mut body = Vec::new();
    loop {
        match with_timeout(idle_timeout, stream.next()).await {
            Ok(Some(Ok(chunk))) => {
                on_chunk(chunk.len());
                body.extend_from_slice(&chunk);
                if let Some(max_body) = max_body.filter(|max| body.len() >= *max) {
                    // the rest of the body is dropped with the stream
                    body.truncate(max_body);
                    return Ok(FetchedResponse { headers, body });
                }
            }
            Ok(Some(Err(e))) => return Err(FetchError::Body(e)),
            Ok(None) => return Ok(FetchedResponse { headers, body }),
            Err(Elapsed) => return Err(FetchError::Stalled),
        }
    }
}

/// A JSON response whose Network trace includes the body transfer.
pub struct TracedJsonResponse {
    response: reqwest::Response,
    trace: Option<crate::Trace>,
}

impl TracedJsonResponse {
    pub async fn send(builder: reqwest::RequestBuilder) -> Result<Self, reqwest::Error> {
        let (client, request) = builder.build_split();
        let request = request?;
        let mut trace = crate::Trace::start(&request);
        let response = client.execute(request).await;
        if let Some(trace) = &mut trace {
            match &response {
                Ok(response) => trace.response(response),
                Err(_) => trace.fail("Network error"),
            }
        }
        Ok(Self {
            response: response?,
            trace,
        })
    }

    pub fn url(&self) -> &reqwest::Url {
        self.response.url()
    }

    pub fn status(&self) -> reqwest::StatusCode {
        self.response.status()
    }

    pub fn headers(&self) -> &reqwest::header::HeaderMap {
        self.response.headers()
    }

    /// The caller deliberately stops at the HTTP status, without consuming the body.
    pub fn discard(self) -> reqwest::StatusCode {
        if let Some(mut trace) = self.trace {
            trace.finish(0);
        }
        self.response.status()
    }

    pub async fn json<T: serde::de::DeserializeOwned>(self) -> anyhow::Result<T> {
        Ok(serde_json::from_slice(&self.bytes().await?)?)
    }

    /// The whole body, for callers that parse it by status (an error envelope on failure).
    pub async fn bytes(self) -> anyhow::Result<bytes::Bytes> {
        let bytes = self.response.bytes().await;
        if let Some(mut trace) = self.trace {
            match &bytes {
                Ok(body) => trace.finish(body.len() as u64),
                Err(_) => trace.fail("Response body error"),
            }
        }
        Ok(bytes?)
    }
}

/// The first `max` bytes of a response body. The rest is left unread, so the server does not size
/// the allocation.
pub async fn body_prefix(
    response: reqwest::Response,
    max: usize,
) -> Result<Vec<u8>, reqwest::Error> {
    let mut stream = Box::pin(response.bytes_stream());
    let mut body = Vec::new();
    while body.len() < max {
        let Some(chunk) = stream.next().await else {
            break;
        };
        let chunk = chunk?;
        body.extend_from_slice(&chunk[..chunk.len().min(max - body.len())]);
    }
    Ok(body)
}

pub const MAX_RETRY_AFTER: Duration = Duration::from_secs(60);

/// Default maximum attempts for retried HTTP fetches (initial attempt plus retries).
pub const DEFAULT_RETRY_ATTEMPTS: u32 = 4;

/// Growing backoff before retrying a transient HTTP failure (`500ms * attempt`).
fn growing_retry_wait(attempt: u32) -> Duration {
    Duration::from_millis(500 * u64::from(attempt))
}

/// Whether a failed send broke an established request rather than failing to connect: a
/// connection reset or a protocol error before the response, which a new connection may not
/// meet. A host that cannot be reached, a request that could not be built, and a closed gate
/// are answered at once. A browser's fetch does not say whether it reached the host, so on the
/// web a failed send is never one.
pub fn send_broke(error: &reqwest::Error) -> bool {
    #[cfg(not(target_arch = "wasm32"))]
    {
        error.is_request() && !error.is_connect() && !error.is_timeout()
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = error;
        false
    }
}

/// Parse a delay in seconds or an HTTP date. Callers decide whether the delay fits their deadline.
pub fn parse_retry_after(value: &str, now: std::time::SystemTime) -> Option<Duration> {
    if !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()) {
        return Some(Duration::from_secs(value.parse().unwrap_or(u64::MAX)));
    }
    Some(
        httpdate::parse_http_date(value)
            .ok()?
            .duration_since(now)
            .unwrap_or_default(),
    )
}

fn server_retry_delay_at(
    status: reqwest::StatusCode,
    headers: &reqwest::header::HeaderMap,
    now: std::time::SystemTime,
) -> Option<Duration> {
    if !matches!(
        status,
        reqwest::StatusCode::TOO_MANY_REQUESTS | reqwest::StatusCode::SERVICE_UNAVAILABLE
    ) {
        return None;
    }
    let value = headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?;
    parse_retry_after(value, now)
}

/// Parse the `Retry-After` delay from a `429 Too Many Requests` or `503 Service Unavailable`
/// response relative to the current wall clock.
pub fn server_retry_delay(
    status: reqwest::StatusCode,
    headers: &reqwest::header::HeaderMap,
) -> Option<Duration> {
    let now = web_time::SystemTime::now()
        .duration_since(web_time::UNIX_EPOCH)
        .ok()?;
    server_retry_delay_at(status, headers, std::time::UNIX_EPOCH + now)
}

fn transient_retry_delay_at<'a, E>(
    attempt: u32,
    max_attempts: u32,
    retry_all_sends: bool,
    err: &'a FetchError<E>,
    as_reqwest: impl FnOnce(&'a E) -> Option<&'a reqwest::Error>,
    now: std::time::SystemTime,
) -> Option<Duration> {
    if attempt >= max_attempts {
        return None;
    }
    match err {
        FetchError::Status(status, headers) => server_retry_delay_at(*status, headers, now)
            .filter(|delay| *delay <= MAX_RETRY_AFTER)
            // A host that is briefly unavailable (a gateway error, a CDN that lost its
            // origin, or GitHub Pages' 503 under load) answers the same request a
            // moment later and says nothing usable about when: wait a little longer
            // each time, then ask.
            .or_else(|| {
                matches!(status.as_u16(), 502..=504 | 520..=524)
                    .then(|| growing_retry_wait(attempt))
            }),
        // A connection that broke mid-request (reset, refused stream, protocol error)
        // fails every download on it at once; a moment later a new one serves them.
        FetchError::Body(_) => Some(growing_retry_wait(attempt)),
        FetchError::Headers | FetchError::Stalled => Some(Duration::ZERO),
        FetchError::Send(e) => {
            if let Some(req_err) = as_reqwest(e) {
                if req_err.is_timeout() {
                    return Some(Duration::ZERO);
                }
                if send_broke(req_err) {
                    return Some(growing_retry_wait(attempt));
                }
            }
            retry_all_sends.then(|| growing_retry_wait(attempt))
        }
    }
}

fn transient_retry_delay<'a, E>(
    attempt: u32,
    max_attempts: u32,
    retry_all_sends: bool,
    err: &'a FetchError<E>,
    as_reqwest: impl FnOnce(&'a E) -> Option<&'a reqwest::Error>,
) -> Option<Duration> {
    let now = web_time::SystemTime::now()
        .duration_since(web_time::UNIX_EPOCH)
        .map_or(std::time::UNIX_EPOCH, |d| std::time::UNIX_EPOCH + d);
    transient_retry_delay_at(attempt, max_attempts, retry_all_sends, err, as_reqwest, now)
}

/// Run an HTTP fetch up to `max_attempts` times, retrying transient [`FetchError`]s with the
/// shared backoff policy (`Retry-After` on `429`/`503`, `502..=504` / `520..=524`, body errors,
/// broken established sends, and timeouts).
///
/// When `retry_all_sends` is `true` (for idempotent static-asset GETs on `wasm32`, where browser
/// `fetch()` does not distinguish connection drops from connect failures), any [`FetchError::Send`]
/// is retried with growing backoff (and timeouts still retry immediately).
pub async fn retry_fetch<S, T, E, MakeFut, SleepFut>(
    mut state: S,
    max_attempts: u32,
    retry_all_sends: bool,
    mut attempt_fn: impl FnMut(S, u32) -> MakeFut,
    mut as_reqwest: impl FnMut(&E) -> Option<&reqwest::Error>,
    mut on_retry: impl FnMut(u32, u32, &FetchError<E>, Duration),
    mut sleep: impl FnMut(Duration) -> SleepFut,
) -> Result<T, FetchError<E>>
where
    MakeFut: Future<Output = (S, Result<T, FetchError<E>>)>,
    SleepFut: Future<Output = ()>,
{
    let max = max_attempts.max(1);
    for attempt in 1..=max {
        let (next_state, result) = attempt_fn(state, attempt).await;
        state = next_state;
        let Err(err) = result else {
            return result;
        };
        if let Some(delay) =
            transient_retry_delay(attempt, max, retry_all_sends, &err, &mut as_reqwest)
        {
            on_retry(attempt, max, &err, delay);
            if !delay.is_zero() {
                sleep(delay).await;
            }
            continue;
        }
        return Err(err);
    }
    unreachable!()
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod admission_tests {
    use super::*;
    use std::{
        cell::Cell,
        io::{Read, Write},
        net::TcpListener,
        sync::mpsc,
        time::Duration,
    };

    struct Grant<'a>(&'a Cell<bool>);

    impl HttpAttemptPermit for Grant<'_> {}

    impl Drop for Grant<'_> {
        fn drop(&mut self) {
            self.0.set(true);
        }
    }

    fn unsent_request() -> reqwest::Request {
        reqwest::Request::new(reqwest::Method::GET, "http://localhost".parse().unwrap())
    }

    fn paused_body(status: &str) -> (reqwest::RequestBuilder, mpsc::Sender<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let request =
            reqwest::Client::new().get(format!("http://{}", listener.local_addr().unwrap()));
        let (finish, resume) = mpsc::channel();
        let headers = format!("HTTP/1.1 {status}\r\nContent-Length: 4\r\n\r\nb");
        std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut request = [0; 2048];
            let _ = socket.read(&mut request).unwrap();
            socket.write_all(headers.as_bytes()).unwrap();
            if resume.recv().is_ok() {
                let _ = socket.write_all(b"ody");
            }
        });
        (request, finish)
    }

    #[test]
    fn grant_is_held_through_body_read_and_released_on_cancellation() {
        async_std::task::block_on(async_compat::Compat::new(async {
            let limit = Duration::from_secs(5);
            for cancel in [false, true] {
                let released = Cell::new(false);
                let (request, finish) = paused_body("200 OK");
                let (client, request) = request.build_split();
                let (chunks, first_chunk) = async_std::channel::bounded(1);
                let mut fetch = Box::pin(fetch_with_permit(
                    Grant(&released),
                    request.unwrap(),
                    |req| client.execute(req),
                    limit,
                    limit,
                    |_| {
                        let _ = chunks.try_send(());
                    },
                ));
                let ready = select(Box::pin(first_chunk.recv()), &mut fetch).await;
                assert!(matches!(ready, Either::Left((Ok(()), _))));
                assert!(!released.get());
                if cancel {
                    drop(fetch);
                } else {
                    finish.send(()).unwrap();
                    assert_eq!(fetch.await.ok().unwrap().body, b"body");
                }
                assert!(released.get());
            }
        }));
    }

    #[test]
    fn cancellation_before_headers_drops_the_grant() {
        async_std::task::block_on(async {
            let released = Cell::new(false);
            let limit = Duration::from_secs(5);
            let mut waiting = Box::pin(fetch_with_permit(
                Grant(&released),
                unsent_request(),
                |_| std::future::pending::<Result<reqwest::Response, ()>>(),
                limit,
                limit,
                |_| {},
            ));
            assert!(futures_util::poll!(&mut waiting).is_pending());
            drop(waiting);
            assert!(released.get());
        });
    }

    #[test]
    fn failed_sends_and_stalled_bodies_return_their_grants() {
        async_std::task::block_on(async_compat::Compat::new(async {
            let released = Cell::new(false);
            let limit = Duration::from_secs(5);
            let error = fetch_with_permit(
                Grant(&released),
                unsent_request(),
                |_| async { Err::<reqwest::Response, _>(()) },
                limit,
                limit,
                |_| {},
            )
            .await;
            assert!(matches!(error, Err(FetchError::Send(()))));
            assert!(released.get());

            let headers = Duration::from_secs(5);
            let idle = Duration::from_millis(50);
            released.set(false);
            let result = fetch_with_permit(
                Grant(&released),
                unsent_request(),
                |_| std::future::pending::<Result<reqwest::Response, ()>>(),
                idle,
                idle,
                |_| {},
            )
            .await;
            assert!(matches!(result, Err(FetchError::Headers)));
            assert!(released.get());

            released.set(false);
            let (request, _finish) = paused_body("200 OK");
            let (client, request) = request.build_split();
            let result = fetch_with_permit(
                Grant(&released),
                request.unwrap(),
                |req| client.execute(req),
                headers,
                idle,
                |_| {},
            )
            .await;
            assert!(matches!(result, Err(FetchError::Stalled)));
            assert!(released.get());

            released.set(false);
            let (request, finish) = paused_body("200 OK");
            drop(finish);
            let (client, request) = request.build_split();
            let result = fetch_with_permit(
                Grant(&released),
                request.unwrap(),
                |req| client.execute(req),
                headers,
                headers,
                |_| {},
            )
            .await;
            assert!(matches!(result, Err(FetchError::Body(_))));
            assert!(released.get());
        }));
    }

    #[test]
    fn non_success_preserves_retry_after_header() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 1024];
            let _ = stream.read(&mut request).unwrap();
            stream.write_all(b"HTTP/1.1 429 Too Many Requests\r\nRetry-After: 5\r\nContent-Length: 0\r\n\r\n").unwrap();
        });
        let client = reqwest::Client::new();
        let request = client.get(format!("http://{address}")).build().unwrap();
        let error = async_std::task::block_on(async_compat::Compat::new(fetch_with_permit(
            Grant(&Cell::new(false)),
            request,
            |req| client.execute(req),
            Duration::from_secs(5),
            Duration::from_secs(5),
            |_| {},
        )));
        match error {
            Err(FetchError::Status(status, headers)) => {
                assert_eq!(status.as_u16(), 429);
                assert_eq!(headers.get("retry-after").unwrap(), "5");
            }
            _ => panic!("expected HTTP status and headers"),
        }
        server.join().unwrap();
    }

    #[test]
    fn body_prefix_keeps_a_short_body_and_cuts_a_long_one() {
        for (max, expected) in [(8, &b"body"[..]), (4, b"body"), (3, b"bod"), (0, b"")] {
            let (request, finish) = paused_body("400 Bad Request");
            finish.send(()).unwrap();
            let body = async_std::task::block_on(async_compat::Compat::new(async {
                body_prefix(request.send().await.unwrap(), max).await
            }));
            assert_eq!(body.unwrap(), expected);
        }
    }

    #[test]
    fn retry_after_obeys_server_delay_and_limit() {
        let now = std::time::UNIX_EPOCH + Duration::from_secs(1_000_000);
        let bounded_delay = |s, now| parse_retry_after(s, now).filter(|d| *d <= MAX_RETRY_AFTER);
        assert_eq!(bounded_delay("5", now), Some(Duration::from_secs(5)));
        assert_eq!(bounded_delay("61", now), None);
        assert_eq!(bounded_delay("invalid", now), None);
        assert_eq!(bounded_delay("Wed, 31 Dec 1969 23:59:59 -0000", now), None);
        assert_eq!(bounded_delay("Wed, 31 Dec 1969 23:59:59 GMT", now), None);
        assert_eq!(
            bounded_delay("Thu, 01 Jan 1970 00:00:00 GMT", now),
            Some(Duration::ZERO)
        );
        assert_eq!(
            bounded_delay("Mon, 12 Jan 1970 13:47:10 GMT", now),
            Some(Duration::from_secs(30))
        );
    }

    #[test]
    fn transient_retry_policy_matches_shared_gateway_and_timeout_rules() {
        let now = std::time::UNIX_EPOCH + Duration::from_secs(1_000_000);
        let empty = reqwest::header::HeaderMap::new();
        fn no_reqwest(_: &()) -> Option<&reqwest::Error> {
            None
        }

        for code in [
            reqwest::StatusCode::FORBIDDEN,
            reqwest::StatusCode::NOT_FOUND,
            reqwest::StatusCode::BAD_REQUEST,
            reqwest::StatusCode::INTERNAL_SERVER_ERROR,
            reqwest::StatusCode::NOT_IMPLEMENTED,
            reqwest::StatusCode::HTTP_VERSION_NOT_SUPPORTED,
        ] {
            let err: FetchError<()> = FetchError::Status(code, empty.clone());
            assert_eq!(
                transient_retry_delay_at(1, DEFAULT_RETRY_ATTEMPTS, false, &err, no_reqwest, now),
                None,
                "{code} must not retry"
            );
        }

        for code in [
            reqwest::StatusCode::BAD_GATEWAY,
            reqwest::StatusCode::SERVICE_UNAVAILABLE,
            reqwest::StatusCode::GATEWAY_TIMEOUT,
            reqwest::StatusCode::from_u16(520).unwrap(),
            reqwest::StatusCode::from_u16(524).unwrap(),
        ] {
            let err: FetchError<()> = FetchError::Status(code, empty.clone());
            assert_eq!(
                transient_retry_delay_at(1, DEFAULT_RETRY_ATTEMPTS, false, &err, no_reqwest, now),
                Some(Duration::from_millis(500)),
                "{code} should retry with growing wait"
            );
            assert_eq!(
                transient_retry_delay_at(2, DEFAULT_RETRY_ATTEMPTS, false, &err, no_reqwest, now),
                Some(Duration::from_millis(1000))
            );
            assert_eq!(
                transient_retry_delay_at(
                    DEFAULT_RETRY_ATTEMPTS,
                    DEFAULT_RETRY_ATTEMPTS,
                    false,
                    &err,
                    no_reqwest,
                    now
                ),
                None
            );
        }

        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(reqwest::header::RETRY_AFTER, "7".parse().unwrap());
        let err_503: FetchError<()> =
            FetchError::Status(reqwest::StatusCode::SERVICE_UNAVAILABLE, headers);
        assert_eq!(
            transient_retry_delay_at(1, DEFAULT_RETRY_ATTEMPTS, false, &err_503, no_reqwest, now),
            Some(Duration::from_secs(7))
        );

        let err_send: FetchError<()> = FetchError::Send(());
        assert_eq!(
            transient_retry_delay_at(1, DEFAULT_RETRY_ATTEMPTS, false, &err_send, no_reqwest, now),
            None
        );
        assert_eq!(
            transient_retry_delay_at(1, DEFAULT_RETRY_ATTEMPTS, true, &err_send, no_reqwest, now),
            Some(Duration::from_millis(500))
        );
        let err_headers: FetchError<()> = FetchError::Headers;
        assert_eq!(
            transient_retry_delay_at(
                1,
                DEFAULT_RETRY_ATTEMPTS,
                false,
                &err_headers,
                no_reqwest,
                now
            ),
            Some(Duration::ZERO)
        );
        let err_stalled: FetchError<()> = FetchError::Stalled;
        assert_eq!(
            transient_retry_delay_at(
                1,
                DEFAULT_RETRY_ATTEMPTS,
                false,
                &err_stalled,
                no_reqwest,
                now
            ),
            Some(Duration::ZERO)
        );
    }

    #[test]
    fn retry_fetch_retries_static_sends_and_stops_on_404() {
        async_std::task::block_on(async {
            let mut sleeps = Vec::new();
            let result: Result<&'static str, FetchError<()>> = retry_fetch(
                0u32,
                DEFAULT_RETRY_ATTEMPTS,
                true,
                |seen, attempt| async move {
                    let next = seen + 1;
                    if attempt < 3 {
                        (next, Err(FetchError::Send(())))
                    } else {
                        (next, Ok("ok"))
                    }
                },
                |_| None,
                |_, _, _, _| {},
                |delay| {
                    sleeps.push(delay);
                    async {}
                },
            )
            .await;
            assert_eq!(result.ok(), Some("ok"));
            assert_eq!(
                sleeps,
                vec![Duration::from_millis(500), Duration::from_millis(1000)]
            );

            let mut attempts = 0u32;
            let err: Result<(), FetchError<()>> = retry_fetch(
                (),
                DEFAULT_RETRY_ATTEMPTS,
                true,
                |(), _| {
                    attempts += 1;
                    async {
                        (
                            (),
                            Err(FetchError::Status(
                                reqwest::StatusCode::NOT_FOUND,
                                reqwest::header::HeaderMap::new(),
                            )),
                        )
                    }
                },
                |_| None,
                |_, _, _, _| {},
                |_| async {},
            )
            .await;
            assert!(matches!(
                err,
                Err(FetchError::Status(reqwest::StatusCode::NOT_FOUND, _))
            ));
            assert_eq!(attempts, 1);
        });
    }
}
