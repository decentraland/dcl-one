//! Only the Credits host exposes the wallet-signed on-demand grant.
//! The proof covers one public path, one operation and the original JSON bytes.
use axum::{
    Json,
    body::to_bytes,
    extract::{OriginalUri, Request, State},
    http::{HeaderMap, StatusCode, header},
};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use sha2::{Digest, Sha256};

use super::SharedState;
use super::issuance::{Grant, Receipt, Refusal, operation_id};
use crate::auth::{AuthLink, MAX_AUTH_CHAIN_LINKS};
use crate::shared::{
    identity::Address,
    signed_fetch::{
        AUTH_CHAIN_HEADER_PREFIX, AUTH_METADATA_HEADER, AUTH_TIMESTAMP_HEADER,
        ORIGINAL_PATH_HEADER, PayloadPolicy, SignedFetchError, SignedPath, require_signer_at,
    },
};

pub(super) const AUDIENCE: &str = "dcl-one-credits-production";
const MAX_BODY: usize = 8192;
const MAX_HEADERS: usize = 16384;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Metadata {
    intent: String,
    audience: String,
    operation_id: String,
    body_sha256: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Body<'a> {
    #[serde(rename = "type")]
    kind: String,
    denomination: Option<String>,
    #[serde(borrow)]
    credits: &'a RawValue,
    reason: String,
    annotation: Option<String>,
    // These optional fields accept only JSON null.
    #[serde(default, rename = "amount")]
    _amount: (),
    #[serde(default, rename = "expiresAt")]
    _expires_at: (),
}

// Work on the validated JSON lexeme so rounding cannot turn a fraction
// into an integer. The number of digits inspected is bounded by the body.
fn whole(value: &RawValue) -> Option<i64> {
    let raw = value.get();
    if !raw.as_bytes().first()?.is_ascii_digit() {
        return None;
    }
    let (mantissa, exponent) = match raw.split_once(['e', 'E']) {
        Some((m, e)) => (m, e.parse::<i32>().ok()?),
        None => (raw, 0),
    };
    let (int, frac) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let digits = format!("{int}{frac}");
    let significant = digits.trim_start_matches('0');
    let core = significant.trim_end_matches('0');
    let zeroes = i32::try_from(significant.len() - core.len()).ok()?;
    let scale = exponent
        .checked_sub(i32::try_from(frac.len()).ok()?)?
        .checked_add(zeroes)?;
    let factor = 10_i64.checked_pow(u32::try_from(scale).ok()?)?;
    core.parse::<i64>().ok()?.checked_mul(factor)
}

fn single<'a>(headers: &'a HeaderMap, key: &str) -> Result<&'a str, Refusal> {
    let mut values = headers.get_all(key).iter();
    let first = values.next().ok_or(Refusal::Unauthorized)?;
    if values.next().is_some() {
        return Err(Refusal::Unauthorized);
    }
    first.to_str().map_err(|_| Refusal::Unauthorized)
}

/// A short-lived request can also carry a delegation which expires sooner.
pub(super) struct Validity {
    signed_at: i64,
    expires_at: i64,
}

impl Validity {
    pub(super) fn check(&self, now: i64) -> Result<(), Refusal> {
        let window = crate::shared::signed_fetch::SIGNED_FETCH_WINDOW_SECS * 1000;
        if now.abs_diff(self.signed_at) > window.unsigned_abs() || now >= self.expires_at {
            return Err(Refusal::Unauthorized);
        }
        Ok(())
    }
}

fn proof(headers: &HeaderMap) -> Result<(Metadata, Validity), Refusal> {
    let denied = Refusal::Unauthorized;
    if headers.contains_key(header::AUTHORIZATION) || headers.contains_key(header::COOKIE) {
        return Err(denied);
    }
    let stamp = single(headers, AUTH_TIMESTAMP_HEADER)?;
    if stamp.len() != 13 || stamp.starts_with('0') || !stamp.bytes().all(|c| c.is_ascii_digit()) {
        return Err(denied);
    }
    let raw = single(headers, AUTH_METADATA_HEADER)?;
    let meta: Metadata = serde_json::from_str(raw).map_err(|_| Refusal::Unauthorized)?;
    if meta.intent != "credits-grant-v1"
        || meta.audience != AUDIENCE
        || operation_id(&meta.operation_id).is_err()
        || meta.body_sha256.len() != 64
        || !meta
            .body_sha256
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        || serde_json::to_string(&meta).as_deref().ok() != Some(raw)
    {
        return Err(denied);
    }
    let links = headers
        .keys()
        .filter(|name| name.as_str().starts_with(AUTH_CHAIN_HEADER_PREFIX))
        .count();
    if !(2..=MAX_AUTH_CHAIN_LINKS).contains(&links) {
        return Err(denied);
    }
    let mut expires_at = i64::MAX;
    for i in 0..links {
        let link = single(headers, &format!("{AUTH_CHAIN_HEADER_PREFIX}{i}"))?;
        // A typed decode also rejects duplicate link members before verification.
        let parsed = serde_json::from_str::<AuthLink>(link).map_err(|_| Refusal::Unauthorized)?;
        if i > 0 && i < links - 1 {
            let (_, _, expiration) = crate::auth::parse_ephemeral_payload(&parsed.payload)
                .map_err(|_| Refusal::Unauthorized)?;
            expires_at = expires_at.min(expiration);
        }
    }
    Ok((
        meta,
        Validity {
            signed_at: stamp.parse().map_err(|_| Refusal::Unauthorized)?,
            expires_at,
        },
    ))
}

pub(super) async fn grant(
    State(state): State<SharedState>,
    OriginalUri(original): OriginalUri,
    req: Request,
) -> Result<(StatusCode, Json<Receipt>), Refusal> {
    let (parts, stream) = req.into_parts();
    let mut headers = parts.headers;
    if headers
        .iter()
        .map(|(k, v)| k.as_str().len() + v.as_bytes().len())
        .sum::<usize>()
        > MAX_HEADERS
    {
        return Err(Refusal::TooLarge);
    }
    if headers.contains_key(header::CONTENT_ENCODING)
        || !single(&headers, "content-type")
            .is_ok_and(|s| s.eq_ignore_ascii_case("application/json"))
    {
        return Err(Refusal::Media);
    }
    let bytes = to_bytes(stream, MAX_BODY)
        .await
        .map_err(|_| Refusal::TooLarge)?;
    let path = parts.uri.path();
    if original.query().is_some()
        || parts.uri.query().is_some()
        || original.path() != format!("/credits{path}")
        || path.contains('%')
    {
        return Err(Refusal::Unauthorized);
    }
    let recipient = path
        .strip_prefix("/users/")
        .and_then(|p| p.strip_suffix("/credits"))
        .filter(|s| !s.contains('/'))
        .ok_or(Refusal::Unauthorized)?;
    let (metadata, validity) = proof(&headers)?;
    validity.check(chrono::Utc::now().timestamp_millis())?;
    headers.remove(ORIGINAL_PATH_HEADER);
    let validator = state.eip1654.as_deref().and_then(|v| v.fresh_validator());
    let signer = require_signer_at(
        &headers,
        "POST",
        &SignedPath::local(path),
        PayloadPolicy::V6Only,
        validator,
    )
    .await
    .map_err(|e| match e {
        SignedFetchError::CatalystUnavailable(_)
        | SignedFetchError::RateLimited
        | SignedFetchError::EipNotImplemented => Refusal::Unavailable,
        _ => Refusal::Unauthorized,
    })?;
    let digest = Sha256::digest(&bytes);
    if !state
        .settings
        .write_admin_addresses
        .iter()
        .any(|a| a == signer.as_str())
        || metadata.body_sha256 != hex::encode(digest)
    {
        return Err(Refusal::Unauthorized);
    }
    let recipient = Address::parse_untrimmed(recipient).map_err(|_| Refusal::Invalid)?;
    let body: Body<'_> = serde_json::from_slice(&bytes).map_err(|_| Refusal::Invalid)?;
    if body.kind != "on-demand" || body.denomination.as_deref().unwrap_or("USD") != "USD" {
        return Err(Refusal::Invalid);
    }
    let grant = Grant {
        operator: signer.as_str(),
        recipient: recipient.as_str(),
        operation: operation_id(&metadata.operation_id)?,
        credits: whole(body.credits).ok_or(Refusal::Invalid)?,
        reason: &body.reason,
        annotation: body.annotation.as_deref(),
    };
    let receipt = state.issue_grant(grant, &digest, Some(validity)).await?;
    Ok((StatusCode::CREATED, Json(receipt)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credits::tests::{
        StateCfg, Wallet, app, scratch_wallet, send, signed_headers_with, test_state,
    };
    use axum::http::HeaderValue;
    use serde_json::{Value, json};
    use uuid::Uuid;

    #[test]
    fn release_requires_the_bound_audience_and_nonempty_write_membership() {
        use crate::credits::{RawSettings, Settings};
        let wallet = scratch_wallet().address;
        let parse = |audience: &str, admins: &str| {
            Settings::parse(RawSettings {
                grant_audience: audience.to_string(),
                write_admin_addresses: admins.to_string(),
                mana_price_max_staleness_secs: 3600,
                credits_usd_pegged_feed_max_age_secs: 3600,
                ..RawSettings::default()
            })
        };
        assert!(!parse("", &wallet).unwrap().signed_grants);
        assert!(parse(AUDIENCE, &wallet).unwrap().signed_grants);
        assert!(parse("other", &wallet).is_err());
        for invalid in [
            String::new(),
            format!("{wallet},"),
            format!("{wallet},invalid"),
        ] {
            assert!(parse(AUDIENCE, &invalid).is_err());
        }
    }

    #[test]
    fn validity_includes_both_request_boundaries_and_stops_at_delegation_expiry() {
        let mut v = Validity {
            signed_at: 100_000,
            expires_at: i64::MAX,
        };
        assert_eq!(v.check(39_999), Err(Refusal::Unauthorized));
        v.check(40_000).unwrap();
        v.check(160_000).unwrap();
        assert_eq!(v.check(160_001), Err(Refusal::Unauthorized));
        v.expires_at = 100_001;
        v.check(100_000).unwrap();
        assert_eq!(v.check(100_001), Err(Refusal::Unauthorized));
    }

    #[test]
    fn bodies_are_strict_and_legacy_null_defaults_are_supported() {
        for fields in [
            r#""credits":5"#,
            r#""credits":5,"amount":null,"expiresAt":null,"denomination":null"#,
        ] {
            let text = format!(r#"{{"type":"on-demand","reason":"test",{fields}}}"#);
            let parsed: Body<'_> = serde_json::from_str(&text).unwrap();
            assert!(parsed.denomination.is_none());
            assert_eq!(whole(parsed.credits), Some(5));
        }
        for extra in [
            r#""credits":1"#,
            r#""reason":"other""#,
            r#""amount":0"#,
            r#""expiresAt":0"#,
            r#""other":null"#,
        ] {
            let text = format!(r#"{{"type":"on-demand","reason":"test","credits":1,{extra}}}"#);
            assert!(serde_json::from_str::<Body<'_>>(&text).is_err());
        }
    }

    #[test]
    fn exact_whole_json_numbers() {
        for (text, expected) in [
            ("1", Some(1)),
            ("5.00", Some(5)),
            ("5e+0", Some(5)),
            ("50e-1", Some(5)),
            ("0.05e2", Some(5)),
            ("0", None),
            ("-1", None),
            ("1.00000000000000001", None),
            ("1e100", None),
            ("1e-1", None),
            ("900719925474099.1", None),
            ("true", None),
            ("\"5\"", None),
        ] {
            let raw: &RawValue = serde_json::from_str(text).unwrap();
            assert_eq!(whole(raw), expected, "{text}");
        }
    }

    fn metadata(body: &Value, operation: Uuid) -> String {
        serde_json::to_string(&Metadata {
            audience: AUDIENCE.into(),
            intent: "credits-grant-v1".into(),
            operation_id: operation.to_string(),
            body_sha256: hex::encode(Sha256::digest(body.to_string().as_bytes())),
        })
        .unwrap()
    }

    async fn signed(actor: &Wallet, path: &str, data: &str) -> HeaderMap {
        signed_headers_with(actor, "POST", path, data).await
    }

    #[tokio::test]
    async fn only_a_bound_write_signature_can_issue_and_replay() {
        let Some(pool) = crate::db::scratch::isolated_pool(5).await else {
            return;
        };
        let actor = scratch_wallet();
        let other = scratch_wallet();
        let user = scratch_wallet().address;
        let path = format!("/users/{user}/credits");
        let route = format!("/credits{path}");
        let body = json!({"type":"on-demand","denomination":"USD","credits":5,"reason":"test","annotation":"note"});
        let id = Uuid::new_v4();
        let meta = metadata(&body, id);
        let headers = signed(&actor, &path, &meta).await;
        let mut state = test_state(
            pool.clone(),
            StateCfg {
                eip1654: Some(std::sync::Arc::new(crate::credits::tests::RevokedContract)),
                ..StateCfg::default()
            },
        );
        let disabled = app(state.clone());
        assert_eq!(
            send(
                &disabled,
                "POST",
                &route,
                headers.clone(),
                Some(body.clone())
            )
            .await
            .0,
            StatusCode::METHOD_NOT_ALLOWED
        );
        drop(disabled);
        let cfg = &mut std::sync::Arc::get_mut(&mut state).unwrap().settings;
        cfg.signed_grants = true;
        cfg.daily_granter_limit_cents = Some(70);
        cfg.write_admin_addresses = vec![actor.address.clone()];
        cfg.read_admin_addresses = vec![other.address.clone()];
        cfg.goal_flags_source.enabled = true;
        cfg.goal_flags_source.refresh = std::time::Duration::from_secs(60);
        let shop =
            axum::Router::new().nest("/shop-api", crate::credits::shop_router(state.clone()));
        let alias = format!("/shop-api/v1{path}");
        assert_eq!(
            send(&shop, "POST", &alias, headers.clone(), Some(body.clone()))
                .await
                .0,
            StatusCode::METHOD_NOT_ALLOWED
        );
        let api = app(state.clone());
        let post = async |h: HeaderMap, b: Value| send(&api, "POST", &route, h, Some(b)).await;
        let unauthorized = StatusCode::UNAUTHORIZED;
        let mut opaque = headers.clone();
        let hidden = meta.replace("bodySha256", r"bodySha\u0032\u0035\u0036");
        opaque.insert(
            AUTH_METADATA_HEADER,
            HeaderValue::from_str(&hidden).unwrap(),
        );
        assert!(proof(&opaque).is_err());
        let mut duplicate_link = headers.clone();
        let name = "x-identity-auth-chain-0";
        let doubled =
            duplicate_link[name]
                .to_str()
                .unwrap()
                .replacen('{', "{\"type\":\"SIGNER\",", 1);
        duplicate_link.insert(name, HeaderValue::from_str(&doubled).unwrap());
        let mut duplicate_stamp = headers.clone();
        duplicate_stamp.append(
            AUTH_TIMESTAMP_HEADER,
            headers[AUTH_TIMESTAMP_HEADER].clone(),
        );
        let mut duplicate = headers.clone();
        duplicate.append(AUTH_METADATA_HEADER, HeaderValue::from_static("{}"));
        let mut hole = headers.clone();
        hole.insert("x-identity-auth-chain-3", HeaderValue::from_static("{}"));
        let mut mixed = headers.clone();
        mixed.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer invalid"),
        );
        let mut proxy = signed(&actor, &route, &meta).await;
        proxy.insert(ORIGINAL_PATH_HEADER, HeaderValue::from_str(&route).unwrap());
        for h in [
            HeaderMap::new(),
            duplicate,
            duplicate_stamp,
            duplicate_link,
            hole,
            mixed,
            proxy,
            // The cached contract check would accept this wallet. A fresh check refuses.
            crate::credits::tests::bound_contract_headers(&actor.address, "POST", &path, &meta)
                .await,
            signed_headers_with(&actor, "GET", &path, &meta).await,
            signed(&other, &path, &meta).await,
            signed(&actor, &path, "{}").await,
            signed(&actor, &path, &meta.replace(AUDIENCE, "other")).await,
            signed(&actor, &path, &meta.replace("operationId", "operationid")).await,
            signed(&actor, &path, &meta.replace("credits-grant-v1", "other")).await,
            signed(
                &actor,
                &path,
                &meta.replace('{', "{\"intent\":\"credits-grant-v1\","),
            )
            .await,
            signed(&actor, &path, &meta.replace('{', "{\"signer\":\"other\",")).await,
            signed(
                &actor,
                &path,
                &meta.replace(&id.to_string(), &id.simple().to_string()),
            )
            .await,
        ] {
            let (code, _, error) = post(h, body.clone()).await;
            assert_eq!(code, unauthorized);
            assert_eq!(
                error,
                serde_json::to_value(crate::credits::errors::AuthChainErrorBody::adr44()).unwrap()
            );
        }
        let mut encoded = headers.clone();
        encoded.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
        assert_eq!(
            post(encoded, body.clone()).await.0,
            StatusCode::UNSUPPORTED_MEDIA_TYPE
        );
        assert_eq!(
            post(headers.clone(), json!("x".repeat(MAX_BODY))).await.0,
            StatusCode::PAYLOAD_TOO_LARGE
        );
        let mut changed = body.clone();
        changed["credits"] = json!(4);
        assert_eq!(post(headers.clone(), changed.clone()).await.0, unauthorized);
        for alternate in [
            format!("{route}?extra"),
            route.replace("/users/", "/users/%30"),
            route.replace(&user, &other.address),
        ] {
            assert_eq!(
                send(
                    &api,
                    "POST",
                    &alternate,
                    headers.clone(),
                    Some(body.clone())
                )
                .await
                .0,
                unauthorized
            );
        }
        for (key, value) in [
            ("type", json!("studio")),
            ("amount", json!(0)),
            ("expiresAt", json!(0)),
            ("credits", json!(0)),
            ("denomination", json!("MANA")),
            ("reason", json!(" ")),
            ("reason", json!("a".repeat(81))),
            ("annotation", json!("😀".repeat(101))),
            ("actor", json!("extra")),
            ("credits", json!(900_719_925_474_100_i64)),
        ] {
            let mut invalid = body.clone();
            invalid[key] = value;
            let h = signed(&actor, &path, &metadata(&invalid, id)).await;
            assert_eq!(post(h, invalid).await.0, StatusCode::BAD_REQUEST, "{key}");
        }
        assert_eq!(
            post(headers.clone(), body.clone()).await.0,
            StatusCode::SERVICE_UNAVAILABLE
        );
        crate::credits::issuance::tests::policy(&pool).await;
        sqlx::query("UPDATE credits.grant_policy SET limit_cents=71")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            post(headers.clone(), body.clone()).await.0,
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(
            crate::credits::issuance::tests::counts(&pool).await,
            (20, 0, 0, 0)
        );
        sqlx::query("UPDATE credits.grant_policy SET limit_cents=70")
            .execute(&pool)
            .await
            .unwrap();
        // A valid signed operation still needs fresh affirmative policy on the primary.
        let unavailable = StatusCode::SERVICE_UNAVAILABLE;
        assert_eq!(post(headers.clone(), body.clone()).await.0, unavailable);
        let enabled = json!({"flags":{"core-shop-usd-credits":true},"variants":{}});
        for (document, failed, age, status) in [
            (enabled.clone(), true, 0, unavailable),
            (enabled.clone(), false, 3600, unavailable),
            (json!({}), false, 0, unavailable),
            (json!({"flags":{},"variants":{}}), false, 0, unavailable),
            (
                json!({"flags":{"core-shop-usd-credits":false},"variants":{}}),
                false,
                0,
                StatusCode::NOT_FOUND,
            ),
        ] {
            sqlx::query("INSERT INTO explore_api.feature_flags(app,document,failed,fetched_at,published_at)
                SELECT 'core',$1,$2,t,t FROM (SELECT timezone('UTC', now()) - $3::int * interval '1 second' AS t) p
                ON CONFLICT(app) DO UPDATE SET document=excluded.document,failed=excluded.failed,
                    fetched_at=excluded.fetched_at,published_at=excluded.published_at")
                .bind(document).bind(failed).bind(age).execute(&pool).await.unwrap();
            assert_eq!(post(headers.clone(), body.clone()).await.0, status);
        }
        assert_eq!(
            crate::credits::issuance::tests::counts(&pool).await,
            (20, 0, 0, 0)
        );
        sqlx::query("UPDATE explore_api.feature_flags SET document=$1 WHERE app='core'")
            .bind(enabled)
            .execute(&pool)
            .await
            .unwrap();
        let own = format!("/users/{}/credits", actor.address.to_uppercase());
        assert_eq!(
            send(
                &api,
                "POST",
                &format!("/credits{own}"),
                signed(&actor, &own, &meta).await,
                Some(body.clone())
            )
            .await
            .0,
            StatusCode::FORBIDDEN
        );
        let (created, _, receipt) = post(headers.clone(), body.clone()).await;
        assert_eq!(created, StatusCode::CREATED);
        // The proof may expire while the request waits for the policy lock.
        // Even a replay must pass the in-transaction time check.
        let now = chrono::Utc::now().timestamp_millis();
        for validity in [
            Validity {
                signed_at: now - 61_000,
                expires_at: i64::MAX,
            },
            Validity {
                signed_at: now,
                expires_at: now - 1_000,
            },
        ] {
            let grant = Grant {
                operator: &actor.address,
                recipient: &user,
                operation: id,
                credits: 5,
                reason: "test",
                annotation: Some("note"),
            };
            let digest = Sha256::digest(body.to_string().as_bytes());
            assert_eq!(
                state
                    .issue_grant(grant, &digest, Some(validity))
                    .await
                    .unwrap_err(),
                Refusal::Unauthorized
            );
        }
        let credit = receipt["creditId"].as_str().unwrap();
        operation_id(credit).unwrap();
        assert_eq!(
            receipt,
            json!({"creditId":credit,"denomination":"USD","credits":5,"usdCents":50})
        );
        // A stored receipt does not bypass the signed policy on a retry.
        for failed in [true, false] {
            sqlx::query("UPDATE explore_api.feature_flags SET failed=$1 WHERE app='core'")
                .bind(failed)
                .execute(&pool)
                .await
                .unwrap();
            if failed {
                assert_eq!(post(headers.clone(), body.clone()).await.0, unavailable);
            }
        }
        for h in [
            headers,
            signed(&actor, &path, &meta).await,
            crate::credits::tests::signed_through_ephemeral(&actor, "POST", &path, &meta).await,
        ] {
            let (status, _, replay) = post(h, body.clone()).await;
            assert_eq!(status, created);
            assert_eq!(replay, receipt);
        }
        let h = signed(&actor, &path, &metadata(&changed, id)).await;
        assert_eq!(post(h, changed).await.0, StatusCode::CONFLICT);
        let h = signed(&actor, &path, &metadata(&body, Uuid::new_v4())).await;
        assert_eq!(post(h, body.clone()).await.0, StatusCode::TOO_MANY_REQUESTS);
        let console = |operation| Grant {
            operator: &actor.address,
            recipient: &user,
            operation,
            credits: 5,
            reason: "test",
            annotation: Some("note"),
        };
        assert_eq!(
            state.console_grant(console(id)).await.unwrap_err(),
            Refusal::Conflict
        );
        assert_eq!(
            state
                .console_grant(console(Uuid::new_v4()))
                .await
                .unwrap_err(),
            Refusal::Exhausted
        );
        assert_eq!(
            crate::credits::issuance::tests::counts(&pool).await,
            (70, 1, 1, 1)
        );
    }
}
