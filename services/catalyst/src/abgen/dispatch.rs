//! Dispatch is an operator choice. The queue and its acceptance, retry and
//! verification rules are shared by both transports.
use super::{Config, Outcome, lambda};
use crate::http::{HttpClientCfg, Outbound, SendError};
use anyhow::{Context, ensure};
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE, HeaderValue};
use std::time::Duration;

pub(super) enum Target {
    Lambda(lambda::FunctionArn),
    Http {
        url: String,
        authorization: HeaderValue,
    },
}

fn checked_url(value: &str, setting: &str) -> anyhow::Result<url::Url> {
    let url = url::Url::parse(value).with_context(|| format!("invalid {setting}"))?;
    let loopback = match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        _ => false,
    };
    ensure!(
        url.has_host()
            && (url.scheme() == "https" || (url.scheme() == "http" && loopback))
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "{setting} requires HTTPS or loopback HTTP without credentials, query or fragment"
    );
    Ok(url)
}

impl Target {
    pub(super) fn configured(config: &Config) -> anyhow::Result<Option<Self>> {
        let arn = Config::non_empty(&config.admin.abgen_lambda_function);
        let endpoint = Config::non_empty(&config.admin.abgen_worker_url);
        let token = Config::non_empty(&config.admin.abgen_worker_token);
        let Some(endpoint) = endpoint else {
            ensure!(
                token.is_none(),
                "ABGEN_WORKER_TOKEN requires ABGEN_WORKER_URL"
            );
            return arn
                .map(|value| {
                    lambda::FunctionArn::parse(&value)
                        .map(Self::Lambda)
                        .map_err(anyhow::Error::msg)
                })
                .transpose();
        };
        ensure!(
            arn.is_none(),
            "choose either ABGEN_WORKER_URL or ABGEN_LAMBDA_FUNCTION"
        );
        let url = checked_url(&endpoint, "ABGEN_WORKER_URL")?;
        if Config::non_empty(&config.node.public_url).is_some() {
            let origin = config.node.own_url();
            let base = checked_url(&origin, "PUBLIC_URL")?;
            ensure!(
                base.path() == "/",
                "self-hosted ABGen requires an origin without a path in PUBLIC_URL"
            );
        }
        let token = token.context("ABGEN_WORKER_URL requires ABGEN_WORKER_TOKEN")?;
        ensure!(
            (32..=256).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_graphic()),
            "ABGEN_WORKER_TOKEN requires 32 to 256 visible ASCII bytes"
        );
        let mut authorization = HeaderValue::from_str(&format!("Bearer {token}"))?;
        authorization.set_sensitive(true);
        Ok(Some(Self::Http {
            url: url.into(),
            authorization,
        }))
    }

    pub(super) fn connect(self) -> anyhow::Result<Invoker> {
        match self {
            Self::Lambda(function) => {
                let credentials =
                    lambda::CredentialSource::from_env(&|key| std::env::var(key).ok())?;
                let origin = function.origin();
                Ok(Invoker::Lambda(Box::new(lambda::Invoker::new(
                    function,
                    credentials,
                    origin,
                )?)))
            }
            Self::Http { url, authorization } => {
                // Only the configured endpoint gets this bearer. The default
                // policy follows no redirects, even within the same host.
                let client = Outbound::new(
                    HttpClientCfg::default().with_total_timeout(Duration::from_secs(15)),
                )?
                .allowing_configured_provider_hosts();
                Ok(Invoker::Http {
                    client,
                    url,
                    authorization,
                })
            }
        }
    }
}

pub(super) enum Invoker {
    Lambda(Box<lambda::Invoker>),
    Http {
        client: Outbound,
        url: String,
        authorization: HeaderValue,
    },
}

impl Invoker {
    pub(super) async fn invoke(&self, body: String) -> Outcome {
        match self {
            Self::Lambda(client) => client.invoke(body).await,
            Self::Http {
                client,
                url,
                authorization,
            } => {
                let answer = client
                    .post(url.as_str())
                    .header(CONTENT_TYPE, "application/json")
                    .header(AUTHORIZATION, authorization.clone())
                    .body(body)
                    .send()
                    .await;
                // Do not persist a provider's response body or headers in last_error.
                match answer {
                    Ok(response) => lambda::classify(response.status().as_u16(), None, ""),
                    Err(e) if matches!(e, SendError::Refused(_)) || e.is_connect() => {
                        Outcome::Retry("ABGen worker connection failed".into())
                    }
                    Err(_) => Outcome::Uncertain("ABGen worker response lost".into()),
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_worker_timeout_after_receipt_counts_as_uncertain() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/jobs", listener.local_addr().unwrap());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let app = axum::Router::new().route(
            "/jobs",
            axum::routing::post(move |body: String| async move {
                tx.send(body).unwrap();
                std::future::pending::<()>().await;
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client =
            Outbound::new(HttpClientCfg::default().with_total_timeout(Duration::from_secs(1)))
                .unwrap()
                .allowing_configured_provider_hosts();
        let sender = Invoker::Http {
            client,
            url,
            authorization: HeaderValue::from_static("Bearer example"),
        };
        assert!(matches!(
            sender.invoke("{}".into()).await,
            Outcome::Uncertain(_)
        ));
        assert_eq!(rx.try_recv().unwrap(), "{}");
        assert!(rx.try_recv().is_err());
        server.abort();
    }
}
