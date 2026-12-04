//! The curation committee's current members, as every committee decision
//! and `GET /v1/committee` answer them: the wallets the shop's published
//! committee index holds on the committee
//! ([`crate::chain_index::committee_index`], the `MemberSet` logs of
//! `shop.committee_event` folded at the block the `committee` cursor
//! published). It is read by SQL on the node's own database, at the cursor
//! bound to the Polygon chain [`crate::network`] pairs with `ETH_NETWORK`;
//! one bound to another chain can't tell.
//!
//! A write's decision takes only a read that started after it began, a
//! read-only one also a read that started up to [`crate::kept::READ_WINDOW`]
//! before it ([`crate::kept`]'s single-flight cache, [`Since`]): a wallet the
//! index stops holding loses its writes as soon as the index has published
//! the change, and its reads within the window. No caller holds a database
//! connection while it waits for the kept read; a write that decides again
//! inside its own transaction reads there instead ([`is_member_on`]).
//!
//! An index with no current publication, a read that fails or does not
//! answer within [`FETCH_TIMEOUT`], or more than
//! [`MAX_MEMBERS`] members can't tell: [`Committee::members`] and
//! [`Committee::is_member`] answer 503, never an empty committee, and
//! [`Committee::known_member`] answers false.

use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use sqlx::{PgConnection, PgExecutor, PgPool};

use crate::State;
use crate::chain_index::committee_index;
use crate::http::ApiError;
use crate::kept::{FETCH_TIMEOUT, Kept, Since};

/// The most members a read accepts.
pub const MAX_MEMBERS: usize = 1000;

/// One member as `GET /v1/committee` answers it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Member {
    pub id: String,
    pub address: String,
}

/// The current members, ordered by address.
pub type Members = Arc<Vec<Member>>;

/// The committee read and its single-flight cache.
pub struct Committee {
    kept: Kept<Members>,
}

impl Default for Committee {
    fn default() -> Self {
        Self {
            kept: Kept::new(Duration::ZERO),
        }
    }
}

impl Committee {
    /// The members as a read that started at or after `since` answered
    /// them; 503 when the index can't tell.
    pub async fn members(&self, state: &State, since: Since) -> Result<Members, ApiError> {
        self.kept
            .get_since(since, || {
                fetch(state.items.pool().clone(), state.settings.network.chain_id)
            })
            .await
            .ok_or_else(unavailable)
    }

    /// Whether `address` is a member; 503 when the index can't tell.
    pub async fn is_member(
        &self,
        state: &State,
        since: Since,
        address: &str,
    ) -> Result<bool, ApiError> {
        Ok(contains(&self.members(state, since).await?, address))
    }

    /// Whether the index shows `address` on the committee; false when it
    /// can't tell, for a view only the committee widens.
    pub async fn known_member(&self, state: &State, since: Since, address: &str) -> bool {
        self.members(state, since)
            .await
            .is_ok_and(|members| contains(&members, address))
    }
}

#[cfg(test)]
impl Committee {
    /// Ages the kept read past every read-only decision's window.
    pub(crate) fn outdate(&self) {
        self.kept.backdate(crate::kept::READ_WINDOW);
    }
}

/// Whether `address` is on the committee at the index's published fold,
/// read on `conn`: the decision a write makes again inside its own
/// transaction, which must never wait for a connection of its own. 503
/// when the index can't tell.
pub async fn is_member_on(
    conn: &mut PgConnection,
    chain_id: i64,
    address: &str,
) -> Result<bool, ApiError> {
    read_within(conn, chain_id)
        .await
        .map(|members| contains(&members, address))
        .ok_or_else(unavailable)
}

fn contains(members: &[Member], address: &str) -> bool {
    members
        .iter()
        .any(|m| m.address.eq_ignore_ascii_case(address))
}

fn unavailable() -> ApiError {
    ApiError::service_unavailable("The curation committee is not available. Try again later.")
}

async fn fetch(pool: PgPool, chain_id: i64) -> Option<Members> {
    read_within(&pool, chain_id).await.map(Arc::new)
}

/// The members the index holds, within [`FETCH_TIMEOUT`]; `None` when the
/// read fails or does not answer in time, so neither the pooled read nor
/// the one a write makes inside its transaction waits without end.
async fn read_within(db: impl PgExecutor<'_>, chain_id: i64) -> Option<Vec<Member>> {
    let error = match tokio::time::timeout(FETCH_TIMEOUT, read(db, chain_id)).await {
        Ok(Ok(members)) => return Some(members),
        Ok(Err(error)) => error,
        Err(_) => "timed out".to_string(),
    };
    tracing::warn!(error = %error, "builder committee read failed; committee decisions answer 503");
    None
}

async fn read(db: impl PgExecutor<'_>, chain_id: i64) -> Result<Vec<Member>, String> {
    let members = committee_index::members(db, chain_id)
        .await
        .map_err(|error| error.to_string())?
        .ok_or(
            "the committee index has no current publication; \
             run it on this database (MARKETPLACE_COMMITTEE_INDEX_ENABLED=true)",
        )?;
    if members.len() > MAX_MEMBERS {
        return Err(format!("committee longer than {MAX_MEMBERS} members"));
    }
    Ok(members
        .into_iter()
        .map(|address| Member {
            id: address.clone(),
            address,
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;
    use crate::tests::support::{
        COMMITTEE_CONTRACT, address, member_set, own_pool, publish_committee_index, request,
    };

    const MEMBER: &str = "0x00000000000000000000000000000000000000c2";
    const OTHER: &str = "0x00000000000000000000000000000000000000c3";
    const COMMITTEE_KEY: &str =
        "0x3333333333333333333333333333333333333333333333333333333333333333";

    async fn state_over(pool: sqlx::PgPool) -> crate::SharedState {
        crate::tests::support::state_over_with(pool, None, crate::Settings::default()).await
    }

    async fn get(state: &crate::SharedState, path: &str, key: Option<&str>) -> (u16, Value) {
        use tower::ServiceExt;
        let request = request(key, "GET", path).await;
        let response = crate::router(state.clone())
            .oneshot(request.body(axum::body::Body::empty()).unwrap())
            .await
            .unwrap();
        let status = response.status().as_u16();
        let body = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        (status, serde_json::from_slice(&body).unwrap())
    }

    fn listed(members: &[&str]) -> Value {
        Value::Array(
            members
                .iter()
                .map(|m| json!({ "id": m, "address": m }))
                .collect(),
        )
    }

    /// The committee is the wallets the index holds set at its published
    /// block: a `MemberSet` at or before the fold puts a wallet on it, a
    /// later unset takes it off, and an event past the fold is not published
    /// yet.
    #[tokio::test]
    async fn the_committee_is_what_the_index_published_at_its_fold() {
        let Some(pool) = own_pool(4).await else {
            return;
        };
        let mut conn = pool.acquire().await.unwrap();
        publish_committee_index(&mut conn, Some(&[MEMBER.into(), OTHER.into()])).await;
        let state = state_over(pool.clone()).await;
        assert_eq!(
            get(&state, "/v1/committee", None).await,
            (200, json!({ "ok": true, "data": listed(&[MEMBER, OTHER]) })),
            "both wallets were set at the fold"
        );

        member_set(&mut conn, 2, COMMITTEE_CONTRACT, OTHER, false).await;
        state.committee.outdate();
        assert_eq!(
            get(&state, "/v1/committee", None).await,
            (200, json!({ "ok": true, "data": listed(&[MEMBER]) })),
            "a later unset at the fold takes the wallet off"
        );

        member_set(&mut conn, 9, COMMITTEE_CONTRACT, OTHER, true).await;
        state.committee.outdate();
        assert_eq!(
            get(&state, "/v1/committee", None).await,
            (200, json!({ "ok": true, "data": listed(&[MEMBER]) })),
            "an event past the published block is not published yet"
        );
    }

    /// An index that can't tell answers 503, never an empty committee, on
    /// the committee route and on the committee-gated listings: no
    /// publication, one older than the index's bound, a quarantined or
    /// diverged walk, a walk of another chain, or a committee past the
    /// bound.
    #[tokio::test]
    async fn an_index_that_cannot_tell_answers_503() {
        let Some(pool) = own_pool(4).await else {
            return;
        };
        let mut conn = pool.acquire().await.unwrap();
        let member = address(COMMITTEE_KEY);
        let unavailable = json!({
            "ok": false,
            "data": {},
            "error": "The curation committee is not available. Try again later.",
        });

        let mut answers = Vec::new();
        for (name, cursor) in [
            ("no publication", None),
            (
                "a stale publication",
                Some(
                    "UPDATE shop.chain_cursor SET folded_at = timezone('UTC', now()) - interval '31 minutes' WHERE indexer = 'committee'",
                ),
            ),
            (
                "a quarantined walk",
                Some(
                    "UPDATE shop.chain_cursor SET quarantined_at = timezone('UTC', now()), quarantine_reason = 'another chain' WHERE indexer = 'committee'",
                ),
            ),
            (
                "a diverged walk",
                Some(
                    "UPDATE shop.chain_cursor SET diverged_at = timezone('UTC', now()) WHERE indexer = 'committee'",
                ),
            ),
            (
                "a partial history",
                Some(
                    "UPDATE shop.chain_cursor SET full_history = false WHERE indexer = 'committee'",
                ),
            ),
            (
                "another chain",
                Some("UPDATE shop.chain_cursor SET chain_id = 1 WHERE indexer = 'committee'"),
            ),
        ] {
            publish_committee_index(&mut conn, cursor.map(|_| vec![member.clone()]).as_deref())
                .await;
            if let Some(statement) = cursor {
                sqlx::query(statement).execute(&mut *conn).await.unwrap();
            }
            let state = state_over(pool.clone()).await;
            answers.push((
                name,
                get(&state, "/v1/committee", None).await,
                get(&state, "/v1/items", Some(COMMITTEE_KEY)).await.0,
            ));
        }
        assert_eq!(
            answers,
            [
                "no publication",
                "a stale publication",
                "a quarantined walk",
                "a diverged walk",
                "a partial history",
                "another chain",
            ]
            .map(|name| (name, (503, unavailable.clone()), 503)),
        );

        let many: Vec<String> = (0..=MAX_MEMBERS).map(|i| format!("0x{i:040x}")).collect();
        publish_committee_index(&mut conn, Some(&many[..MAX_MEMBERS])).await;
        let state = state_over(pool.clone()).await;
        let (status, body) = get(&state, "/v1/committee", None).await;
        assert_eq!(
            (status, body["data"].as_array().map(Vec::len)),
            (200, Some(MAX_MEMBERS)),
            "a committee at the bound is answered"
        );

        publish_committee_index(&mut conn, Some(&many)).await;
        let state = state_over(pool.clone()).await;
        assert_eq!(
            (
                get(&state, "/v1/committee", None).await,
                get(&state, "/v1/items", Some(COMMITTEE_KEY)).await.0
            ),
            ((503, unavailable.clone()), 503),
            "a committee past the bound can't tell"
        );
    }

    /// The read a write makes inside its own transaction is bound like the
    /// pooled one: a committee index that does not answer, here because
    /// another transaction holds its table, answers 503 at
    /// [`FETCH_TIMEOUT`] instead of holding the write's row locks until the
    /// lock goes (the pool's `idle_in_transaction_session_timeout`, 30 s,
    /// which is what an unbounded read waited for).
    #[tokio::test]
    async fn a_committee_read_that_never_answers_gives_up_at_the_bound() {
        let Some(pool) = own_pool(4).await else {
            return;
        };
        let mut conn = pool.acquire().await.unwrap();
        publish_committee_index(&mut conn, Some(&[MEMBER.into()])).await;
        let mut holder = pool.begin().await.unwrap();
        sqlx::query("LOCK TABLE shop.committee_event IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *holder)
            .await
            .unwrap();
        let refused = is_member_on(&mut conn, crate::network::POLYGON.chain_id, MEMBER)
            .await
            .map(|_| ())
            .unwrap_err();
        assert_eq!(refused.status(), 503);
        holder.rollback().await.unwrap();
    }
}
