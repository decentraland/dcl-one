//! `GET /denylist.json`: the wallets the explorer refuses to boot for
//! (`{"users": [{"wallet": ...}]}`). Mirrored from the config document into
//! `explore_api.denylist_users` (keyed lowercase, served as received) with the
//! `denylist_users_local` overlay, and held in memory for the route and the
//! `contains` check.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::sync::Arc;

use crate::shared::routing::get;
use anyhow::Context as _;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use parking_lot::RwLock;
use serde::de::{SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use sqlx::PgPool;

use super::{Shared, mirror};
use crate::jobs::JobContext;

pub const MIRROR: &str = "denylist";
const BODY_CAP: usize = 4 << 20;
#[derive(Debug, Clone, Default, Serialize)]
pub struct Denylist {
    pub users: Vec<UserEntry>,
}

#[derive(Debug, Clone, Serialize)]
pub struct UserEntry {
    pub wallet: String,
}

impl<'de> Deserialize<'de> for Denylist {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        #[derive(Deserialize)]
        struct Raw {
            #[serde(default, deserialize_with = "de_users")]
            users: Vec<UserEntry>,
        }
        let raw = Raw::deserialize(deserializer)?;
        Ok(Denylist { users: raw.users })
    }
}

/// `users` as wallet strings or `{wallet}` objects, both shapes upstream has used.
fn de_users<'de, D>(deserializer: D) -> Result<Vec<UserEntry>, D::Error>
where
    D: Deserializer<'de>,
{
    struct UsersVisitor;
    impl<'de> Visitor<'de> for UsersVisitor {
        type Value = Vec<UserEntry>;
        fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
            f.write_str("an array of wallet strings or {wallet} objects")
        }
        fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
        where
            A: SeqAccess<'de>,
        {
            #[derive(Deserialize)]
            #[serde(untagged)]
            enum Elem {
                Str(String),
                Obj { wallet: String },
            }
            let mut out = Vec::new();
            while let Some(elem) = seq.next_element::<Elem>()? {
                match elem {
                    Elem::Str(wallet) | Elem::Obj { wallet } => out.push(UserEntry { wallet }),
                }
            }
            Ok(out)
        }
    }
    deserializer.deserialize_seq(UsersVisitor)
}

pub fn normalize_wallet(w: &str) -> String {
    w.trim().to_lowercase()
}

struct Served {
    list: Arc<Denylist>,
    wallets: HashSet<String>,
    local: HashMap<String, bool>,
}

/// The served list, its normalized set and the operator's entries, rebuilt from the database after
/// every pass or overlay change and periodically on every serving replica.
pub struct Snapshot {
    inner: RwLock<Arc<Served>>,
    reload: tokio::sync::Mutex<Option<i64>>,
}

impl Default for Snapshot {
    fn default() -> Self {
        Self {
            reload: tokio::sync::Mutex::new(None),
            inner: RwLock::new(Arc::new(Served {
                list: Arc::new(Denylist::default()),
                wallets: HashSet::new(),
                local: HashMap::new(),
            })),
        }
    }
}

impl Snapshot {
    pub fn list(&self) -> Arc<Denylist> {
        self.inner.read().list.clone()
    }

    pub fn contains(&self, wallet: &str) -> bool {
        self.inner
            .read()
            .wallets
            .contains(&normalize_wallet(wallet))
    }

    /// Whether the operator added `wallet` or took it off; `None` without a local entry.
    pub fn local(&self, wallet: &str) -> Option<bool> {
        self.inner
            .read()
            .local
            .get(&normalize_wallet(wallet))
            .copied()
    }

    pub(super) async fn has_revision(&self, observed: i64) -> bool {
        *self.reload.lock().await == Some(observed)
    }

    /// Mirror rows plus local additions, minus local removals; a wallet both
    /// mirrored and locally added keeps the upstream's casing.
    pub async fn reload(&self, pool: &PgPool) -> sqlx::Result<()> {
        // A periodic read started before an admin write must not finish after
        // that write's own reload and replace its newer snapshot.
        let mut installed = self.reload.lock().await;
        let revision = crate::shared::cache::projection_revision(pool, "explorer-denylist").await?;
        if *installed == Some(revision) {
            return Ok(());
        }
        let rows: Vec<(String, String, Option<bool>)> = sqlx::query_as(
            "SELECT wallet, COALESCE(u.wallet_raw, wallet), l.present
             FROM explore_api.denylist_users u
             FULL JOIN explore_api.denylist_users_local l USING (wallet)
             ORDER BY wallet",
        )
        .fetch_all(pool)
        .await?;
        let mut served = Served {
            list: Arc::default(),
            wallets: HashSet::new(),
            local: HashMap::new(),
        };
        let mut users = Vec::with_capacity(rows.len());
        for (wallet, raw, present) in rows {
            if let Some(present) = present {
                served.local.insert(wallet.clone(), present);
            }
            if present.unwrap_or(true) {
                users.push(UserEntry { wallet: raw });
                served.wallets.insert(wallet);
            }
        }
        served.list = Arc::new(Denylist { users });
        *self.inner.write() = Arc::new(served);
        *installed = Some(revision);
        Ok(())
    }
}

/// An authority check at the statement's committed snapshot, including overrides.
pub async fn contains_authoritative(pool: &PgPool, wallet: &str) -> sqlx::Result<bool> {
    sqlx::query_scalar(
        "SELECT COALESCE(
            (SELECT present FROM explore_api.denylist_users_local WHERE wallet = $1),
            EXISTS (SELECT 1 FROM explore_api.denylist_users WHERE wallet = $1))",
    )
    .bind(normalize_wallet(wallet))
    .fetch_one(pool)
    .await
}

/// What [`set_local`] did to the operator's entry of a wallet.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LocalEntry {
    Added,
    Undone,
    Exempted,
}

/// Adds `wallet` (`present`) or takes it off. Taking off a wallet only the operator added undoes
/// that entry; any other is exempted, on the mirrored list and on the one comms fetches.
pub async fn set_local(pool: &PgPool, wallet: &str, present: bool) -> sqlx::Result<LocalEntry> {
    let undone: bool = sqlx::query_scalar(
        "WITH undone AS (
             DELETE FROM explore_api.denylist_users_local l
             WHERE l.wallet = $1 AND l.present AND NOT $2
               AND NOT EXISTS (SELECT FROM explore_api.denylist_users u WHERE u.wallet = $1)
             RETURNING l.wallet),
         stored AS (
             INSERT INTO explore_api.denylist_users_local (wallet, present)
             SELECT $1, $2 WHERE NOT EXISTS (SELECT FROM undone)
             ON CONFLICT (wallet) DO UPDATE
             SET present = EXCLUDED.present, updated_at = timezone('UTC', now()))
         SELECT EXISTS (SELECT FROM undone)",
    )
    .bind(normalize_wallet(wallet))
    .bind(present)
    .fetch_one(pool)
    .await?;
    crate::jobs::hint(pool, "explorer-denylist-reload");
    Ok(match (present, undone) {
        (true, _) => LocalEntry::Added,
        (false, true) => LocalEntry::Undone,
        (false, false) => LocalEntry::Exempted,
    })
}

pub async fn clear_local(pool: &PgPool, wallet: &str) -> sqlx::Result<()> {
    sqlx::query("DELETE FROM explore_api.denylist_users_local WHERE wallet = $1")
        .bind(normalize_wallet(wallet))
        .execute(pool)
        .await?;
    crate::jobs::hint(pool, "explorer-denylist-reload");
    Ok(())
}

/// The mirror becomes exactly `users`, in one transaction.
pub async fn replace(pool: &PgPool, users: &[UserEntry]) -> anyhow::Result<()> {
    replace_fenced(pool, users, None).await
}

/// [`replace`], committed only while `fence` is the lease's latest claim: a
/// list read before another process took the lease cannot replace that
/// process's newer one and drop a wallet it just added.
pub async fn replace_fenced(
    pool: &PgPool,
    users: &[UserEntry],
    fence: Option<&crate::jobs::Fence>,
) -> anyhow::Result<()> {
    let mut seen = HashSet::with_capacity(users.len());
    let mut keys: Vec<String> = Vec::with_capacity(users.len());
    let mut raws: Vec<String> = Vec::with_capacity(users.len());
    for u in users {
        let key = normalize_wallet(&u.wallet);
        if key.is_empty() || !seen.insert(key.clone()) {
            continue;
        }
        keys.push(key);
        raws.push(u.wallet.trim().to_string());
    }
    let mut tx = pool.begin().await?;
    // The anti-join avoids locking unchanged wallets. A concurrent write
    // can still reach the conflict path, so check the spelling again there.
    let written = sqlx::query(
        "INSERT INTO explore_api.denylist_users AS d (wallet, wallet_raw)
         SELECT k, r FROM unnest($1::text[], $2::text[]) AS t(k, r)
         WHERE NOT EXISTS (SELECT FROM explore_api.denylist_users old
                           WHERE old.wallet = k AND old.wallet_raw = r)
         ON CONFLICT (wallet) DO UPDATE SET wallet_raw = EXCLUDED.wallet_raw
             WHERE d.wallet_raw IS DISTINCT FROM EXCLUDED.wallet_raw",
    )
    .bind(&keys)
    .bind(&raws)
    .execute(&mut *tx)
    .await?;
    let removed = sqlx::query(
        "DELETE FROM explore_api.denylist_users d
        WHERE NOT EXISTS (SELECT FROM unnest($1::text[]) AS t(k) WHERE t.k = d.wallet)",
    )
    .bind(&keys)
    .execute(&mut *tx)
    .await?;
    crate::mirror_state::check_fence(fence, &mut tx).await?;
    tx.commit().await?;
    if written.rows_affected() > 0 || removed.rows_affected() > 0 {
        crate::jobs::notify(pool, "explorer-denylist-reload").await;
    }
    Ok(())
}

pub async fn run_pass(state: &Shared, ctx: &JobContext) -> anyhow::Result<()> {
    mirror::run(&state.pool, MIRROR, ctx, || async {
        let url = state.settings.sources.denylist.as_str();
        let fetched = mirror::fetch(
            &state.http,
            &state.settings,
            reqwest::Method::GET,
            url,
            None,
            &[],
            BODY_CAP,
        )
        .await?;
        let doc: Denylist = serde_json::from_slice(&fetched.body)
            .with_context(|| format!("{}: body is not a denylist document", mirror::shown(url)))?;
        anyhow::ensure!(
            doc.users.iter().any(|u| !u.wallet.trim().is_empty()),
            "{}: upstream answered an empty denylist; refusing to prune the mirror",
            mirror::shown(url)
        );
        replace_fenced(&state.pool, &doc.users, ctx.fence())
            .await
            .context("replacing explore_api.denylist_users")?;
        state
            .denylist
            .reload(&state.pool)
            .await
            .context("reloading the denylist")?;
        Ok(mirror::PassOutcome {
            items: crate::casts::len_i64(doc.users.len()),
            cursor: fetched.etag,
        })
    })
    .await
}

pub fn routes() -> Router<Shared> {
    Router::new().route("/denylist.json", get(get_denylist))
}

async fn get_denylist(State(state): State<Shared>) -> Response {
    (StatusCode::OK, Json(state.denylist.list())).into_response()
}
