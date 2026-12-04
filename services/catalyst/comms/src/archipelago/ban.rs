//! Platform bans for connector admission. External wallet lists live in crate::deny_list.

use std::collections::HashSet;
use std::sync::Arc;

use crate::gatekeeper::moderation::{BanStatus, admission_ban};
use crate::interfaces::AccessPolicy;
use crate::shared::identity::Address;

const BAN_CHECK_CHUNK_SIZE: usize = 1_000;

pub fn encode_uri_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        let keep = b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if keep {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(hex_upper(b >> 4));
            out.push(hex_upper(b & 0x0f));
        }
    }
    out
}

fn hex_upper(nibble: u8) -> char {
    match nibble {
        0..=9 => (b'0' + nibble) as char,
        _ => (b'A' + (nibble - 10)) as char,
    }
}

/// The platform ban check, always backed by the access policy.
pub struct BanChecker {
    policy: Arc<dyn AccessPolicy>,
    bans: Arc<dyn BanStatus>,
}

impl BanChecker {
    pub fn new(policy: Arc<dyn AccessPolicy>, bans: Arc<dyn BanStatus>) -> Arc<Self> {
        Arc::new(Self { policy, bans })
    }

    /// Reads the store on every call, so a ban issued on any replica refuses the next handshake.
    pub async fn is_banned(&self, address: &str) -> bool {
        Self::lookup(self.policy.as_ref(), self.bans.as_ref(), address)
            .await
            .unwrap_or(false)
    }

    /// Batch equivalent of [`Self::is_banned`], chunked to keep SQL parameter lists bounded while
    /// preserving fail-open behavior on store faults.
    pub async fn banned_wallets(&self, addresses: &[String]) -> HashSet<String> {
        let mut parsed = Vec::with_capacity(addresses.len());
        let mut seen = HashSet::with_capacity(addresses.len());
        let mut unique = Vec::with_capacity(addresses.len());
        for raw in addresses {
            if let Ok(addr) = Address::parse(raw) {
                if seen.insert(addr.clone()) {
                    unique.push(addr.clone());
                }
                parsed.push((raw.as_str(), addr));
            }
        }
        if unique.is_empty() {
            return HashSet::new();
        }

        let mut banned = HashSet::new();
        let now = chrono::Utc::now().naive_utc();
        for chunk in unique.chunks(BAN_CHECK_CHUNK_SIZE) {
            let blocked = match self.policy.blocked_wallets(chunk).await {
                Ok(blocked) => blocked,
                Err(error) => {
                    tracing::warn!(
                        count = chunk.len(),
                        %error,
                        "blocked wallet check failed, allowing connections"
                    );
                    HashSet::new()
                }
            };
            let remaining: Vec<Address>;
            let to_check: &[Address] = if blocked.is_empty() {
                chunk
            } else {
                remaining = chunk
                    .iter()
                    .filter(|addr| !blocked.contains(*addr))
                    .cloned()
                    .collect();
                banned.extend(blocked);
                &remaining
            };
            if !to_check.is_empty() {
                match self.bans.banned_wallets(to_check, now).await {
                    Ok(chunk_banned) => banned.extend(chunk_banned),
                    Err(error) => {
                        tracing::warn!(
                            count = to_check.len(),
                            %error,
                            "ban check failed, allowing connections"
                        );
                    }
                }
            }
        }

        parsed
            .into_iter()
            .filter_map(|(raw, addr)| banned.contains(&addr).then(|| raw.to_string()))
            .collect()
    }

    /// A malformed address is never banned (it cannot hold a ban row); a store fault fails open
    /// exactly as the old HTTP hop did, logged.
    async fn lookup(
        policy: &dyn AccessPolicy,
        bans: &dyn BanStatus,
        address: &str,
    ) -> Result<bool, ()> {
        let Ok(address) = Address::parse(address) else {
            return Ok(false);
        };
        match admission_ban(
            policy,
            bans,
            &address,
            None,
            None,
            chrono::Utc::now().naive_utc(),
        )
        .await
        {
            Ok(ban) => Ok(ban.is_some()),
            Err(error) => {
                tracing::warn!(address = %address.as_str(), %error, "ban check failed, allowing connection");
                Err(())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gatekeeper::moderation::test_support::StubBanStatus;
    use crate::interfaces::test_support::StubPolicy;
    use crate::shared::identity::AuthorityNotEstablished;
    #[test]
    fn encode_uri_component_matches_js_for_special_chars() {
        assert_eq!(
            encode_uri_component("user/with?special#chars"),
            "user%2Fwith%3Fspecial%23chars"
        );
    }

    #[test]
    fn encode_uri_component_leaves_hex_addresses_untouched() {
        let addr = "0xAbC0123456789def";
        assert_eq!(encode_uri_component(addr), addr);
    }

    #[test]
    fn encode_uri_component_keeps_unreserved_marks() {
        assert_eq!(encode_uri_component("-_.!~*'()"), "-_.!~*'()");
    }

    #[test]
    fn encode_uri_component_escapes_space_and_utf8_bytes() {
        assert_eq!(encode_uri_component("a b"), "a%20b");
        assert_eq!(encode_uri_component("\u{E9}"), "%C3%A9");
    }

    #[tokio::test]
    async fn permissive_policy_allows() {
        let checker = BanChecker::new(
            Arc::new(StubPolicy::default()),
            Arc::new(StubBanStatus::default()),
        );
        assert!(
            !checker
                .is_banned("0x0000000000000000000000000000000000000abc")
                .await
        );
    }

    #[tokio::test]
    async fn required_policy_ban_is_enforced() {
        let checker = BanChecker::new(
            Arc::new(StubPolicy::default()),
            Arc::new(StubBanStatus(Ok(Some(crate::access::Ban::Platform)))),
        );
        let address = "0x0000000000000000000000000000000000000abc";
        assert!(checker.is_banned(address).await);
    }

    /// Answers "not banned" until `issued` is set, as the store does around a new ban.
    struct IssuedLater {
        issued: std::sync::atomic::AtomicBool,
    }
    #[async_trait::async_trait]
    impl BanStatus for IssuedLater {
        async fn ban(
            &self,
            _: &Address,
            _: Option<&crate::access::SceneBanKey>,
            _: Option<&str>,
            _: chrono::NaiveDateTime,
        ) -> Result<Option<crate::access::Ban>, AuthorityNotEstablished> {
            Ok(self
                .issued
                .load(std::sync::atomic::Ordering::SeqCst)
                .then_some(crate::access::Ban::Platform))
        }
    }
    #[tokio::test]
    async fn a_ban_issued_after_a_clean_check_refuses_the_next_check() {
        let bans = Arc::new(IssuedLater {
            issued: false.into(),
        });
        let checker = BanChecker::new(Arc::new(StubPolicy::default()), bans.clone());
        let address = "0x0000000000000000000000000000000000000abc";
        assert!(!checker.is_banned(address).await);
        bans.issued.store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(checker.is_banned(address).await);
    }

    struct FailingBans(std::sync::atomic::AtomicUsize);
    #[async_trait::async_trait]
    impl BanStatus for FailingBans {
        async fn ban(
            &self,
            _: &Address,
            _: Option<&crate::access::SceneBanKey>,
            _: Option<&str>,
            _: chrono::NaiveDateTime,
        ) -> Result<Option<crate::access::Ban>, AuthorityNotEstablished> {
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Err(AuthorityNotEstablished::store_unavailable(
                "social.user_bans",
                &sqlx::Error::PoolClosed,
            ))
        }
    }
    #[tokio::test]
    async fn raw_authority_failure_is_not_cached_as_an_allow() {
        let raw = Arc::new(FailingBans(std::sync::atomic::AtomicUsize::new(0)));
        let checker = BanChecker::new(Arc::new(StubPolicy::default()), raw.clone());
        let address = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        assert!(!checker.is_banned(address).await);
        assert!(!checker.is_banned(address).await);
        assert_eq!(raw.0.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn ban_lookup_fails_open_on_policy_error() {
        let bans = StubBanStatus(Err(AuthorityNotEstablished::UndeterminedStoreUnavailable {
            store: "social.user_bans",
            reason_for_operators: "down".into(),
        }));
        let bans = BanChecker::new(Arc::new(StubPolicy::default()), Arc::new(bans));
        assert!(
            !bans
                .is_banned("0x0000000000000000000000000000000000000abc")
                .await
        ); // the same answer the HTTP-era check gave on an unreachable gatekeeper
    }

    fn test_addr(i: usize) -> String {
        format!("0x{i:040x}")
    }

    struct RecordingPolicy {
        blocked: HashSet<Address>,
        fail_call: Option<usize>,
        calls: parking_lot::Mutex<Vec<usize>>,
    }

    #[async_trait::async_trait]
    impl AccessPolicy for RecordingPolicy {
        async fn access_type(
            &self,
            _: &crate::world_identity::WorldName,
        ) -> Result<Option<crate::access::AccessType>, AuthorityNotEstablished> {
            Ok(None)
        }
        async fn world_owner(
            &self,
            _: &crate::world_identity::WorldName,
        ) -> Result<Option<Address>, AuthorityNotEstablished> {
            Ok(None)
        }
        async fn land_document(
            &self,
            _: crate::world_identity::Parcel,
        ) -> Result<Option<Arc<Option<crate::access::LandOperators>>>, AuthorityNotEstablished>
        {
            Ok(None)
        }
        async fn can_access(
            &self,
            _: &crate::world_identity::WorldName,
            _: &Address,
            _: Option<&str>,
            _: Option<&crate::world_identity::SceneId>,
            _: Option<&str>,
            _: chrono::NaiveDateTime,
        ) -> Result<crate::access::Access, AuthorityNotEstablished> {
            Ok(crate::access::Access::Allowed(
                crate::access::AccessGrant::Unrestricted,
            ))
        }
        async fn is_blocked(&self, actor: &Address) -> Result<bool, AuthorityNotEstablished> {
            Ok(self.blocked.contains(actor))
        }
        async fn blocked_wallets(
            &self,
            wallets: &[Address],
        ) -> Result<HashSet<Address>, AuthorityNotEstablished> {
            let call_idx = {
                let mut calls = self.calls.lock();
                let idx = calls.len();
                calls.push(wallets.len());
                idx
            };
            if self.fail_call == Some(call_idx) {
                return Err(AuthorityNotEstablished::store_unavailable(
                    "worlds.blocked_wallets",
                    &sqlx::Error::PoolClosed,
                ));
            }
            Ok(wallets
                .iter()
                .filter(|w| self.blocked.contains(*w))
                .cloned()
                .collect())
        }
        async fn is_admin(
            &self,
            _: &crate::access::SceneRef<'_>,
            _: &Address,
        ) -> crate::PermissionDecision {
            crate::PermissionDecision::refused("stub")
        }
        async fn protected_addresses(
            &self,
            _: &crate::world_identity::WorldName,
            _: &crate::world_identity::ParcelSet,
        ) -> Result<std::collections::BTreeSet<Address>, AuthorityNotEstablished> {
            Ok(Default::default())
        }
        async fn world_grantees(
            &self,
            _: &crate::world_identity::WorldName,
            _: &crate::world_identity::ParcelSet,
        ) -> Result<std::collections::BTreeSet<Address>, AuthorityNotEstablished> {
            Ok(Default::default())
        }
    }

    struct RecordingBans {
        banned: HashSet<Address>,
        fail_call: Option<usize>,
        calls: parking_lot::Mutex<Vec<usize>>,
    }

    #[async_trait::async_trait]
    impl BanStatus for RecordingBans {
        async fn ban(
            &self,
            actor: &Address,
            _: Option<&crate::access::SceneBanKey>,
            _: Option<&str>,
            _: chrono::NaiveDateTime,
        ) -> Result<Option<crate::access::Ban>, AuthorityNotEstablished> {
            Ok(self
                .banned
                .contains(actor)
                .then_some(crate::access::Ban::Platform))
        }
        async fn banned_wallets(
            &self,
            wallets: &[Address],
            _: chrono::NaiveDateTime,
        ) -> Result<HashSet<Address>, AuthorityNotEstablished> {
            let call_idx = {
                let mut calls = self.calls.lock();
                let idx = calls.len();
                calls.push(wallets.len());
                idx
            };
            if self.fail_call == Some(call_idx) {
                return Err(AuthorityNotEstablished::store_unavailable(
                    "social.user_bans",
                    &sqlx::Error::PoolClosed,
                ));
            }
            Ok(wallets
                .iter()
                .filter(|w| self.banned.contains(*w))
                .cloned()
                .collect())
        }
    }

    #[tokio::test]
    async fn banned_wallets_batches_chunks_dedups_and_matches_is_banned() {
        let blocked_addr = Address::parse(&test_addr(5)).unwrap();
        let banned_first_chunk = Address::parse(&test_addr(999)).unwrap();
        let banned_last_chunk = Address::parse(&test_addr(2_499)).unwrap();
        let policy = Arc::new(RecordingPolicy {
            blocked: HashSet::from([blocked_addr.clone()]),
            fail_call: None,
            calls: parking_lot::Mutex::new(Vec::new()),
        });
        let bans = Arc::new(RecordingBans {
            banned: HashSet::from([banned_first_chunk.clone(), banned_last_chunk.clone()]),
            fail_call: None,
            calls: parking_lot::Mutex::new(Vec::new()),
        });
        let checker = BanChecker::new(policy.clone(), bans.clone());

        let mut input: Vec<String> = (0..2_500).map(test_addr).collect();
        let upper_blocked = test_addr(5).to_uppercase().replace("0X", "0x");
        input.push(upper_blocked.clone());
        input.push("not-an-address".to_string());

        let found = checker.banned_wallets(&input).await;
        assert_eq!(
            found,
            HashSet::from([
                test_addr(5),
                upper_blocked,
                test_addr(999),
                test_addr(2_499),
            ])
        );
        assert_eq!(*policy.calls.lock(), vec![1_000, 1_000, 500]);
        // Chunk 0 omits the already-blocked wallet before querying BanStatus.
        assert_eq!(*bans.calls.lock(), vec![999, 1_000, 500]);

        for sample in [
            test_addr(0),
            test_addr(5),
            test_addr(999),
            test_addr(2_499),
            "not-an-address".to_string(),
        ] {
            assert_eq!(found.contains(&sample), checker.is_banned(&sample).await);
        }
    }

    #[tokio::test]
    async fn banned_wallets_fails_open_per_chunk_like_is_banned() {
        let a = test_addr(1);
        let b = test_addr(1_001);
        let addr_a = Address::parse(&a).unwrap();
        let addr_b = Address::parse(&b).unwrap();

        // Store errors on either side fail open (empty set), matching is_banned.
        let failing_policy = BanChecker::new(
            Arc::new(StubPolicy {
                blocked: Err(AuthorityNotEstablished::store_unavailable(
                    "worlds.blocked_wallets",
                    &sqlx::Error::PoolClosed,
                )),
                ..Default::default()
            }),
            Arc::new(StubBanStatus::default()),
        );
        assert!(
            failing_policy
                .banned_wallets(std::slice::from_ref(&a))
                .await
                .is_empty()
        );
        assert!(!failing_policy.is_banned(&a).await);

        let failing_bans = BanChecker::new(
            Arc::new(StubPolicy::default()),
            Arc::new(StubBanStatus(Err(
                AuthorityNotEstablished::store_unavailable(
                    "social.user_bans",
                    &sqlx::Error::PoolClosed,
                ),
            ))),
        );
        assert!(
            failing_bans
                .banned_wallets(std::slice::from_ref(&a))
                .await
                .is_empty()
        );
        assert!(!failing_bans.is_banned(&a).await);

        // Operator block still wins when BanStatus fails, matching admission_ban precedence.
        let blocked_beats_ban_error = BanChecker::new(
            Arc::new(StubPolicy {
                blocked: Ok(true),
                ..Default::default()
            }),
            Arc::new(StubBanStatus(Err(
                AuthorityNotEstablished::store_unavailable(
                    "social.user_bans",
                    &sqlx::Error::PoolClosed,
                ),
            ))),
        );
        assert_eq!(
            blocked_beats_ban_error
                .banned_wallets(std::slice::from_ref(&a))
                .await,
            HashSet::from([a.clone()])
        );
        assert!(blocked_beats_ban_error.is_banned(&a).await);

        // A failure in chunk 0 fails open for chunk 0 without dropping chunk 1.
        let mut input: Vec<String> = (1..=1_001).map(test_addr).collect();
        let partial = BanChecker::new(
            Arc::new(RecordingPolicy {
                blocked: HashSet::new(),
                fail_call: None,
                calls: parking_lot::Mutex::new(Vec::new()),
            }),
            Arc::new(RecordingBans {
                banned: HashSet::from([addr_a, addr_b]),
                fail_call: Some(0),
                calls: parking_lot::Mutex::new(Vec::new()),
            }),
        );
        let found = partial.banned_wallets(&input).await;
        assert_eq!(found, HashSet::from([b]));
        input.clear();
        assert!(partial.banned_wallets(&input).await.is_empty());
    }
}
