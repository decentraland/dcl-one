//! Wallet deny list shared by comms admission surfaces: the fetched list with the node
//! operator's own entries over it.

use crate::auth::normalize_eth_address;
use crate::http::Outbound;
use crate::interfaces::DenyListEntries;
use anyhow::Context;
use serde::Deserialize;
use std::collections::HashSet;
use std::future::Future;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::sync::Mutex;
use tokio::time::Instant;
const DENY_LIST_TTL: Duration = Duration::from_secs(5 * 60);

#[derive(Deserialize)]
struct DenyListDoc {
    #[serde(default)]
    users: Option<Vec<DenyUser>>,
}

#[derive(Deserialize)]
struct DenyUser {
    #[serde(default)]
    wallet: Option<String>,
}

pub struct DenyList {
    url: Option<String>,
    http: Outbound,
    ttl: Duration,
    // A read clones the handle under the TTL lock. Wallet lookups share the
    // immutable set and a refresh replaces it atomically for future readers.
    cache: TtlCell<Arc<HashSet<String>>>,
    operator: OnceLock<Arc<dyn DenyListEntries>>,
}

impl DenyList {
    pub fn new(url: Option<String>, http: Outbound) -> Arc<Self> {
        Self::with_ttl(url, http, DENY_LIST_TTL)
    }

    pub fn with_ttl(url: Option<String>, http: Outbound, ttl: Duration) -> Arc<Self> {
        let url = url.filter(|u| !u.is_empty());
        Arc::new(Self {
            url,
            http,
            ttl,
            cache: TtlCell::new("archipelago-deny-list"),
            operator: OnceLock::new(),
        })
    }

    /// Puts the operator's entries over the fetched list; only the first call counts.
    pub fn attach_operator_entries(&self, entries: Arc<dyn DenyListEntries>) {
        let _ = self.operator.set(entries);
    }

    pub fn is_armed(&self) -> bool {
        self.url.is_some()
    }

    /// Whether this list reads `url` (unset and empty are the same).
    pub fn reads(&self, url: Option<&str>) -> bool {
        self.url.as_deref() == url.filter(|u| !u.is_empty())
    }

    /// Boxed so its awaiters don't re-prove the future `Send`.
    pub fn is_denied<'a>(&'a self, address: &'a str) -> futures::future::BoxFuture<'a, bool> {
        Box::pin(async move {
            let Some(normalized) = normalize_eth_address(address) else {
                return self.is_armed();
            };
            if let Some(denied) = self.operator.get().and_then(|list| list.entry(&normalized)) {
                return denied;
            }
            if !self.is_armed() {
                return false;
            }
            self.current()
                .await
                .is_some_and(|wallets| wallets.contains(&normalized))
        })
    }

    async fn current(&self) -> Option<Arc<HashSet<String>>> {
        self.cache
            .get_or_refresh_backoff(self.ttl, || async { self.fetch().await.map(Arc::new) })
            .await
    }

    async fn fetch(&self) -> anyhow::Result<HashSet<String>> {
        let url = self.url.as_deref().context("deny list url is unset")?;
        let resp = match self.http.get(url).send().await {
            Ok(r) => r,
            Err(_) => {
                tracing::warn!("deny list fetch failed, keeping last known list");
                anyhow::bail!("deny list fetch failed");
            }
        };
        if !resp.status().is_success() {
            tracing::warn!(status = %resp.status(), "deny list non-OK status, keeping last known list");
            anyhow::bail!("deny list non-OK status {}", resp.status());
        }
        let doc = match resp.json::<DenyListDoc>().await {
            Ok(d) => d,
            Err(e) => {
                tracing::warn!(error = %e, "deny list malformed body, keeping last known list");
                return Err(e).context("deny list malformed body");
            }
        };
        let Some(users) = doc.users else {
            tracing::warn!("deny list missing 'users' field, keeping last known list");
            anyhow::bail!("deny list missing 'users' field")
        };
        let has_entries = !users.is_empty();
        let wallets: HashSet<String> = users
            .into_iter()
            .filter_map(|u| u.wallet)
            .filter_map(|w| normalize_eth_address(&w))
            .collect();
        if has_entries && wallets.is_empty() {
            tracing::warn!("deny list names no wallet, keeping last known list");
            anyhow::bail!("deny list names no wallet")
        }
        Ok(wallets)
    }
}

struct Cached<T> {
    value: T,
    fetched_at: Instant,
}

struct Slot<T> {
    cached: Option<Cached<T>>,
    attempted_at: Option<Instant>,
}

/// One value with a TTL. A failed refresh serves the previous value rather than propagating the
/// error, so a flaky upstream degrades into staleness instead of an outage; the refresh runs under
/// the slot mutex, so concurrent callers coalesce onto one fetch.
pub struct TtlCell<T> {
    name: &'static str,
    slot: Mutex<Slot<T>>,
}

impl<T: Clone> TtlCell<T> {
    pub fn new(name: &'static str) -> Self {
        Self {
            name,
            slot: Mutex::new(Slot {
                cached: None,
                attempted_at: None,
            }),
        }
    }

    /// A failed fetch also starts the TTL clock, so an upstream that is down or refusing is
    /// retried once per `ttl` instead of on every call. Returns the freshest value available, or
    /// `None` while no fetch has ever succeeded.
    pub async fn get_or_refresh_backoff<F, Fut, E>(&self, ttl: Duration, fetch: F) -> Option<T>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, E>>,
        E: std::fmt::Display,
    {
        let mut slot = self.slot.lock().await;

        if let Some(cached) = slot.cached.as_ref()
            && cached.fetched_at.elapsed() < ttl
        {
            return Some(cached.value.clone());
        }
        if let Some(attempted_at) = slot.attempted_at
            && attempted_at.elapsed() < ttl
        {
            return slot.cached.as_ref().map(|c| c.value.clone());
        }

        slot.attempted_at = Some(Instant::now());
        match fetch().await {
            Ok(value) => {
                slot.cached = Some(Cached {
                    value: value.clone(),
                    fetched_at: Instant::now(),
                });
                Some(value)
            }
            Err(err) => {
                tracing::warn!(cache = self.name, %err, "refresh failed; backing off for the ttl");
                slot.cached.as_ref().map(|c| c.value.clone())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_logs::LogBuffer;

    fn http() -> Outbound {
        Outbound::for_tests().allowing_private_hosts()
    }

    #[tokio::test(flavor = "current_thread")]
    async fn deny_list_transport_logs_never_retain_the_configured_url() {
        const CANARY: &str = "archipelago-ban-private-material-canary";
        let base = format!("http://127.0.0.1:1/{CANARY}");
        let (logs, _capture) = LogBuffer::capture(tracing::Level::TRACE);

        let deny_list = DenyList::with_ttl(
            Some(format!("{base}/deny-list")),
            http(),
            Duration::from_secs(1),
        );
        assert!(deny_list.fetch().await.is_err());

        let logs = logs.text();
        assert!(logs.contains("deny list fetch failed, keeping last known list"));
        assert!(!logs.contains(CANARY), "configured URL survived in {logs}");
    }

    #[test]
    fn a_list_reads_its_own_url_and_unset_is_empty() {
        let armed = DenyList::new(Some("https://lists.example/deny".to_string()), http());
        assert!(armed.reads(Some("https://lists.example/deny")));
        assert!(!armed.reads(Some("https://lists.example/other")));
        assert!(!armed.reads(None));
        let disarmed = DenyList::new(Some(String::new()), http());
        assert!(disarmed.reads(None) && disarmed.reads(Some("")));
        assert!(!disarmed.reads(Some("https://lists.example/deny")));
    }

    #[tokio::test]
    async fn operator_entries_win_over_the_fetched_list_and_need_no_url() {
        struct Entries;
        impl DenyListEntries for Entries {
            fn entry(&self, wallet: &str) -> Option<bool> {
                match wallet {
                    "0x00000000000000000000000000000000000000aa" => Some(true),
                    "0x00000000000000000000000000000000000000bb" => Some(false),
                    _ => None,
                }
            }
        }
        let wallet = |end: &str| format!("0x00000000000000000000000000000000000000{end}");
        let app = axum::Router::new().route(
            "/deny",
            axum::routing::get({
                let users = serde_json::json!({"users":[
                    {"wallet":wallet("BB")},{"wallet":wallet("cc")}
                ]});
                async move || axum::Json(users)
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/deny", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let armed = DenyList::new(Some(url), http());
        assert!(armed.is_denied(&wallet("bb")).await);
        armed.attach_operator_entries(Arc::new(Entries));
        assert!(armed.is_denied(&wallet("AA")).await);
        assert!(!armed.is_denied(&wallet("bb")).await);
        assert!(armed.is_denied(&wallet("cc")).await);
        assert!(!armed.is_denied(&wallet("dd")).await);

        let unset = DenyList::new(None, http());
        unset.attach_operator_entries(Arc::new(Entries));
        assert!(unset.is_denied(&wallet("aa")).await);
        assert!(!unset.is_denied(&wallet("cc")).await);
        assert!(!unset.is_denied("not-an-address").await);
        server.abort();
    }

    /// A document whose list is missing, or names no wallet in its entries, is a
    /// failed fetch; an empty list is a list.
    #[tokio::test]
    async fn a_document_without_users_keeps_the_last_list() {
        let wallet = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
        let served = Arc::new(Mutex::new(serde_json::json!({"users":[{"wallet":wallet}]})));
        let document = served.clone();
        let app = axum::Router::new().route(
            "/deny",
            axum::routing::get(async move || axum::Json(document.lock().await.clone())),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/deny", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let deny = DenyList::with_ttl(Some(url), http(), Duration::ZERO);
        assert!(deny.is_denied(wallet).await);
        for unread in [
            serde_json::json!({"error":"unavailable"}),
            serde_json::json!({"users":[{"address":wallet},{"wallet":"not-an-address"}]}),
        ] {
            *served.lock().await = unread;
            assert!(deny.is_denied(wallet).await);
        }
        *served.lock().await = serde_json::json!({"users":[]});
        assert!(!deny.is_denied(wallet).await);
        server.abort();
    }

    #[tokio::test]
    async fn armed_deny_list_rejects_malformed_address_without_fetching() {
        let deny = DenyList::with_ttl(
            Some("http://127.0.0.1:9/denylist".to_string()),
            http(),
            Duration::from_secs(300),
        );
        assert!(deny.is_denied("not-an-address").await);
    }

    #[tokio::test]
    async fn wallet_lookups_share_the_same_cached_set_even_after_a_failed_refresh() {
        let deny = DenyList::new(Some("https://lists.example/deny".into()), http());
        let wallet = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
        let cached = Arc::new(HashSet::from([wallet.to_owned()]));
        deny.cache
            .get_or_refresh_backoff(deny.ttl, || async { Ok::<_, &str>(cached.clone()) })
            .await
            .unwrap();

        assert!(Arc::ptr_eq(&cached, &deny.current().await.unwrap()));
        assert!(deny.is_denied(wallet).await);
        assert!(
            !deny
                .is_denied("0x1111111111111111111111111111111111111111")
                .await
        );
        let stale = deny
            .cache
            .get_or_refresh_backoff(Duration::ZERO, || async { Err("unavailable") })
            .await
            .unwrap();
        assert!(Arc::ptr_eq(&cached, &stale));
        assert!(deny.is_denied(wallet).await);
    }

    #[tokio::test]
    async fn a_failed_deny_list_fetch_backs_off_for_the_ttl_and_keeps_the_last_list() {
        let cell: TtlCell<u32> = TtlCell::new("t");
        let fetches = std::sync::atomic::AtomicUsize::new(0);
        let fetch = |ok: Result<u32, &'static str>| {
            fetches.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async move { ok }
        };
        assert_eq!(
            cell.get_or_refresh_backoff(Duration::from_secs(60), || fetch(Ok(1)))
                .await,
            Some(1)
        );
        assert_eq!(
            cell.get_or_refresh_backoff(Duration::from_secs(60), || fetch(Ok(2)))
                .await,
            Some(1)
        );
        assert_eq!(
            cell.get_or_refresh_backoff(Duration::ZERO, || fetch(Err("down")))
                .await,
            Some(1)
        );
        assert_eq!(fetches.load(std::sync::atomic::Ordering::SeqCst), 2);
        let empty: TtlCell<u32> = TtlCell::new("e");
        assert_eq!(
            empty
                .get_or_refresh_backoff(Duration::from_secs(60), || fetch(Err("down")))
                .await,
            None
        );
        assert_eq!(
            empty
                .get_or_refresh_backoff(Duration::from_secs(60), || fetch(Ok(3)))
                .await,
            None,
            "backing off"
        );
    }

    #[tokio::test]
    async fn disarmed_deny_list_allows_everyone() {
        let deny = DenyList::new(None, http());
        assert!(!deny.is_armed());
        assert!(!deny.is_denied("0xdeadbeef").await);
    }
}
