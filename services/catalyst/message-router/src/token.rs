//! The join token, asked of the gatekeeper on every connection: `POST
//! /internal/message-router/token/v1`, signed with `MESSAGE_ROUTER_KEY` (`shared::message_router`).
//! The gatekeeper answers the signaling URL, the token, the room and the identity it minted for
//! this replica; the router learns its own identity from the answer.

use std::time::Duration;

use crate::connection::{ConnectError, Stage};
use crate::shared::message_router::{
    self as contract, HEADER_NONCE, HEADER_SIGNATURE, HEADER_TIMESTAMP, TOKEN_PATH, TokenRequest,
    TokenResponse,
};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// The answer is a few hundred bytes; anything far larger is not the gatekeeper's.
const MAX_RESPONSE: usize = 16 * 1024;

pub struct TokenClient {
    client: reqwest::Client,
    url: url::Url,
    key: [u8; 32],
    replica: u16,
}

impl From<reqwest::Error> for ConnectError {
    fn from(error: reqwest::Error) -> Self {
        // Only transport reads go through reqwest. Complete JSON is decoded separately.
        let cause = if error.is_timeout() {
            "timeout"
        } else if error.is_dns() {
            "DNS"
        } else if error.is_connect() {
            "connection"
        } else if error.is_body() || error.is_decode() {
            "interrupted response"
        } else if error.is_request() {
            "request interrupted"
        } else {
            return Self::permanent(Stage::Request, "invalid request");
        };
        Self {
            stage: Stage::Request,
            cause,
            status: None,
            transient: true,
        }
    }
}

impl TokenClient {
    /// `url` is the gatekeeper's token route ([`check_url`]).
    pub fn new(url: url::Url, key: [u8; 32], replica: u16) -> anyhow::Result<Self> {
        let client = reqwest::Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| ConnectError::permanent(Stage::Setup, "HTTP client initialization"))?;
        Ok(Self {
            client,
            url,
            key,
            replica,
        })
    }

    pub async fn fetch(&self) -> Result<TokenResponse, ConnectError> {
        let body = serde_json::to_vec(&TokenRequest {
            replica: self.replica,
        })
        .map_err(|_| ConnectError::permanent(Stage::Setup, "request serialization"))?;
        let mut nonce = [0u8; 16];
        getrandom::fill(&mut nonce)
            .map_err(|_| ConnectError::permanent(Stage::Setup, "nonce generation"))?;
        let nonce = contract::nonce(nonce);
        let timestamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| ConnectError::permanent(Stage::Setup, "clock before Unix epoch"))?
            .as_secs()
            .to_string();
        let signature = contract::sign(&self.key, &timestamp, &nonce, &body);
        let mut response = self
            .client
            .post(self.url.clone())
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .header(HEADER_TIMESTAMP, timestamp)
            .header(HEADER_NONCE, nonce)
            .header(HEADER_SIGNATURE, signature)
            .body(body)
            .send()
            .await?;
        if response.status() != reqwest::StatusCode::OK {
            return Err(ConnectError::http(
                Stage::Request,
                "unexpected status",
                response.status(),
            ));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            if chunk.len() > MAX_RESPONSE - bytes.len() {
                return Err(ConnectError::permanent(
                    Stage::Validation,
                    "oversized response",
                ));
            }
            bytes.extend_from_slice(&chunk);
        }
        let answer: TokenResponse = serde_json::from_slice(&bytes)
            .map_err(|_| ConnectError::permanent(Stage::Validation, "invalid JSON"))?;
        if answer.token.is_empty() || answer.url.is_empty() || answer.identity.is_empty() {
            return Err(ConnectError::permanent(
                Stage::Validation,
                "empty token, URL or identity",
            ));
        }
        Ok(answer)
    }
}

/// The gatekeeper's token route: its exact path, HTTPS, or HTTP to a loopback or private-network
/// address (an API's private address beside the router), no credentials, query or fragment.
pub fn check_url(raw: &str) -> anyhow::Result<url::Url> {
    let url = url::Url::parse(raw.trim())
        .map_err(|e| anyhow::anyhow!("MESSAGE_ROUTER_TOKEN_URL is not a URL: {e}"))?;
    let private = match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback() || ip.is_private(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback() || ip.is_unique_local(),
        Some(url::Host::Domain(name)) => name == "localhost",
        None => false,
    };
    anyhow::ensure!(
        url.scheme() == "https" || (url.scheme() == "http" && private),
        "MESSAGE_ROUTER_TOKEN_URL must be https, or http to a loopback or private address"
    );
    anyhow::ensure!(
        url.path() == TOKEN_PATH
            && url.query().is_none()
            && url.fragment().is_none()
            && url.username().is_empty()
            && url.password().is_none(),
        "MESSAGE_ROUTER_TOKEN_URL must name {TOKEN_PATH} with no query, fragment or credentials"
    );
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_token_url_is_the_exact_route_over_https_or_a_private_http_address() {
        for good in [
            "https://node.example.org/internal/message-router/token/v1",
            "http://127.0.0.1:5210/internal/message-router/token/v1",
            "http://10.0.3.7:5210/internal/message-router/token/v1",
            "http://[::1]:5210/internal/message-router/token/v1",
            "http://localhost:5210/internal/message-router/token/v1",
        ] {
            assert!(check_url(good).is_ok(), "{good}");
        }
        for bad in [
            "http://node.example.org/internal/message-router/token/v1",
            "http://203.0.113.9/internal/message-router/token/v1",
            "https://node.example.org/internal/message-router/token",
            "https://node.example.org/internal/message-router/token/v1?x=1",
            "https://user:pw@node.example.org/internal/message-router/token/v1",
            "ftp://127.0.0.1/internal/message-router/token/v1",
            "not a url",
        ] {
            assert!(check_url(bad).is_err(), "{bad}");
        }
    }

    #[tokio::test]
    async fn only_interrupted_responses_are_transient() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let valid = serde_json::to_string(&TokenResponse {
                url: "ws://127.0.0.1:7880".into(),
                token: "jwt".into(),
                room: "private-messages".into(),
                identity: "router".into(),
            })
            .unwrap();
            let oversized = "x".repeat(MAX_RESPONSE + 1);
            for body in [
                None,
                Some("{"),
                Some(valid.as_str()),
                Some("invalid JSON"),
                Some(&oversized),
            ] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                while !request.ends_with(b"}") {
                    assert!(socket.read_buf(&mut request).await.unwrap() > 0);
                }
                if let Some(body) = body {
                    let len = if body == "{" { 100 } else { body.len() };
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {len}\r\nConnection: close\r\n\r\n{body}"
                    );
                    socket.write_all(response.as_bytes()).await.unwrap();
                }
            }
        });
        let url = check_url(&format!("http://{address}{TOKEN_PATH}")).unwrap();
        let client = TokenClient::new(url, [5; 32], 0).unwrap();
        for cause in ["request interrupted", "interrupted response"] {
            let error = client.fetch().await.unwrap_err();
            assert!(error.transient, "{error}");
            assert_eq!(
                (error.stage, error.cause, error.status),
                (Stage::Request, cause, None)
            );
        }
        assert_eq!(client.fetch().await.unwrap().identity, "router");
        for cause in ["invalid JSON", "oversized response"] {
            let error = client.fetch().await.unwrap_err();
            assert!(!error.transient);
            assert_eq!(
                (error.stage, error.cause, error.status),
                (Stage::Validation, cause, None)
            );
        }
        server.await.unwrap();
    }

    /// The client signs what the gatekeeper's contract verifies.
    #[tokio::test]
    async fn the_client_signs_a_replica_request_and_reads_the_answer() {
        use axum::http::HeaderMap;
        let key = [5u8; 32];
        let app = axum::Router::new().route(
            TOKEN_PATH,
            axum::routing::post(
                move |headers: HeaderMap, body: axum::body::Bytes| async move {
                    use axum::response::IntoResponse;
                    let header =
                        |name: &str| headers.get(name).unwrap().to_str().unwrap().to_owned();
                    if !contract::verify(
                        &key,
                        &header(HEADER_TIMESTAMP),
                        &header(HEADER_NONCE),
                        &body,
                        &header(HEADER_SIGNATURE),
                    ) {
                        return axum::http::StatusCode::UNAUTHORIZED.into_response();
                    }
                    let request: TokenRequest = serde_json::from_slice(&body).unwrap();
                    axum::Json(TokenResponse {
                        url: "ws://127.0.0.1:7880".into(),
                        token: "jwt".into(),
                        room: "private-messages".into(),
                        identity: contract::identity("message-router-dev", request.replica),
                    })
                    .into_response()
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let url = check_url(&format!("http://{address}{TOKEN_PATH}")).unwrap();
        let answer = TokenClient::new(url.clone(), key, 2)
            .unwrap()
            .fetch()
            .await
            .unwrap();
        assert_eq!(answer.identity, "message-router-dev-2");
        assert_eq!(answer.room, "private-messages");
        let denied = TokenClient::new(url, [6; 32], 0)
            .unwrap()
            .fetch()
            .await
            .unwrap_err();
        assert_eq!(denied.stage, Stage::Request);
        assert_eq!(denied.status, Some(reqwest::StatusCode::UNAUTHORIZED));
        assert!(!denied.transient);
    }
}
