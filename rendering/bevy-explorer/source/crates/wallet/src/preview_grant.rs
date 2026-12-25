//! Builder preview grants: the token that reads one collection's draft item files, signed by the
//! session's ephemeral key (ADR `2026-12-08-builder-preview-read-grants`).

use std::str::FromStr;

use alloy_core::primitives::{hex, Address};
use alloy_signer::{Error as WalletError, Signature};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use common::structs::ChainLink;
use uuid::Uuid;

use crate::Wallet;

/// The longest life the node accepts for a grant, in seconds: the life the Explorer signs.
pub const MAX_TTL: u16 = 600;
/// The longest token the node decodes.
const MAX_TOKEN: usize = 576;

const COMPACT: u8 = 0x01;
const FULL: u8 = 0x02;
const CHECKSUMMED: u8 = 0x01;
const MAX_EXPIRATION: usize = 64;
const MAX_LOGIN_PAYLOAD: usize = 256;
const LOGIN_PURPOSE: &str = "Decentraland Login";
const GRANT_PURPOSE: &str = "Decentraland Builder Preview Grant v1";

#[derive(Debug)]
pub enum GrantError {
    /// The account has no delegation to carry (a keyless guest).
    NoDelegate,
    /// The chain is not one login delegation to an ECDSA ephemeral key (a contract wallet, a
    /// multi-step delegation) or its payload fits no token form.
    Unsupported,
    /// The login delegation has expired: the account signs in again.
    LoginExpired,
    Sign(WalletError),
}

impl std::fmt::Display for GrantError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoDelegate => f.write_str("the account has no login delegation"),
            Self::Unsupported => f.write_str("the account's delegation fits no grant token"),
            Self::LoginExpired => f.write_str("the account's login delegation has expired"),
            Self::Sign(e) => write!(f, "signing the grant failed: {e}"),
        }
    }
}

impl std::error::Error for GrantError {}

/// The message the ephemeral key signs to grant `collection` from `issued` to `expires`.
fn grant_message(collection: Uuid, issued: u32, expires: u64) -> String {
    format!(
        "{GRANT_PURPOSE}\nCollection: {}\nIssued: {issued}\nExpires: {expires}",
        collection.hyphenated()
    )
}

/// The payload of a login delegation's `ECDSA_EPHEMERAL` link, which nodes rebuild byte for byte.
pub(crate) fn login_message(address: &str, expiration: &str) -> String {
    format!("{LOGIN_PURPOSE}\nEphemeral address: {address}\nExpiration: {expiration}")
}

fn signature_bytes(hex_signature: &str) -> Option<[u8; 65]> {
    hex::decode(hex_signature).ok()?.try_into().ok()
}

/// How the login delegation travels: rebuilt by the node from the recovered ephemeral address
/// and the expiration literal (compact), or whole (full).
#[derive(Debug, PartialEq, Eq)]
enum Tail<'a> {
    Compact {
        checksummed: bool,
        expiration: &'a str,
    },
    Full(&'a str),
}

fn tail_for<'a>(payload: &'a str, ephemeral: Address) -> Option<Tail<'a>> {
    let lines: Vec<&str> = payload.split('\n').collect();
    if payload.contains('\r') || lines.len() != 3 {
        return None;
    }
    if let Some(expiration) = lines[2].strip_prefix("Expiration: ") {
        let printable = (1..=MAX_EXPIRATION).contains(&expiration.len())
            && expiration.bytes().all(|b| (0x20..=0x7e).contains(&b));
        if printable {
            for (checksummed, address) in [
                (false, format!("{ephemeral:#x}")),
                (true, ephemeral.to_checksum(None)),
            ] {
                if payload == login_message(&address, expiration) {
                    return Some(Tail::Compact {
                        checksummed,
                        expiration,
                    });
                }
            }
        }
    }
    (payload.len() <= MAX_LOGIN_PAYLOAD).then_some(Tail::Full(payload))
}

struct Parts<'a> {
    collection: Uuid,
    issued: u32,
    ttl: u16,
    signer: Address,
    login_signature: [u8; 65],
    grant_signature: [u8; 65],
    tail: Tail<'a>,
}

fn encode(parts: &Parts) -> String {
    let (kind, flags) = match parts.tail {
        Tail::Compact { checksummed, .. } => (COMPACT, if checksummed { CHECKSUMMED } else { 0 }),
        Tail::Full(_) => (FULL, 0),
    };
    let mut out = vec![kind, flags];
    out.extend_from_slice(parts.collection.as_bytes());
    out.extend_from_slice(&parts.issued.to_be_bytes());
    out.extend_from_slice(&parts.ttl.to_be_bytes());
    out.extend_from_slice(parts.signer.as_slice());
    out.extend_from_slice(&parts.login_signature);
    out.extend_from_slice(&parts.grant_signature);
    match parts.tail {
        Tail::Compact { expiration, .. } => {
            // bounded by `tail_for`
            out.push(expiration.len() as u8);
            out.extend_from_slice(expiration.as_bytes());
        }
        Tail::Full(payload) => {
            out.extend_from_slice(&(payload.len() as u16).to_be_bytes());
            out.extend_from_slice(payload.as_bytes());
        }
    }
    URL_SAFE_NO_PAD.encode(out)
}

fn delegation(
    root: Option<Address>,
    delegates: &[ChainLink],
) -> Result<(Address, ChainLink), GrantError> {
    let signer = root.ok_or(GrantError::NoDelegate)?;
    match delegates {
        [] => Err(GrantError::NoDelegate),
        [link] if link.ty == "ECDSA_EPHEMERAL" && signature_bytes(&link.signature).is_some() => {
            Ok((signer, link.clone()))
        }
        _ => Err(GrantError::Unsupported),
    }
}

/// When a login delegation's payload says it expires, in Unix seconds.
fn login_expiration(payload: &str) -> Option<i64> {
    let at = payload
        .lines()
        .find_map(|line| line.strip_prefix("Expiration: "))?;
    chrono::DateTime::parse_from_rfc3339(at.trim())
        .ok()
        .map(|at| at.timestamp())
}

/// Whether `wallet`'s identity has the shape a grant carries and its login still holds at `now`
/// (Unix seconds), before anything is asked or signed.
pub async fn supported(wallet: &Wallet, now: i64) -> Result<(), GrantError> {
    let read = wallet.0.read().await;
    let (_, delegate) = delegation(read.root_address, &read.delegates)?;
    if login_expiration(&delegate.payload).is_some_and(|at| at <= now) {
        return Err(GrantError::LoginExpired);
    }
    Ok(())
}

/// Signs a grant of `collection` from `issued` (Unix seconds) for `ttl` seconds with `wallet`'s
/// ephemeral key and encodes it as the node reads it.
pub async fn build(
    wallet: &Wallet,
    collection: Uuid,
    issued: u32,
    ttl: u16,
) -> Result<String, GrantError> {
    let ttl = ttl.clamp(1, MAX_TTL);
    let (signer, delegate) = {
        let read = wallet.0.read().await;
        delegation(read.root_address, &read.delegates)?
    };
    // the node would refuse it with the same answer as a grant out of its clock's window
    if login_expiration(&delegate.payload).is_some_and(|at| at <= i64::from(issued)) {
        return Err(GrantError::LoginExpired);
    }
    let login_signature = signature_bytes(&delegate.signature).ok_or(GrantError::Unsupported)?;
    let message = grant_message(collection, issued, u64::from(issued) + u64::from(ttl));
    let chain = wallet
        .sign_message(message.clone())
        .await
        .map_err(GrantError::Sign)?;
    let grant_signature = chain
        .0
        .last()
        .and_then(|link| signature_bytes(&link.signature))
        .ok_or(GrantError::Unsupported)?;
    // the node recovers the ephemeral address the same way to rebuild a compact delegation
    let ephemeral = Signature::from_str(&hex::encode_prefixed(grant_signature))
        .and_then(|s| s.recover_address_from_msg(message.as_bytes()))
        .map_err(|_| GrantError::Unsupported)?;
    let tail = tail_for(&delegate.payload, ephemeral).ok_or(GrantError::Unsupported)?;
    let token = encode(&Parts {
        collection,
        issued,
        ttl,
        signer,
        login_signature,
        grant_signature,
        tail,
    });
    if token.len() > MAX_TOKEN {
        return Err(GrantError::Unsupported);
    }
    Ok(token)
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use alloy_signer::SignerSync;
    use alloy_signer_local::PrivateKeySigner;
    use serde_json::Value;

    use super::*;
    use crate::remote_signer::{self, set_remote_sign};

    const VECTORS: &str = include_str!(concat!(
        env!("DCL_ONE_ROOT"),
        "/services/catalyst/builder/src/tests/preview-grant-vectors.json"
    ));

    fn key(hex: &str) -> PrivateKeySigner {
        PrivateKeySigner::from_str(hex.trim_start_matches("0x")).unwrap()
    }

    fn link(root: &PrivateKeySigner, ty: &str, payload: &str) -> ChainLink {
        let signature = root.sign_message_sync(payload.as_bytes()).unwrap();
        ChainLink {
            ty: ty.to_owned(),
            payload: payload.to_owned(),
            signature: hex::encode_prefixed(signature.as_bytes()),
        }
    }

    fn wallet_with(
        root: &PrivateKeySigner,
        ephemeral: PrivateKeySigner,
        links: Vec<ChainLink>,
    ) -> Wallet {
        let mut wallet = Wallet::default();
        wallet.finalize(root.address(), ephemeral, links, false);
        wallet
    }

    fn vectors() -> Value {
        serde_json::from_str(VECTORS).unwrap()
    }

    fn case(name: &str) -> Value {
        vectors()["valid"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == name)
            .unwrap()
            .clone()
    }

    fn fields(case: &Value) -> (PrivateKeySigner, PrivateKeySigner, Uuid, u32, u16, String) {
        (
            key(case["rootKey"].as_str().unwrap()),
            key(case["ephemeralKey"].as_str().unwrap()),
            Uuid::parse_str(case["collection"].as_str().unwrap()).unwrap(),
            u32::try_from(case["issued"].as_u64().unwrap()).unwrap(),
            u16::try_from(case["ttl"].as_u64().unwrap()).unwrap(),
            case["loginPayload"].as_str().unwrap().to_owned(),
        )
    }

    fn built(
        wallet: &Wallet,
        collection: Uuid,
        issued: u32,
        ttl: u16,
    ) -> Result<String, GrantError> {
        async_std::task::block_on(build(wallet, collection, issued, ttl))
    }

    #[test]
    fn the_compact_vectors_are_reproduced() {
        for name in ["compact-lowercase", "compact-checksummed"] {
            let case = case(name);
            let (root, ephemeral, collection, issued, ttl, payload) = fields(&case);
            assert_eq!(
                grant_message(collection, issued, u64::from(issued) + u64::from(ttl)),
                case["grantMessage"].as_str().unwrap()
            );
            let wallet = wallet_with(
                &root,
                ephemeral,
                vec![link(&root, "ECDSA_EPHEMERAL", &payload)],
            );
            let token = built(&wallet, collection, issued, ttl).unwrap();
            assert_eq!(token, case["token"].as_str().unwrap(), "{name}");
            assert_eq!(
                format!("{:#x}", root.address()),
                case["signer"].as_str().unwrap()
            );
        }
    }

    #[test]
    fn the_full_vector_is_reproduced_by_the_full_encoder() {
        let case = case("full");
        let (root, ephemeral, collection, issued, ttl, payload) = fields(&case);
        let message = grant_message(collection, issued, u64::from(issued) + u64::from(ttl));
        let token = encode(&Parts {
            collection,
            issued,
            ttl,
            signer: root.address(),
            login_signature: root
                .sign_message_sync(payload.as_bytes())
                .unwrap()
                .as_bytes(),
            grant_signature: ephemeral
                .sign_message_sync(message.as_bytes())
                .unwrap()
                .as_bytes(),
            tail: Tail::Full(&payload),
        });
        assert_eq!(token, case["token"].as_str().unwrap());
    }

    #[test]
    fn a_long_expiration_literal_travels_in_the_full_form() {
        let case = case("compact-lowercase");
        let (root, ephemeral, collection, issued, ttl, _) = fields(&case);
        let address = format!("{:#x}", ephemeral.address());
        let payload = login_message(&address, &"9".repeat(MAX_EXPIRATION + 1));
        let wallet = wallet_with(
            &root,
            ephemeral,
            vec![link(&root, "ECDSA_EPHEMERAL", &payload)],
        );
        let token = built(&wallet, collection, issued, ttl).unwrap();
        assert!(token.starts_with("Ag"), "{token}");
        assert!(token.len() <= MAX_TOKEN);
    }

    #[test]
    fn an_expired_login_is_refused_before_anything_is_signed() {
        let case = case("compact-lowercase");
        let (root, ephemeral, collection, issued, ttl, _) = fields(&case);
        let address = format!("{:#x}", ephemeral.address());
        let payload = login_message(&address, "2020-01-01T00:00:00.000Z");
        let wallet = wallet_with(
            &root,
            ephemeral,
            vec![link(&root, "ECDSA_EPHEMERAL", &payload)],
        );
        assert!(matches!(
            built(&wallet, collection, issued, ttl),
            Err(GrantError::LoginExpired)
        ));
        // checked before the access request too, which an expired login would get refused
        assert!(matches!(
            async_std::task::block_on(supported(&wallet, i64::from(issued))),
            Err(GrantError::LoginExpired)
        ));
    }

    #[test]
    fn chains_that_fit_no_token_are_refused() {
        let case = case("compact-lowercase");
        let (root, _, collection, issued, ttl, payload) = fields(&case);
        let ephemeral = || key(case["ephemeralKey"].as_str().unwrap());
        let refused = |links: Vec<ChainLink>| {
            built(
                &wallet_with(&root, ephemeral(), links),
                collection,
                issued,
                ttl,
            )
            .unwrap_err()
        };
        assert!(matches!(refused(vec![]), GrantError::NoDelegate));
        let good = link(&root, "ECDSA_EPHEMERAL", &payload);
        for links in [
            vec![good.clone(), good.clone()],
            vec![link(&root, "ECDSA_EIP_1654_EPHEMERAL", &payload)],
            vec![link(
                &root,
                "ECDSA_EPHEMERAL",
                &payload.replace('\n', "\r\n"),
            )],
            vec![link(
                &root,
                "ECDSA_EPHEMERAL",
                &format!("{payload}\nAnother line"),
            )],
            vec![link(
                &root,
                "ECDSA_EPHEMERAL",
                &format!(
                    "{LOGIN_PURPOSE}\nEphemeral address: x\nExpiration: {}",
                    "a".repeat(300)
                ),
            )],
            vec![ChainLink {
                signature: "0x1234".into(),
                ..good.clone()
            }],
        ] {
            assert!(matches!(refused(links), GrantError::Unsupported));
        }
    }

    #[test]
    fn a_remote_signer_builds_the_same_token_as_a_local_one() {
        let case = case("compact-lowercase");
        let (root, _, collection, issued, ttl, _) = fields(&case);
        let ephemeral = key(remote_signer::tests::KEY);
        let payload = login_message(
            &format!("{:#x}", ephemeral.address()),
            "2027-02-14T08:00:00.000Z",
        );
        let links = vec![link(&root, "ECDSA_EPHEMERAL", &payload)];
        set_remote_sign(remote_signer::tests::local_sign);
        let mut remote = Wallet::default();
        remote.finalize_remote(root.address(), ephemeral.address(), links.clone(), false);
        let local = wallet_with(&root, ephemeral, links);
        assert_eq!(
            built(&remote, collection, issued, ttl).unwrap(),
            built(&local, collection, issued, ttl).unwrap()
        );
    }
}
