//! A single paid grant decision for authenticated operators.
use chrono::NaiveDateTime;
use serde::Serialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::PgConnection;
use uuid::Uuid;

use super::State;
use super::admin_store::{GrantNotice, credits_granted_notification};
use crate::shared::{audit, feature_flags, identity::Address, js::is_js_whitespace, notifications};

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    Invalid,
    Unauthorized,
    TooLarge,
    Media,
    Disabled,
    Forbidden,
    Conflict,
    Exhausted,
    Unavailable,
}

impl From<sqlx::Error> for Refusal {
    fn from(error: sqlx::Error) -> Self {
        // Driver messages and database details can contain account data.
        tracing::warn!(
            class = database_failure(&error),
            "credit grant database error"
        );
        Self::Unavailable
    }
}

fn database_failure(error: &sqlx::Error) -> &'static str {
    match error {
        sqlx::Error::Database(db) => match db.code().as_deref() {
            Some("55P03") => "lock_timeout",
            Some("57014") => "cancelled",
            Some("40P01") => "deadlock",
            Some(code) if code.starts_with("23") => "constraint",
            Some(code) if code.starts_with("08") => "connection",
            _ => "database",
        },
        sqlx::Error::Io(_) | sqlx::Error::Tls(_) => "connection",
        sqlx::Error::PoolClosed | sqlx::Error::PoolTimedOut => "pool",
        _ => "driver",
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub credit_id: Uuid,
    pub credits: i64,
    pub usd_cents: i64,
    pub denomination: &'static str,
    #[serde(skip)]
    pub replayed: bool,
}

pub fn operation_id(text: &str) -> Result<Uuid, Refusal> {
    let id = Uuid::parse_str(text).map_err(|_| Refusal::Invalid)?;
    if id.get_version_num() != 4
        || id.get_variant() != uuid::Variant::RFC4122
        || id.to_string() != text
    {
        return Err(Refusal::Invalid);
    }
    Ok(id)
}

fn note(raw: &str, max: usize) -> Result<&str, Refusal> {
    if raw.encode_utf16().count() > max || raw.chars().any(char::is_control) {
        return Err(Refusal::Invalid);
    }
    Ok(raw.trim_matches(is_js_whitespace))
}

pub struct Grant<'a> {
    pub operator: &'a str,
    pub recipient: &'a str,
    pub operation: Uuid,
    pub credits: i64,
    pub reason: &'a str,
    pub annotation: Option<&'a str>,
}

pub(super) fn daily_limit(value: &str) -> Option<i64> {
    let cents = value.parse::<i64>().ok()?;
    ((1..=9_007_199_254_740_991).contains(&cents) && cents.to_string() == value).then_some(cents)
}

impl State {
    pub async fn console_grant(&self, grant: Grant<'_>) -> Result<Receipt, Refusal> {
        let binding = json!([grant.credits, grant.reason, grant.annotation]).to_string();
        self.issue_grant(grant, &Sha256::digest(binding), None)
            .await
    }

    pub(super) async fn issue_grant(
        &self,
        grant: Grant<'_>,
        digest: &[u8],
        validity: Option<super::signed_grant::Validity>,
    ) -> Result<Receipt, Refusal> {
        let Grant {
            operator,
            recipient,
            operation,
            credits,
            reason,
            annotation,
        } = grant;
        let address = Address::parse_untrimmed(recipient).map_err(|_| Refusal::Invalid)?;
        if operation_id(&operation.to_string()).is_err()
            || Address::parse_untrimmed(operator).is_err()
            || recipient != recipient.to_ascii_lowercase()
            || operator != operator.to_ascii_lowercase()
        {
            return Err(Refusal::Invalid);
        }
        let cents = credits
            .checked_mul(10)
            .filter(|n| (1..=9_007_199_254_740_991).contains(n))
            .ok_or(Refusal::Invalid)?;
        let reason = note(reason, 80)?;
        let annotation = annotation
            .map(|s| note(s, 200))
            .transpose()?
            .filter(|s| !s.is_empty());
        if reason.is_empty() {
            return Err(Refusal::Invalid);
        }
        if !self.settings.writes_enabled {
            return Err(Refusal::Unavailable);
        }
        if !self
            .settings
            .write_admin_addresses
            .iter()
            .any(|a| a == operator)
        {
            return Err(Refusal::Forbidden);
        }
        let limit = self
            .settings
            .daily_granter_limit_cents
            .ok_or(Refusal::Unavailable)?;
        let mut tx = self.credits.pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
            .execute(&mut *tx)
            .await?;
        sqlx::query("SELECT set_config('lock_timeout','1s',true), set_config('statement_timeout','3s',true)")
            .execute(&mut *tx).await?;
        // Serialize a retry before reading its receipt in a fresh statement.
        sqlx::query(
            "SELECT pg_advisory_xact_lock(hashtextextended('credits:grant:' || $1::text,0))",
        )
        .bind(operation.to_string())
        .execute(&mut *tx)
        .await?;
        let current: chrono::NaiveDate = sqlx::query_scalar(
            "SELECT current_day FROM credits.grant_policy WHERE singleton AND enabled AND limit_cents=$1 FOR UPDATE",
        )
        .bind(limit)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(Refusal::Unavailable)?;
        let now: NaiveDateTime = sqlx::query_scalar("SELECT timezone('UTC',clock_timestamp())")
            .fetch_one(&mut *tx)
            .await?;
        if current > now.date() {
            return Err(Refusal::Unavailable);
        }
        let audience = if let Some(proof) = validity {
            proof.check(now.and_utc().timestamp_millis())?;
            if !self.settings.goal_flags_source.enabled {
                return Err(Refusal::Unavailable);
            }
            let flags = feature_flags::published_on(&mut *tx, "core")
                .await?
                .ok_or(Refusal::Unavailable)?;
            if !flags.healthy
                || feature_flags::validate(&flags.document).is_err()
                || flags.age > self.settings.goal_flags_source.refresh.saturating_mul(2)
            {
                return Err(Refusal::Unavailable);
            }
            match flags.document["flags"]["core-shop-usd-credits"].as_bool() {
                Some(true) => (),
                Some(false) => return Err(Refusal::Disabled),
                None => return Err(Refusal::Unavailable),
            }
            super::signed_grant::AUDIENCE
        } else {
            "console"
        };
        if operator == recipient {
            return Err(Refusal::Forbidden);
        }
        let prior: Option<(Uuid,bool)> = sqlx::query_as(
            "SELECT credit_id, actor=$2 AND recipient=$3 AND audience=$4 AND body_sha256=$5 AND credits=$6
             FROM credits.grant_receipts WHERE operation_id=$1"
        ).bind(operation).bind(operator).bind(recipient).bind(audience).bind(digest).bind(credits)
         .fetch_optional(&mut *tx).await?;
        if let Some((credit_id, matches)) = prior {
            if !matches {
                return Err(Refusal::Conflict);
            }
            tx.commit().await?;
            return Ok(Receipt {
                credit_id,
                credits,
                usd_cents: cents,
                denomination: "USD",
                replayed: true,
            });
        }
        if sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT FROM credits.wallet_flags WHERE address=$1)",
        )
        .bind(recipient)
        .fetch_one(&mut *tx)
        .await?
        {
            return Err(Refusal::Conflict);
        }
        reserve(&mut tx, current, now.date(), cents).await?;
        let credit_id = Uuid::new_v4();
        sqlx::query("INSERT INTO credits.wallets (address,available,has_started_program,created_at,updated_at)
            VALUES ($1,$2::bigint,false,$3,$3) ON CONFLICT(address) DO UPDATE
            SET available=credits.wallets.available+excluded.available,updated_at=excluded.updated_at")
            .bind(recipient).bind(credits).bind(now).execute(&mut *tx).await?;
        let detail = json!({"amount":credits.to_string(),"usdCents":cents,"creditId":credit_id,"reason":reason,
            "annotation":annotation,"kind":"grant"});
        let audit_id = audit::record(
            &mut *tx,
            &audit::Entry::new(operator, "credits", "grant")
                .target(Some(recipient))
                .detail(detail)
                .result("ok"),
        )
        .await?;
        let ledger_id: i64 = sqlx::query_scalar(
            "INSERT INTO credits.ledger (address,kind,bucket,amount,tx_ref,admin_audit_id,created_at)
             VALUES ($1,'grant','paid',$2::bigint,$3,$4,$5) RETURNING id"
        ).bind(recipient).bind(credits).bind(format!("on-demand:{credit_id}")).bind(audit_id).bind(now)
         .fetch_one(&mut *tx).await?;
        let notice = credits_granted_notification(GrantNotice {
            address,
            audit_id,
            amount: &credits.to_string(),
            usd_cents: Some(cents),
            studio_name: None,
            shop_base_url: &self.credits.shop_base_url,
        });
        // The notice ID derives from this grant's audit. A new decision must insert it.
        let (inserted, wake) = notifications::queue_shop_notifications(&mut *tx, &[notice]).await?;
        if inserted != 1 {
            return Err(Refusal::Unavailable);
        }
        sqlx::query("INSERT INTO credits.grant_receipts
             (operation_id,credit_id,actor,recipient,audience,intent,body_sha256,credits,usd_cents,created_at,ledger_id,admin_audit_id)
             VALUES ($1,$2,$3,$4,$5,'credits-grant-v1',$6,$7,$8,$9,$10,$11)")
            .bind(operation).bind(credit_id).bind(operator).bind(recipient).bind(audience).bind(digest)
            .bind(credits).bind(cents).bind(now).bind(ledger_id).bind(audit_id).execute(&mut *tx).await?;
        tx.commit().await?;
        if wake {
            crate::jobs::notify(&self.credits.pool, notifications::wake::DELIVERY).await;
        }
        Ok(Receipt {
            credit_id,
            credits,
            usd_cents: cents,
            denomination: "USD",
            replayed: false,
        })
    }
}

async fn reserve(
    conn: &mut PgConnection,
    current: chrono::NaiveDate,
    day: chrono::NaiveDate,
    cents: i64,
) -> Result<(), Refusal> {
    if day > current {
        sqlx::query(
            "INSERT INTO credits.grant_days(utc_day,opening_cents,spent_cents,provenance)
            VALUES($1,0,0,'utc-rollover')",
        )
        .bind(day)
        .execute(&mut *conn)
        .await?;
        sqlx::query("UPDATE credits.grant_policy SET current_day=$1 WHERE singleton AND enabled")
            .bind(day)
            .execute(&mut *conn)
            .await?;
    }
    let charged: Option<i64> = sqlx::query_scalar(
        "UPDATE credits.grant_days d SET spent_cents=d.spent_cents+$2
        FROM credits.grant_policy p WHERE p.singleton AND p.enabled AND p.current_day=$1
        AND d.utc_day=p.current_day AND $2>0 AND d.spent_cents<=p.limit_cents-$2
        RETURNING d.spent_cents",
    )
    .bind(day)
    .bind(cents)
    .fetch_optional(&mut *conn)
    .await?;
    if charged.is_none() {
        let exhausted: bool = sqlx::query_scalar(
            "SELECT d.spent_cents>p.limit_cents-$2
          FROM credits.grant_days d JOIN credits.grant_policy p ON p.current_day=d.utc_day
          WHERE p.singleton AND p.enabled AND d.utc_day=$1",
        )
        .bind(day)
        .bind(cents)
        .fetch_one(&mut *conn)
        .await?;
        return Err(if exhausted {
            Refusal::Exhausted
        } else {
            Refusal::Unavailable
        });
    }
    Ok(())
}

impl axum::response::IntoResponse for Refusal {
    fn into_response(self) -> axum::response::Response {
        use axum::{Json, http::StatusCode};
        let (status, error) = match self {
            Self::Invalid => (StatusCode::BAD_REQUEST, "Invalid grant"),
            Self::Unauthorized => {
                return (
                    StatusCode::UNAUTHORIZED,
                    Json(super::errors::AuthChainErrorBody::adr44()),
                )
                    .into_response();
            }
            Self::TooLarge => (StatusCode::PAYLOAD_TOO_LARGE, "Request too large"),
            Self::Media => (StatusCode::UNSUPPORTED_MEDIA_TYPE, "Expected JSON"),
            Self::Disabled => (StatusCode::NOT_FOUND, "Unavailable"),
            Self::Forbidden => (StatusCode::FORBIDDEN, "Grant refused"),
            Self::Conflict => (StatusCode::CONFLICT, "Grant refused"),
            Self::Exhausted => (StatusCode::TOO_MANY_REQUESTS, "Daily limit exceeded"),
            Self::Unavailable => (StatusCode::SERVICE_UNAVAILABLE, "Grant unavailable"),
        };
        (status, Json(json!({"error":error}))).into_response()
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::credits::tests::{StateCfg, scratch_wallet, test_state};
    use sqlx::PgPool;

    pub(in crate::credits) async fn policy(pool: &PgPool) {
        sqlx::raw_sql(
            "INSERT INTO credits.grant_days(utc_day,opening_cents,spent_cents,provenance)
          VALUES ((now() AT TIME ZONE 'utc')::date,20,20,'fixture');
          INSERT INTO credits.grant_policy(enabled,limit_cents,opening_day,current_day)
          SELECT true,70,utc_day,utc_day FROM credits.grant_days",
        )
        .execute(pool)
        .await
        .unwrap();
    }

    #[test]
    fn diagnostic_categories_do_not_include_driver_details() {
        let lost = sqlx::Error::Io(std::io::Error::other("private marker"));
        assert_eq!(database_failure(&lost), "connection");
        assert_eq!(database_failure(&sqlx::Error::PoolTimedOut), "pool");
        assert_eq!(
            database_failure(&sqlx::Error::Protocol("private marker".into())),
            "driver"
        );
    }

    #[test]
    fn only_a_positive_canonical_ceiling_enables_grants() {
        for value in [
            "",
            " ",
            "0",
            "-1",
            "+50",
            "01",
            "5.0",
            "1e2",
            "9007199254740992",
            "99999999999999999999",
        ] {
            assert_eq!(super::daily_limit(value), None);
        }
        assert_eq!(super::daily_limit("500000"), Some(500000));
    }

    pub(in crate::credits) async fn counts(pool: &PgPool) -> (i64, i64, i64, i64) {
        sqlx::query_as(
            "SELECT (SELECT sum(spent_cents)::bigint FROM credits.grant_days),
            (SELECT count(*) FROM credits.grant_receipts),
            (SELECT count(*) FROM credits.ledger WHERE kind='grant'),
            (SELECT count(*) FROM ops.admin_audit WHERE action='grant')",
        )
        .fetch_one(pool)
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn one_day_one_effect_across_retries_operators_and_rollback() {
        let Some(pool) = crate::db::scratch::isolated_pool(6).await else {
            return;
        };
        let user = scratch_wallet().address;
        let actor = scratch_wallet().address;
        let other = scratch_wallet().address;
        let mut state = test_state(pool.clone(), StateCfg::default());
        let settings = &mut std::sync::Arc::get_mut(&mut state).unwrap().settings;
        settings.write_admin_addresses = vec![actor.clone(), other.clone()];
        settings.daily_granter_limit_cents = Some(70);
        let id = Uuid::new_v4();
        let request = || Grant {
            operator: &actor,
            recipient: &user,
            operation: id,
            credits: 5,
            reason: " test ",
            annotation: Some(" audit "),
        };
        assert_eq!(
            state.console_grant(request()).await.unwrap_err(),
            Refusal::Unavailable
        );
        policy(&pool).await;
        assert_eq!(
            state
                .console_grant(Grant {
                    recipient: &actor,
                    ..request()
                })
                .await
                .unwrap_err(),
            Refusal::Forbidden
        );
        sqlx::query("INSERT INTO credits.wallet_flags(address,source) VALUES($1,'test')")
            .bind(&user)
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            state.console_grant(request()).await.unwrap_err(),
            Refusal::Conflict
        );
        sqlx::query("DELETE FROM credits.wallet_flags WHERE address=$1")
            .bind(&user)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("ALTER TABLE credits.grant_receipts ADD CONSTRAINT force_failure CHECK(false)")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            state.console_grant(request()).await.unwrap_err(),
            Refusal::Unavailable
        );
        assert_eq!(counts(&pool).await, (20, 0, 0, 0));
        sqlx::query("ALTER TABLE credits.grant_receipts DROP CONSTRAINT force_failure")
            .execute(&pool)
            .await
            .unwrap();
        let (a, b) = tokio::join!(
            state.console_grant(request()),
            state.console_grant(request())
        );
        let (a, b) = (a.unwrap(), b.unwrap());
        assert_ne!(a.replayed, b.replayed);
        assert_eq!(a.credit_id, b.credit_id);
        for changed in [
            Grant {
                operator: &other,
                ..request()
            },
            Grant {
                recipient: &other,
                ..request()
            },
            Grant {
                reason: "other",
                ..request()
            },
            Grant {
                annotation: None,
                ..request()
            },
            Grant {
                credits: 1,
                ..request()
            },
        ] {
            assert_eq!(
                state.console_grant(changed).await.unwrap_err(),
                Refusal::Conflict
            );
        }
        let fresh = || Grant {
            operation: Uuid::new_v4(),
            ..request()
        };
        assert_eq!(
            state.console_grant(fresh()).await.unwrap_err(),
            Refusal::Exhausted
        );
        assert_eq!(counts(&pool).await, (70, 1, 1, 1));
        let linked:bool=sqlx::query_scalar("SELECT EXISTS(SELECT FROM credits.grant_receipts r JOIN credits.ledger l ON l.id=r.ledger_id
            JOIN ops.admin_audit a ON a.id=r.admin_audit_id AND a.id=l.admin_audit_id
            JOIN credits.wallets w ON w.address=l.address
            WHERE r.credit_id=$1 AND a.actor=$2 AND a.target=$3 AND a.detail->>'annotation'='audit' AND a.detail->>'reason'='test'
            AND NOT w.has_started_program AND w.earned_available=0 AND w.available=5 AND l.amount=5 AND l.bucket='paid' AND l.created_at=r.created_at)")
            .bind(a.credit_id).bind(&actor).bind(&user).fetch_one(&pool).await.unwrap();
        assert!(linked);
        let notices:i64=sqlx::query_scalar("SELECT count(*) FROM social.notifications WHERE address=$1 AND type='credits_on_demand_granted' AND NOT (metadata ?| ARRAY['reason','annotation'])")
            .bind(&user).fetch_one(&pool).await.unwrap();
        assert_eq!(notices, 1);
        sqlx::raw_sql("UPDATE credits.grant_policy SET limit_cents=120")
            .execute(&pool)
            .await
            .unwrap();
        // A replica with a stale ceiling must refuse even an exact retry.
        assert_eq!(
            state.console_grant(request()).await.unwrap_err(),
            Refusal::Unavailable
        );
        std::sync::Arc::get_mut(&mut state)
            .unwrap()
            .settings
            .daily_granter_limit_cents = Some(120);
        let (first, second) = tokio::join!(
            state.console_grant(fresh()),
            state.console_grant(Grant {
                operator: &other,
                ..fresh()
            })
        );
        assert!(matches!(
            (first, second),
            (Ok(_), Err(Refusal::Exhausted)) | (Err(Refusal::Exhausted), Ok(_))
        ));
        assert_eq!(counts(&pool).await, (120, 2, 2, 2));
        // New eligibility decisions must not turn a committed receipt into a refusal.
        sqlx::query("INSERT INTO credits.wallet_flags(address,source) VALUES($1,'test')")
            .bind(&user)
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            state.console_grant(request()).await.unwrap().credit_id,
            a.credit_id
        );
        assert_eq!(
            state.console_grant(fresh()).await.unwrap_err(),
            Refusal::Conflict
        );
        sqlx::query("UPDATE credits.grant_policy SET enabled=false")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            state.console_grant(request()).await.unwrap_err(),
            Refusal::Unavailable
        );
        assert_eq!(counts(&pool).await, (120, 2, 2, 2));
    }

    #[tokio::test]
    async fn policy_clock_bounds_new_issuance() {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        policy(&pool).await;
        let mut state = test_state(pool.clone(), StateCfg::default());
        let actor = scratch_wallet().address;
        let settings = &mut std::sync::Arc::get_mut(&mut state).unwrap().settings;
        settings.write_admin_addresses = vec![actor.clone()];
        let user = scratch_wallet().address;
        let request = || Grant {
            operator: &actor,
            recipient: &user,
            operation: Uuid::new_v4(),
            credits: 7,
            reason: "test",
            annotation: None,
        };
        assert_eq!(
            state.console_grant(request()).await.unwrap_err(),
            Refusal::Unavailable
        );
        std::sync::Arc::get_mut(&mut state)
            .unwrap()
            .settings
            .daily_granter_limit_cents = Some(70);
        sqlx::raw_sql("INSERT INTO credits.grant_days SELECT utc_day-1,100,100,'prior' FROM credits.grant_days;
            UPDATE credits.grant_policy SET opening_day=opening_day-1,current_day=current_day-1;
            DELETE FROM credits.grant_days WHERE provenance='fixture'").execute(&pool).await.unwrap();
        state.console_grant(request()).await.unwrap();
        assert_eq!(counts(&pool).await, (170, 1, 1, 1));
        assert_eq!(
            state.console_grant(request()).await.unwrap_err(),
            Refusal::Exhausted
        );
        sqlx::raw_sql("INSERT INTO credits.grant_days SELECT current_day+1,0,0,'future' FROM credits.grant_policy;
            UPDATE credits.grant_policy SET current_day=current_day+1").execute(&pool).await.unwrap();
        assert_eq!(
            state.console_grant(request()).await.unwrap_err(),
            Refusal::Unavailable
        );
        assert_eq!(counts(&pool).await, (170, 1, 1, 1));
    }

    #[tokio::test]
    async fn console_uses_the_locked_policy_even_when_core_is_missing_off_or_stale() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        policy(&pool).await;
        let actor = scratch_wallet().address;
        let user = scratch_wallet().address;
        let mut state = test_state(pool.clone(), StateCfg::default());
        let settings = &mut std::sync::Arc::get_mut(&mut state).unwrap().settings;
        settings.write_admin_addresses = vec![actor.clone()];
        settings.daily_granter_limit_cents = Some(70);
        settings.goal_flags_source.enabled = true;
        settings.goal_flags_source.refresh = std::time::Duration::from_secs(60);
        let request = |operation| Grant {
            operator: &actor,
            recipient: &user,
            operation,
            credits: 1,
            reason: "test",
            annotation: None,
        };
        let first = Uuid::new_v4();
        state.console_grant(request(first)).await.unwrap();
        sqlx::query(
            r#"INSERT INTO explore_api.feature_flags(app,document,fetched_at,published_at)
            VALUES ('core','{"flags":{"core-shop-usd-credits":false},"variants":{}}',
            timezone('UTC', now()),timezone('UTC', now()))"#,
        )
        .execute(&pool)
        .await
        .unwrap();
        state.console_grant(request(Uuid::new_v4())).await.unwrap();
        sqlx::query("UPDATE explore_api.feature_flags SET fetched_at=fetched_at-interval '1 hour',
            published_at=published_at-interval '1 hour', document=jsonb_set(document,'{flags,core-shop-usd-credits}','true')
            WHERE app='core'").execute(&pool).await.unwrap();
        state.console_grant(request(Uuid::new_v4())).await.unwrap();

        // A waiter must see the pause that held the row when it arrived.
        let mut pause = pool.begin().await.unwrap();
        let pid: i32 = sqlx::query_scalar("UPDATE credits.grant_policy SET enabled=false WHERE singleton AND enabled RETURNING pg_backend_pid()")
            .fetch_one(&mut *pause).await.unwrap();
        let (waiting, ()) = tokio::join!(state.console_grant(request(Uuid::new_v4())), async {
            crate::credits::tests::wait_until_blocked_by(&pool, pid).await;
            audit::record(
                &mut *pause,
                &audit::Entry::new("operator", "credits", "grant_policy_pause")
                    .detail(json!({"previous":true,"enabled":false,"reason":"test"})),
            )
            .await
            .unwrap();
            pause.commit().await.unwrap();
        });
        assert_eq!(waiting.unwrap_err(), Refusal::Unavailable);
        for id in [first, Uuid::new_v4()] {
            assert_eq!(
                state.console_grant(request(id)).await.unwrap_err(),
                Refusal::Unavailable
            );
        }
        assert_eq!(counts(&pool).await, (50, 3, 3, 3));
        let pauses: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM ops.admin_audit WHERE action='grant_policy_pause'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(pauses, 1);
    }
}
