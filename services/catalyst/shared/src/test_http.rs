//! The one `Router` request every domain's write-gate tests send: build a
//! method and a path, run it through [`tower::ServiceExt::oneshot`], read
//! the status and the body back as a string.

use axum::Router;
use axum::body::Body;
use axum::extract::Request;
use axum::http::StatusCode;
use tower::ServiceExt;

/// Sends `method path` to `app` and reads its status and body.
pub async fn call(app: &Router, method: &str, path: &str) -> (StatusCode, String) {
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let status = res.status();
    let body = axum::body::to_bytes(res.into_body(), 1 << 16)
        .await
        .unwrap();
    (status, String::from_utf8_lossy(&body).into_owned())
}

/// A local port that refuses connections and that no other test can be given,
/// as it could be if it were freed: the client end of an open connection. A
/// port that is only bound refuses on Linux and never answers on macOS.
pub struct ClosedPort {
    client: tokio::net::TcpStream,
    _server: tokio::net::TcpListener,
}

impl ClosedPort {
    /// Refuses connections until it is dropped.
    pub async fn take() -> Self {
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = tokio::net::TcpSocket::new_v4().unwrap();
        client.bind(([127, 0, 0, 1], 0).into()).unwrap();
        let client = client.connect(server.local_addr().unwrap()).await.unwrap();
        Self {
            client,
            _server: server,
        }
    }

    pub fn url(&self) -> String {
        format!("http://{}", self.client.local_addr().unwrap())
    }
}

#[cfg(test)]
mod tests {
    use super::ClosedPort;

    #[tokio::test]
    async fn a_closed_port_refuses_connections_and_stays_taken() {
        let closed = ClosedPort::take().await;
        let address = closed.client.local_addr().unwrap();
        let refused = tokio::net::TcpStream::connect(address).await.unwrap_err();
        assert_eq!(refused.kind(), std::io::ErrorKind::ConnectionRefused);
        let another = tokio::net::TcpSocket::new_v4().unwrap();
        let taken = another.bind(address).unwrap_err();
        assert_eq!(taken.kind(), std::io::ErrorKind::AddrInUse);
    }
}
