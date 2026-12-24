use axum::body::to_bytes;
use axum::http::Method;
use tower::ServiceExt;

use super::*;

#[tokio::test]
async fn ping_is_plain_text_even_without_a_bot() {
    let response = super::super::router(None)
        .oneshot(Request::builder().uri("/ping").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()[header::CONTENT_TYPE],
        "text/plain; charset=utf-8"
    );
    assert_eq!(
        response.headers()[header::X_CONTENT_TYPE_OPTIONS],
        "nosniff"
    );
    assert_eq!(to_bytes(response.into_body(), 8).await.unwrap(), "/ping");
}

#[tokio::test]
async fn drive_denies_invalid_and_unlisted_ids_before_fetching() {
    let app = super::super::router_with_drive(None, "xyz, abc", Some("https://cast.example.org"));
    for (suffix, status) in [
        ("", StatusCode::BAD_REQUEST),
        ("?fileId=", StatusCode::BAD_REQUEST),
        ("?fileId=abc%26other%3D1", StatusCode::BAD_REQUEST),
        ("?fileId=..%2Fprivate", StatusCode::BAD_REQUEST),
        ("?fileId=abc123_-", StatusCode::FORBIDDEN),
    ] {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/drive-video{suffix}"))
                    .header(header::ORIGIN, "https://other.example.org")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), status);
        assert_eq!(
            response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
            "https://cast.example.org"
        );
        assert_eq!(
            response.headers()[header::CACHE_CONTROL],
            "private, no-store"
        );
        assert!(
            response
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_CREDENTIALS)
                .is_none()
        );
        assert_eq!(
            response.headers()[header::ACCESS_CONTROL_EXPOSE_HEADERS],
            "Content-Range, Accept-Ranges, Content-Length"
        );
    }
}

#[tokio::test]
async fn preflight_reflects_range_and_applies_the_drive_origin() {
    let app = super::super::router_with_drive(None, "", Some("https://cast.example.org"));
    let response = app
        .oneshot(
            Request::builder()
                .method(Method::OPTIONS)
                .uri("/api/drive-video")
                .header(header::ORIGIN, "https://cast.example.org")
                .header(header::ACCESS_CONTROL_REQUEST_HEADERS, "range")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
        "https://cast.example.org"
    );
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_ALLOW_HEADERS],
        "range"
    );
}

#[tokio::test]
async fn an_allowed_file_still_requires_an_available_stream_slot() {
    let access = Access {
        presenter: None,
        allowed: HashSet::from(["abc_123-".to_owned()]),
        streams: Arc::new(Semaphore::new(0)),
        clients: ClientSlots::new(PER_SOURCE),
    };
    let response = video(
        State(Arc::new(access)),
        Request::builder()
            .uri("/api/drive-video?fileId=abc_123-")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
}

#[test]
fn only_single_forward_ranges_reach_drive() {
    let mut headers = HeaderMap::new();
    assert_eq!(byte_range(&headers), None);
    for value in ["bytes=0-1", "bytes=21-21"] {
        headers.insert(header::RANGE, HeaderValue::from_static(value));
        assert_eq!(byte_range(&headers).unwrap(), value);
    }
    for value in ["bytes=444-", "bytes=444-99999999"] {
        headers.insert(header::RANGE, HeaderValue::from_static(value));
        assert_eq!(byte_range(&headers).unwrap(), "bytes=444-8389051");
    }
    for value in [
        "bytes=3-1",
        "bytes=-42",
        "bytes=0-1,2-3",
        "bytes=+1-",
        "items=0-1",
        "bytes=18446744073709551616-",
    ] {
        headers.insert(header::RANGE, HeaderValue::from_static(value));
        assert_eq!(byte_range(&headers), None);
    }
    headers.insert(header::RANGE, HeaderValue::from_static("bytes=0-1"));
    headers.append(header::RANGE, HeaderValue::from_static("bytes=2-3"));
    assert_eq!(byte_range(&headers), None);
}

#[test]
fn redirects_stay_on_https_google_download_hosts() {
    for value in [
        "https://drive.usercontent.google.com/download",
        "https://doc-1.googleusercontent.com/file",
    ] {
        assert!(allowed_host(&Url::parse(value).unwrap()).is_some());
    }
    for value in [
        "http://drive.google.com",
        "https://drive.google.com:444",
        "https://user@drive.google.com/",
        "https://drive.google.com.example.org",
        "https://notgoogleusercontent.com",
        "https://127.0.0.1",
    ] {
        assert!(allowed_host(&Url::parse(value).unwrap()).is_none());
    }
}

#[tokio::test]
async fn partial_stream_keeps_only_video_headers_and_holds_the_permit_until_dropped() {
    let slots = Arc::new(Semaphore::new(1));
    let upstream = Response::builder()
        .status(StatusCode::PARTIAL_CONTENT)
        .header(header::CONTENT_TYPE, "video/mp4")
        .header(header::CONTENT_LENGTH, "3")
        .header(header::CONTENT_RANGE, "bytes 1-3/100")
        .header(header::SET_COOKIE, "dummy=1")
        .body("abc")
        .unwrap();
    let response = stream(
        upstream.into(),
        slots.clone().try_acquire_owned().unwrap(),
        true,
        || true,
    );
    assert_eq!(slots.available_permits(), 0);
    assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(response.headers()[header::CONTENT_RANGE], "bytes 1-3/100");
    assert_eq!(response.headers()[header::CONTENT_LENGTH], "3");
    assert_eq!(response.headers()[header::ACCEPT_RANGES], "bytes");
    assert_eq!(
        response.headers()[header::CONTENT_DISPOSITION],
        "attachment"
    );
    assert!(!response.headers().contains_key(header::SET_COOKIE));
    assert_eq!(to_bytes(response.into_body(), 3).await.unwrap(), "abc");
    assert_eq!(slots.available_permits(), 1);
}

#[test]
fn unavailable_and_non_video_responses_never_relay_the_drive_body() {
    for (status, expected) in [
        (403, StatusCode::NOT_FOUND),
        (404, StatusCode::NOT_FOUND),
        (416, StatusCode::RANGE_NOT_SATISFIABLE),
        (200, StatusCode::BAD_GATEWAY),
        (206, StatusCode::BAD_GATEWAY),
        (500, StatusCode::BAD_GATEWAY),
    ] {
        let upstream = Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, "text/html")
            .body("interstitial")
            .unwrap();
        let response = stream(upstream.into(), (), false, || true);
        assert_eq!(response.status(), expected);
    }
}

#[test]
fn a_source_cannot_take_every_stream_slot() {
    let access = Access {
        presenter: None,
        allowed: HashSet::new(),
        streams: Arc::new(Semaphore::new(MAX_STREAMS)),
        clients: ClientSlots::new(PER_SOURCE),
    };
    let mut headers = HeaderMap::new();
    headers.insert("x-real-ip", HeaderValue::from_static("2001:db8::1"));
    let leases: Vec<_> = (0..PER_SOURCE)
        .map(|_| access.reserve(&headers).unwrap())
        .collect();
    headers.insert("x-real-ip", HeaderValue::from_static("2001:db8::2"));
    assert!(access.reserve(&headers).is_none());
    headers.insert("x-real-ip", HeaderValue::from_static("192.0.2.1"));
    assert!(access.reserve(&headers).is_some());
    drop(leases);
    assert_eq!(access.streams.available_permits(), MAX_STREAMS);
}

#[test]
fn generic_downloads_and_oversized_range_responses_are_refused() {
    for (mime, size) in [
        ("application/octet-stream", 1),
        ("video/mp4", RANGE_WINDOW + 1),
    ] {
        let upstream = Response::builder()
            .header(header::CONTENT_TYPE, mime)
            .header(header::CONTENT_LENGTH, size)
            .body("x")
            .unwrap();
        assert_eq!(
            stream(upstream.into(), (), true, || true).status(),
            StatusCode::BAD_GATEWAY
        );
    }
}

#[tokio::test(start_paused = true)]
async fn revocation_and_idle_timeout_release_slots_without_body_polls() {
    use std::sync::atomic::{AtomicBool, Ordering};
    for revoke in [true, false] {
        let slots = Arc::new(Semaphore::new(1));
        let active = Arc::new(AtomicBool::new(true));
        let allowed = active.clone();
        let upstream = Response::builder()
            .header(header::CONTENT_TYPE, "video/mp4")
            .body(reqwest::Body::wrap_stream(futures::stream::pending::<
                Result<bytes::Bytes, std::io::Error>,
            >()))
            .unwrap();
        let response = stream(
            upstream.into(),
            slots.clone().try_acquire_owned().unwrap(),
            false,
            move || allowed.load(Ordering::Relaxed),
        );
        tokio::task::yield_now().await;
        if revoke {
            active.store(false, Ordering::Relaxed);
        }
        tokio::time::advance(if revoke {
            Duration::from_secs(2)
        } else {
            IDLE_TIMEOUT + Duration::from_secs(1)
        })
        .await;
        tokio::task::yield_now().await;
        assert_eq!(slots.available_permits(), 1);
        assert!(to_bytes(response.into_body(), 10).await.is_err());
    }
}

#[tokio::test]
async fn unsupported_ranges_are_rejected_before_reserving_an_upstream_slot() {
    let access = Arc::new(Access {
        presenter: None,
        allowed: HashSet::from(["video".to_owned()]),
        streams: Arc::new(Semaphore::new(0)),
        clients: ClientSlots::new(PER_SOURCE),
    });
    for values in [
        &["bytes=10-1"][..],
        &["bytes=-50"],
        &["bytes=1-3,6-8"],
        &["bytes=0-1", "bytes=2-3"],
        &["invalid"],
    ] {
        let mut request = Request::builder().uri("/api/drive-video?fileId=video");
        for &value in values {
            request = request.header(header::RANGE, value);
        }
        let response = video(State(access.clone()), request.body(Body::empty()).unwrap()).await;
        assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
    }
}
