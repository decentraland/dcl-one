//! Account clusters: the wallets whose verified explorer logins
//! (`logged-in`, `logged-in-cached` rows of `social.client_events`) share an
//! IP or an installation id within the client-event retention. A login that
//! joins an identifier already shared by more than [`CLUSTER_WALLETS`]
//! wallets counts on `explorer_account_cluster_logins_count` (by `kind`) and
//! is logged without the wallets; `GET /admin/clusters` lists a wallet's
//! identifiers and the wallets sharing each one for the operator.
//!
//! Nothing is flagged here. The IP and the installation id are the client's
//! own words, and the auth chain a row is keyed on can be replayed in a
//! forged event, so anyone holding a player's chain could tie that wallet to
//! a cluster of their choosing: a cluster is evidence for the operator, who
//! raises a flag through the credits admin (DATABASE.md, "Segment webhook
//! events workload": no wallet is flagged on `source = 'client'` rows alone).
//!
//! Every read is bounded: [`MAX_WALLETS`] wallets an identifier, each
//! found by one index seek past the last (a wallet's repeated logins from
//! one identifier cost a single seek, not a walk of its history),
//! [`MAX_IDENTIFIERS`] identifiers a wallet taken from its newest
//! [`MAX_LOGINS`] logins, each through a partial index over login rows
//! (`client_events_login_ip_idx`, `client_events_login_anonymous_idx`,
//! `client_events_login_address_idx`).

use axum::extract::rejection::QueryRejection;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use chrono::NaiveDateTime;
use serde::Deserialize;
use serde_json::json;
use sqlx::PgPool;

use super::store::ClientEventRow;
use super::{MAX_IDENTITY_BYTES, SharedState, refused, reply};
use crate::auth::is_eth_address;

/// More wallets than this behind one identifier is a cluster.
pub const CLUSTER_WALLETS: usize = 3;
/// The wallets listed for one identifier.
pub const MAX_WALLETS: usize = 50;
/// The identifiers listed for one wallet.
pub const MAX_IDENTIFIERS: usize = 20;
/// The newest logins of a wallet its identifiers are taken from.
pub const MAX_LOGINS: i64 = 500;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Ip,
    AnonymousId,
}

impl Kind {
    fn label(self) -> &'static str {
        match self {
            Self::Ip => "ip",
            Self::AnonymousId => "anonymous_id",
        }
    }

    /// The distinct wallets of the login rows naming `$1`, by address, at
    /// most `$2`: a skip scan of the kind's partial index, one seek past the
    /// previous wallet a step, so a wallet's repeated logins are never read
    /// twice and the work is at most `$2 + 1` seeks however long the history.
    pub(super) fn wallets_sql(self) -> &'static str {
        match self {
            Self::Ip => {
                "WITH RECURSIVE wallets(address) AS ( \
                   (SELECT address FROM social.client_events \
                    WHERE ip = $1 AND ip IS NOT NULL \
                    AND sub_type IN ('logged-in', 'logged-in-cached') \
                    ORDER BY address LIMIT 1) \
                   UNION ALL \
                   SELECT next.address FROM wallets CROSS JOIN LATERAL ( \
                     SELECT address FROM social.client_events \
                     WHERE ip = $1 AND ip IS NOT NULL \
                     AND sub_type IN ('logged-in', 'logged-in-cached') \
                     AND address > wallets.address \
                     ORDER BY address LIMIT 1) next) \
                 SELECT address FROM wallets LIMIT $2"
            }
            Self::AnonymousId => {
                "WITH RECURSIVE wallets(address) AS ( \
                   (SELECT address FROM social.client_events \
                    WHERE anonymous_id = $1 AND anonymous_id IS NOT NULL \
                    AND sub_type IN ('logged-in', 'logged-in-cached') \
                    ORDER BY address LIMIT 1) \
                   UNION ALL \
                   SELECT next.address FROM wallets CROSS JOIN LATERAL ( \
                     SELECT address FROM social.client_events \
                     WHERE anonymous_id = $1 AND anonymous_id IS NOT NULL \
                     AND sub_type IN ('logged-in', 'logged-in-cached') \
                     AND address > wallets.address \
                     ORDER BY address LIMIT 1) next) \
                 SELECT address FROM wallets LIMIT $2"
            }
        }
    }
}

/// The identifiers of a wallet's newest [`MAX_LOGINS`] logins, each with the
/// latest login that named it, newest first.
pub(super) const IDENTIFIERS: &str = "SELECT kind, value, max(created_at) AS last_seen FROM ( \
         SELECT ip, anonymous_id, created_at FROM social.client_events \
         WHERE address = $1 AND sub_type IN ('logged-in', 'logged-in-cached') \
         ORDER BY created_at DESC LIMIT $2) logins \
     CROSS JOIN LATERAL (VALUES ('ip', logins.ip), ('anonymous_id', logins.anonymous_id)) AS id(kind, value) \
     WHERE value IS NOT NULL \
     GROUP BY kind, value ORDER BY last_seen DESC, kind, value LIMIT $3";

/// The distinct wallets that logged in naming `value`, at most `limit`.
pub async fn wallets(
    pool: &PgPool,
    kind: Kind,
    value: &str,
    limit: usize,
) -> sqlx::Result<Vec<String>> {
    sqlx::query_scalar(kind.wallets_sql())
        .bind(value)
        .bind(i64::try_from(limit).unwrap_or(i64::MAX))
        .fetch_all(pool)
        .await
}

/// After a verified login row was stored: counts and logs each of its
/// identifiers shared by more than [`CLUSTER_WALLETS`] wallets. A failed
/// read is a warning; the event is already stored.
pub async fn observe_login(pool: &PgPool, row: &ClientEventRow) {
    let identifiers = [
        (Kind::Ip, row.ip.as_deref()),
        (Kind::AnonymousId, row.anonymous_id.as_deref()),
    ];
    for (kind, value) in identifiers {
        let Some(value) = value else { continue };
        match wallets(pool, kind, value, CLUSTER_WALLETS + 1).await {
            Ok(wallets) if wallets.len() > CLUSTER_WALLETS => {
                dcl_metrics::counter!("explorer_account_cluster_logins_count", "kind" => kind.label())
                    .increment(1);
                tracing::warn!(
                    kind = kind.label(),
                    key = row.key,
                    "explorer login joins an account cluster"
                );
            }
            Ok(_) => {}
            Err(error) => {
                tracing::warn!(%error, kind = kind.label(), "account cluster read failed");
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct ClusterQuery {
    address: Option<String>,
    ip: Option<String>,
    anonymous_id: Option<String>,
}

/// `GET /admin/clusters?address=` (or `?ip=`, `?anonymousId=`), bearer
/// `CATALYRST_SEGMENT_ADMIN_TOKEN`: the identifiers and the wallets sharing
/// each. Unset, the token refuses every request.
pub(super) async fn inspect(
    State(state): State<SharedState>,
    headers: HeaderMap,
    query: Result<Query<ClusterQuery>, QueryRejection>,
) -> Response {
    if !crate::auth::admin_bearer::matches(state.settings.admin_token.as_deref(), &headers) {
        return refused(StatusCode::UNAUTHORIZED, "Unauthorized");
    }
    let Ok(Query(query)) = query else {
        return refused(StatusCode::BAD_REQUEST, "Invalid query");
    };
    let identifiers = match (query.address, query.ip, query.anonymous_id) {
        (Some(address), None, None) => {
            let address = address.to_lowercase();
            if !is_eth_address(&address) {
                return refused(StatusCode::BAD_REQUEST, "Invalid address");
            }
            match identifiers_of(&state.pool, &address).await {
                Ok(found) => found,
                Err(error) => return failed(&error),
            }
        }
        (None, Some(ip), None) => vec![(Kind::Ip, ip, None)],
        (None, None, Some(id)) => vec![(Kind::AnonymousId, id, None)],
        _ => {
            return refused(
                StatusCode::BAD_REQUEST,
                "Give exactly one of address, ip, anonymousId",
            );
        }
    };
    let mut listed = Vec::with_capacity(identifiers.len());
    for (kind, value, last_seen) in identifiers {
        if value.is_empty() || value.len() > MAX_IDENTITY_BYTES {
            return refused(StatusCode::BAD_REQUEST, "Invalid identifier");
        }
        let mut wallets = match wallets(&state.pool, kind, &value, MAX_WALLETS + 1).await {
            Ok(wallets) => wallets,
            Err(error) => return failed(&error),
        };
        let truncated = wallets.len() > MAX_WALLETS;
        wallets.truncate(MAX_WALLETS);
        listed.push(json!({
            "kind": kind.label(),
            "value": value,
            "lastSeen": last_seen.map(|at| at.and_utc().to_rfc3339()),
            "cluster": wallets.len() > CLUSTER_WALLETS,
            "wallets": wallets,
            "truncated": truncated,
        }));
    }
    reply(
        StatusCode::OK,
        json!({ "ok": true, "clusterWallets": CLUSTER_WALLETS, "identifiers": listed }),
    )
}

async fn identifiers_of(
    pool: &PgPool,
    address: &str,
) -> sqlx::Result<Vec<(Kind, String, Option<NaiveDateTime>)>> {
    let rows: Vec<(String, String, NaiveDateTime)> = sqlx::query_as(IDENTIFIERS)
        .bind(address)
        .bind(MAX_LOGINS)
        .bind(i64::try_from(MAX_IDENTIFIERS).unwrap_or(i64::MAX))
        .fetch_all(pool)
        .await?;
    Ok(rows
        .into_iter()
        .map(|(kind, value, last_seen)| {
            let kind = if kind == "ip" {
                Kind::Ip
            } else {
                Kind::AnonymousId
            };
            (kind, value, Some(last_seen))
        })
        .collect())
}

fn failed(error: &sqlx::Error) -> Response {
    tracing::error!(%error, "account cluster inspection failed");
    refused(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error")
}
