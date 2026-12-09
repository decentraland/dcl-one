//! Preview grants: a signer's read of one collection's item files, carried
//! in a URL instead of a signature (ADR `2026-12-08-builder-preview-read-grants`).

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, SubsecRound, TimeDelta, Utc};
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use uuid::Uuid;

type HmacSha256 = Hmac<Sha256>;

/// How long a grant reads for after it is minted.
pub const GRANT_TTL: TimeDelta = TimeDelta::minutes(10);

const VERSION: &str = "v1";
/// Keeps a grant's mac from verifying any other message signed with the same key.
const DOMAIN: &str = "builder-preview-grant.v1.";
/// Longer than any token [`mint`] makes; a longer one is refused before decoding.
const MAX_TOKEN: usize = 512;

pub use crate::validator::Secret;

/// A grant whose mac verified and that had not expired when it was read;
/// only [`verify`] makes one.
#[derive(Debug)]
pub struct Grant {
    collection: Uuid,
    signer: String,
}

impl Grant {
    pub fn collection(&self) -> Uuid {
        self.collection
    }

    /// The lowercase address that asked for the grant.
    pub fn signer(&self) -> &str {
        &self.signer
    }
}

/// Why a token reads nothing.
#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    Invalid,
    Expired,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Payload {
    c: Uuid,
    s: String,
    e: i64,
}

fn mac(secret: &Secret, payload: &str) -> HmacSha256 {
    let mut mac = HmacSha256::new_from_slice(secret.bytes()).expect("HMAC accepts any key length");
    mac.update(DOMAIN.as_bytes());
    mac.update(payload.as_bytes());
    mac
}

/// A grant of `collection`'s files to `signer` from `now`, and when it
/// expires (whole seconds).
pub fn mint(
    secret: &Secret,
    collection: Uuid,
    signer: &str,
    now: DateTime<Utc>,
) -> (String, DateTime<Utc>) {
    let expires = (now + GRANT_TTL).trunc_subsecs(0);
    let payload = Payload {
        c: collection,
        s: signer.to_ascii_lowercase(),
        e: expires.timestamp(),
    };
    let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&payload).expect("plain fields"));
    let tag = URL_SAFE_NO_PAD.encode(mac(secret, &payload).finalize().into_bytes());
    (format!("{VERSION}.{payload}.{tag}"), expires)
}

/// The grant `token` carries at `now`: [`Refusal::Invalid`] for anything
/// [`mint`] under `secret` did not make, [`Refusal::Expired`] from its
/// expiry on. The mac is checked before the payload is parsed.
pub fn verify(secret: &Secret, token: &str, now: DateTime<Utc>) -> Result<Grant, Refusal> {
    if token.len() > MAX_TOKEN {
        return Err(Refusal::Invalid);
    }
    let mut parts = token.split('.');
    let (Some(VERSION), Some(payload), Some(tag), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(Refusal::Invalid);
    };
    let tag = URL_SAFE_NO_PAD.decode(tag).map_err(|_| Refusal::Invalid)?;
    mac(secret, payload)
        .verify_slice(&tag)
        .map_err(|_| Refusal::Invalid)?;
    let payload: Payload = URL_SAFE_NO_PAD
        .decode(payload)
        .ok()
        .and_then(|json| serde_json::from_slice(&json).ok())
        .ok_or(Refusal::Invalid)?;
    if !dcl_auth::is_eth_address(&payload.s) || payload.s != payload.s.to_ascii_lowercase() {
        return Err(Refusal::Invalid);
    }
    if now.timestamp() >= payload.e {
        return Err(Refusal::Expired);
    }
    Ok(Grant {
        collection: payload.c,
        signer: payload.s,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SIGNER: &str = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01";

    fn secret() -> Secret {
        Secret::from("example-secret-0123456789abcdef0123456789abcdef")
    }

    fn now() -> DateTime<Utc> {
        DateTime::from_timestamp(1_800_000_000, 0).unwrap()
    }

    fn parts(token: &str) -> Vec<String> {
        token.split('.').map(str::to_string).collect()
    }

    #[test]
    fn a_minted_grant_verifies_until_it_expires_with_its_signer_lowercased() {
        let collection = Uuid::new_v4();
        let (token, expires) = mint(&secret(), collection, SIGNER, now());
        assert_eq!(expires, now() + GRANT_TTL);
        assert!(token.starts_with("v1.") && token.len() < MAX_TOKEN);
        let grant = verify(&secret(), &token, now()).unwrap();
        assert_eq!(grant.collection(), collection);
        assert_eq!(grant.signer(), SIGNER.to_ascii_lowercase());
        let last = expires - TimeDelta::seconds(1);
        assert!(verify(&secret(), &token, last).is_ok());
        assert_eq!(
            verify(&secret(), &token, expires).unwrap_err(),
            Refusal::Expired
        );
    }

    #[test]
    fn another_secret_refuses_the_grant() {
        let (token, _) = mint(&secret(), Uuid::new_v4(), SIGNER, now());
        let other = Secret::from("example-secret-fedcba9876543210fedcba9876543210");
        assert_eq!(verify(&other, &token, now()).unwrap_err(), Refusal::Invalid);
    }

    #[test]
    fn a_changed_payload_or_a_payload_under_another_grants_mac_is_refused() {
        let (token, _) = mint(&secret(), Uuid::new_v4(), SIGNER, now());
        let p = parts(&token);
        let mut flipped = p[1].clone().into_bytes();
        flipped[3] = if flipped[3] == b'A' { b'B' } else { b'A' };
        let flipped = format!("v1.{}.{}", String::from_utf8(flipped).unwrap(), p[2]);
        assert_eq!(
            verify(&secret(), &flipped, now()).unwrap_err(),
            Refusal::Invalid
        );
        let (other, _) = mint(&secret(), Uuid::new_v4(), SIGNER, now());
        let swapped = format!("v1.{}.{}", parts(&other)[1], p[2]);
        assert_eq!(
            verify(&secret(), &swapped, now()).unwrap_err(),
            Refusal::Invalid
        );
    }

    #[test]
    fn a_later_expiry_written_into_the_payload_is_refused() {
        let (token, _) = mint(&secret(), Uuid::new_v4(), SIGNER, now());
        let p = parts(&token);
        let json = URL_SAFE_NO_PAD.decode(&p[1]).unwrap();
        let mut payload: Payload = serde_json::from_slice(&json).unwrap();
        payload.e += 3600;
        let longer = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&payload).unwrap());
        assert_eq!(
            verify(&secret(), &format!("v1.{longer}.{}", p[2]), now()).unwrap_err(),
            Refusal::Invalid
        );
    }

    #[test]
    fn malformed_tokens_are_invalid() {
        let (token, _) = mint(&secret(), Uuid::new_v4(), SIGNER, now());
        let p = parts(&token);
        for bad in [
            String::new(),
            "v1".to_string(),
            format!("v2.{}.{}", p[1], p[2]),
            format!("v1.{}", p[1]),
            format!("v1.{}.{}.{}", p[1], p[2], p[2]),
            format!("v1.{}.{}=", p[1], p[2]),
            format!("v1.{}.!!", p[1]),
            format!("v1.{}.{}", "a".repeat(MAX_TOKEN), p[2]),
        ] {
            assert_eq!(
                verify(&secret(), &bad, now()).unwrap_err(),
                Refusal::Invalid,
                "{bad}"
            );
        }
    }

    #[test]
    fn a_payload_that_names_no_lowercase_wallet_is_invalid_even_under_the_right_mac() {
        for signer in ["not-a-wallet", SIGNER] {
            let payload = URL_SAFE_NO_PAD.encode(
                serde_json::to_vec(&Payload {
                    c: Uuid::new_v4(),
                    s: signer.to_string(),
                    e: now().timestamp() + 60,
                })
                .unwrap(),
            );
            let tag = URL_SAFE_NO_PAD.encode(mac(&secret(), &payload).finalize().into_bytes());
            assert_eq!(
                verify(&secret(), &format!("v1.{payload}.{tag}"), now()).unwrap_err(),
                Refusal::Invalid,
                "{signer}"
            );
        }
    }

    #[test]
    fn the_secret_is_never_printed() {
        assert_eq!(format!("{:?}", secret()), "Secret(..)");
    }
}
