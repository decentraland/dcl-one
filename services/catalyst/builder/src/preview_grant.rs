//! Preview grants: a signer's read of one collection's item files, carried
//! in a URL instead of a signature (ADR `2026-12-08-builder-preview-read-grants`).
//!
//! A grant is a compact binary token: the signer's login delegation and a
//! grant message signed by its ephemeral key. [`verify`] rebuilds the auth
//! chain from it and checks it with [`dcl_auth::verify_login_chain`].

use alloy_primitives::Address;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, TimeDelta, Utc};
use dcl_auth::{AuthChain, AuthLink, AuthLinkType};
use uuid::Uuid;

/// The longest life a grant may claim.
pub const GRANT_TTL: TimeDelta = TimeDelta::minutes(10);
/// The longest token [`verify`] decodes: a full-form token whose login
/// payload is [`MAX_LOGIN_PAYLOAD`] bytes.
pub const MAX_TOKEN: usize = 576;
/// The longest `Expiration` literal a compact token carries.
pub const MAX_EXPIRATION: usize = 64;
/// The longest login payload a full-form token carries.
pub const MAX_LOGIN_PAYLOAD: usize = 256;
/// How far ahead of the node's clock a grant may say it was issued, in
/// seconds: the window a signed request's timestamp gets.
pub const CLOCK_SKEW: i64 = dcl_auth::signed_fetch::MAX_FUTURE_SKEW_SECS;

const COMPACT: u8 = 0x01;
const FULL: u8 = 0x02;
/// Bit 0 of a compact token's flags: the ephemeral address is EIP-55.
const CHECKSUMMED: u8 = 0x01;
const HEADER: usize = 174;
const GRANT_PURPOSE: &str = "Decentraland Builder Preview Grant v1";

/// A grant whose signatures verified and that had not expired when it was
/// read; only [`verify`] makes one.
#[derive(Debug)]
pub struct Grant {
    collection: Uuid,
    signer: String,
}

impl Grant {
    pub fn collection(&self) -> Uuid {
        self.collection
    }

    /// The lowercase address whose identity signed the grant.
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

/// The message an ephemeral key signs to grant `collection`'s files from
/// `issued` until `expires` (Unix seconds).
pub fn grant_message(collection: Uuid, issued: i64, expires: i64) -> String {
    format!(
        "{GRANT_PURPOSE}\nCollection: {}\nIssued: {issued}\nExpires: {expires}",
        collection.hyphenated()
    )
}

/// The login delegation a compact token's signer signed for `address`.
pub fn login_message(address: &str, expiration: &str) -> String {
    format!(
        "{}\nEphemeral address: {address}\nExpiration: {expiration}",
        dcl_auth::LOGIN_PURPOSE
    )
}

struct Token<'a> {
    kind: u8,
    checksummed: bool,
    collection: Uuid,
    issued: i64,
    ttl: i64,
    signer: &'a [u8],
    login_signature: &'a [u8],
    grant_signature: &'a [u8],
    /// The `Expiration` literal (compact) or the whole login payload (full).
    tail: &'a str,
}

fn parse(bytes: &[u8]) -> Option<Token<'_>> {
    let (header, rest) = bytes.split_at_checked(HEADER)?;
    let (kind, flags) = (header[0], header[1]);
    let tail = match kind {
        COMPACT if flags & !CHECKSUMMED == 0 => {
            let (&n, literal) = rest.split_first()?;
            let n = usize::from(n);
            if !(1..=MAX_EXPIRATION).contains(&n)
                || literal.len() != n
                || !literal.iter().all(|b| (0x20..=0x7e).contains(b))
            {
                return None;
            }
            literal
        }
        FULL if flags == 0 => {
            let (n, payload) = rest.split_at_checked(2)?;
            let n = usize::from(u16::from_be_bytes([n[0], n[1]]));
            if !(1..=MAX_LOGIN_PAYLOAD).contains(&n) || payload.len() != n {
                return None;
            }
            payload
        }
        _ => return None,
    };
    Some(Token {
        kind,
        checksummed: flags & CHECKSUMMED != 0,
        collection: Uuid::from_slice(&header[2..18]).ok()?,
        issued: i64::from(u32::from_be_bytes(header[18..22].try_into().ok()?)),
        ttl: i64::from(u16::from_be_bytes(header[22..24].try_into().ok()?)),
        signer: &header[24..44],
        login_signature: &header[44..109],
        grant_signature: &header[109..174],
        tail: std::str::from_utf8(tail).ok()?,
    })
}

fn signature_hex(bytes: &[u8]) -> String {
    format!("0x{}", hex::encode(bytes))
}

/// Whether `payload` is a delegation the builder's signed requests accept:
/// exactly three lines, no carriage return, and an expiration `Date.parse`
/// reads (the walk itself checks the rest).
fn strict_login(payload: &str) -> bool {
    let lines: Vec<&str> = payload.split('\n').collect();
    !payload.contains('\r')
        && lines.len() == 3
        && lines[2]
            .strip_prefix("Expiration: ")
            .is_some_and(|literal| dcl_auth::js_date::parse(literal).is_some())
}

/// The grant `token` carries at `now`: [`Refusal::Invalid`] for anything
/// that is not a token whose login and grant signatures verify,
/// [`Refusal::Expired`] for one that does from its expiry on.
pub fn verify(token: &str, now: DateTime<Utc>) -> Result<Grant, Refusal> {
    if token.len() > MAX_TOKEN {
        return Err(Refusal::Invalid);
    }
    let bytes = URL_SAFE_NO_PAD
        .decode(token)
        .map_err(|_| Refusal::Invalid)?;
    let t = parse(&bytes).ok_or(Refusal::Invalid)?;
    let now_s = now.timestamp();
    if t.ttl == 0 || t.ttl > GRANT_TTL.num_seconds() || t.issued > now_s + CLOCK_SKEW {
        return Err(Refusal::Invalid);
    }
    let expires = t.issued + t.ttl;
    let message = grant_message(t.collection, t.issued, expires);
    let grant_signature = signature_hex(t.grant_signature);
    let payload = if t.kind == COMPACT {
        let ephemeral = dcl_auth::recover_address(message.as_bytes(), &grant_signature)
            .map_err(|_| Refusal::Invalid)?;
        let ephemeral = if t.checksummed {
            ephemeral
                .parse::<Address>()
                .map_err(|_| Refusal::Invalid)?
                .to_checksum(None)
        } else {
            ephemeral
        };
        login_message(&ephemeral, t.tail)
    } else {
        t.tail.to_string()
    };
    if !strict_login(&payload) {
        return Err(Refusal::Invalid);
    }
    let signer = signature_hex(t.signer);
    let chain: AuthChain = vec![
        AuthLink {
            link_type: AuthLinkType::SIGNER,
            payload: signer.clone(),
            signature: None,
        },
        AuthLink {
            link_type: AuthLinkType::EcdsaEphemeral,
            payload,
            signature: Some(signature_hex(t.login_signature)),
        },
        AuthLink {
            link_type: AuthLinkType::EcdsaSignedEntity,
            payload: message.clone(),
            signature: Some(grant_signature),
        },
    ];
    dcl_auth::verify_login_chain(&chain, &message, Some(now.timestamp_millis()))
        .map_err(|_| Refusal::Invalid)?;
    // Checked after the signatures, so only a token its signer made is
    // told to sign another.
    if now_s >= expires {
        return Err(Refusal::Expired);
    }
    Ok(Grant {
        collection: t.collection,
        signer,
    })
}

#[cfg(test)]
pub(crate) mod testing {
    //! Builds tokens the way a client does, for the tests.

    use super::*;
    use dcl_auth::Wallet;

    #[derive(Clone, Copy, Debug)]
    pub(crate) enum Form {
        Lowercase,
        Checksummed,
        Full,
    }

    /// A token's fields before encoding, so a test can change one.
    #[derive(Clone)]
    pub(crate) struct Parts {
        pub kind: u8,
        pub flags: u8,
        pub collection: Uuid,
        pub issued: u32,
        pub ttl: u16,
        pub signer: [u8; 20],
        pub login_signature: [u8; 65],
        pub grant_signature: [u8; 65],
        pub tail: Vec<u8>,
    }

    impl Parts {
        pub(crate) fn bytes(&self) -> Vec<u8> {
            let mut out = vec![self.kind, self.flags];
            out.extend_from_slice(self.collection.as_bytes());
            out.extend_from_slice(&self.issued.to_be_bytes());
            out.extend_from_slice(&self.ttl.to_be_bytes());
            out.extend_from_slice(&self.signer);
            out.extend_from_slice(&self.login_signature);
            out.extend_from_slice(&self.grant_signature);
            if self.kind == FULL {
                let n = u16::try_from(self.tail.len()).unwrap();
                out.extend_from_slice(&n.to_be_bytes());
            } else {
                out.push(u8::try_from(self.tail.len()).unwrap());
            }
            out.extend_from_slice(&self.tail);
            out
        }

        pub(crate) fn token(&self) -> String {
            URL_SAFE_NO_PAD.encode(self.bytes())
        }
    }

    pub(crate) fn sig(wallet: &Wallet, message: &str) -> [u8; 65] {
        let hex = wallet.sign_message(message.as_bytes()).unwrap();
        alloy_primitives::hex::decode(hex)
            .unwrap()
            .try_into()
            .unwrap()
    }

    fn address_bytes(wallet: &Wallet) -> [u8; 20] {
        alloy_primitives::hex::decode(wallet.address())
            .unwrap()
            .try_into()
            .unwrap()
    }

    /// `root`'s login delegation `payload` to `ephemeral`, and a grant of
    /// `collection` from `issued` for `ttl` seconds, in the full form.
    pub(crate) fn full(
        root: &Wallet,
        ephemeral: &Wallet,
        collection: Uuid,
        issued: u32,
        ttl: u16,
        payload: &str,
    ) -> Parts {
        let message = grant_message(
            collection,
            issued.into(),
            i64::from(issued) + i64::from(ttl),
        );
        Parts {
            kind: FULL,
            flags: 0,
            collection,
            issued,
            ttl,
            signer: address_bytes(root),
            login_signature: sig(root, payload),
            grant_signature: sig(ephemeral, &message),
            tail: payload.as_bytes().to_vec(),
        }
    }

    /// The token a client makes for `root` delegating to `ephemeral` until
    /// `expiration`, in `form`.
    pub(crate) fn parts(
        root: &Wallet,
        ephemeral: &Wallet,
        collection: Uuid,
        issued: u32,
        ttl: u16,
        expiration: &str,
        form: Form,
    ) -> Parts {
        let lowercase = ephemeral.address();
        let address = match form {
            Form::Lowercase => lowercase,
            Form::Checksummed | Form::Full => {
                lowercase.parse::<Address>().unwrap().to_checksum(None)
            }
        };
        let payload = login_message(&address, expiration);
        let mut parts = full(root, ephemeral, collection, issued, ttl, &payload);
        if !matches!(form, Form::Full) {
            parts.kind = COMPACT;
            parts.flags = u8::from(matches!(form, Form::Checksummed));
            parts.tail = expiration.as_bytes().to_vec();
        }
        parts
    }
}

#[cfg(test)]
mod tests {
    use super::testing::{Form, Parts, full, parts, sig};
    use super::*;
    use dcl_auth::Wallet;

    const ROOT: &str = "0x1111111111111111111111111111111111111111111111111111111111111111";
    const EPHEMERAL: &str = "0x2222222222222222222222222222222222222222222222222222222222222222";
    const OTHER: &str = "0x3333333333333333333333333333333333333333333333333333333333333333";
    const ISSUED: u32 = 1_800_000_000;
    const EXPIRATION: &str = "2027-02-14T08:00:00.000Z";
    const FORMS: [Form; 3] = [Form::Lowercase, Form::Checksummed, Form::Full];

    fn wallet(key: &str) -> Wallet {
        Wallet::from_hex(key).unwrap()
    }

    fn at(seconds: i64) -> DateTime<Utc> {
        DateTime::from_timestamp(seconds, 0).unwrap()
    }

    fn now() -> DateTime<Utc> {
        at(ISSUED.into())
    }

    fn collection() -> Uuid {
        Uuid::parse_str("5b7e3c1a-9f42-4d8e-b6a1-0c2d3e4f5a6b").unwrap()
    }

    fn make(form: Form) -> Parts {
        parts(
            &wallet(ROOT),
            &wallet(EPHEMERAL),
            collection(),
            ISSUED,
            600,
            EXPIRATION,
            form,
        )
    }

    fn refused(parts: &Parts) -> Refusal {
        verify(&parts.token(), now()).unwrap_err()
    }

    #[test]
    fn every_form_verifies_with_its_collection_and_a_lowercase_signer() {
        for form in FORMS {
            let token = make(form).token();
            let grant = verify(&token, now()).unwrap_or_else(|e| panic!("{form:?}: {e:?}"));
            assert_eq!(grant.collection(), collection());
            assert_eq!(grant.signer(), wallet(ROOT).address());
            assert!(
                token
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
                "{token}"
            );
        }
        assert_eq!(make(Form::Lowercase).token().len(), 266);
        assert_eq!(make(Form::Checksummed).token().len(), 266);
    }

    #[test]
    fn a_grant_reads_until_its_ttl_and_no_longer_than_the_bound() {
        let token = make(Form::Lowercase).token();
        let issued = i64::from(ISSUED);
        assert!(verify(&token, at(issued + 599)).is_ok());
        assert_eq!(
            verify(&token, at(issued + 600)).unwrap_err(),
            Refusal::Expired
        );
        for ttl in [0, 601, u16::MAX] {
            let p = parts(
                &wallet(ROOT),
                &wallet(EPHEMERAL),
                collection(),
                ISSUED,
                ttl,
                EXPIRATION,
                Form::Lowercase,
            );
            assert_eq!(refused(&p), Refusal::Invalid, "{ttl}");
        }
    }

    #[test]
    fn a_grant_issued_up_to_the_skew_ahead_is_read_and_further_ahead_is_not() {
        let token = make(Form::Lowercase).token();
        let issued = i64::from(ISSUED);
        assert!(verify(&token, at(issued - CLOCK_SKEW)).is_ok());
        assert_eq!(
            verify(&token, at(issued - CLOCK_SKEW - 1)).unwrap_err(),
            Refusal::Invalid
        );
    }

    #[test]
    fn a_ttl_that_disagrees_with_the_signed_expiry_is_invalid() {
        let mut p = make(Form::Lowercase);
        p.ttl = 300;
        assert_eq!(refused(&p), Refusal::Invalid);
    }

    #[test]
    fn an_expired_delegation_makes_the_grant_invalid_not_expired() {
        for form in FORMS {
            let p = parts(
                &wallet(ROOT),
                &wallet(EPHEMERAL),
                collection(),
                ISSUED,
                600,
                "2027-01-15T08:00:00.000Z",
                form,
            );
            assert_eq!(at(ISSUED.into()).to_rfc3339(), "2027-01-15T08:00:00+00:00");
            assert_eq!(refused(&p), Refusal::Invalid, "{form:?}");
        }
    }

    #[test]
    fn a_wrong_casing_flag_is_invalid() {
        let mut lower = make(Form::Lowercase);
        lower.flags = CHECKSUMMED;
        assert_eq!(refused(&lower), Refusal::Invalid);
        let mut checksummed = make(Form::Checksummed);
        checksummed.flags = 0;
        assert_eq!(refused(&checksummed), Refusal::Invalid);
    }

    #[test]
    fn another_signer_or_another_expiration_literal_is_invalid() {
        for form in FORMS {
            let mut p = make(form);
            p.signer = alloy_primitives::hex::decode(wallet(OTHER).address())
                .unwrap()
                .try_into()
                .unwrap();
            assert_eq!(refused(&p), Refusal::Invalid, "{form:?}");
        }
        let mut p = make(Form::Lowercase);
        p.tail = b"2027-02-14T08:00:01.000Z".to_vec();
        assert_eq!(refused(&p), Refusal::Invalid);
    }

    #[test]
    fn a_grant_moved_to_another_collection_is_invalid() {
        for form in FORMS {
            let mut p = make(form);
            p.collection = Uuid::new_v4();
            assert_eq!(refused(&p), Refusal::Invalid, "{form:?}");
        }
    }

    #[test]
    fn a_grant_signed_by_a_key_the_signer_did_not_delegate_to_is_invalid() {
        for form in FORMS {
            let mut p = make(form);
            let message = grant_message(collection(), ISSUED.into(), i64::from(ISSUED) + 600);
            p.grant_signature = sig(&wallet(OTHER), &message);
            assert_eq!(refused(&p), Refusal::Invalid, "{form:?}");
        }
    }

    fn full_with(payload: &str) -> Parts {
        full(
            &wallet(ROOT),
            &wallet(EPHEMERAL),
            collection(),
            ISSUED,
            600,
            payload,
        )
    }

    #[test]
    fn a_full_payload_that_is_not_a_plain_login_is_invalid() {
        let address = wallet(EPHEMERAL).address();
        let login = login_message(&address, EXPIRATION);
        assert!(verify(&full_with(&login).token(), now()).is_ok());
        for payload in [
            format!(
                "Decentraland Scoped Login\nEphemeral address: {address}\nExpiration: {EXPIRATION}"
            ),
            format!("Something Else\nEphemeral address: {address}\nExpiration: {EXPIRATION}"),
            format!("{login}\nAnother line"),
            login.replace('\n', "\r\n"),
            format!("{login}\r"),
            // Read by the stored-entity parser, not by `Date.parse`.
            login.replace("Expiration: ", "Expiration: \u{85}"),
        ] {
            assert_eq!(
                verify(&full_with(&payload).token(), now()).err(),
                Some(Refusal::Invalid),
                "{payload:?}"
            );
        }
    }

    #[test]
    fn a_high_s_or_an_unknown_v_is_invalid_and_both_spellings_of_v_verify() {
        const N: [u8; 32] = [
            0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xfe, 0xba, 0xae, 0xdc, 0xe6, 0xaf, 0x48, 0xa0, 0x3b, 0xbf, 0xd2, 0x5e, 0x8c,
            0xd0, 0x36, 0x41, 0x41,
        ];
        let p = make(Form::Full);
        let mut high = p.clone();
        let mut borrow = 0i16;
        for i in (0..32).rev() {
            let d = i16::from(N[i]) - i16::from(p.grant_signature[32 + i]) - borrow;
            borrow = i16::from(d < 0);
            high.grant_signature[32 + i] = u8::try_from(d.rem_euclid(256)).unwrap();
        }
        high.grant_signature[64] = if p.grant_signature[64] == 27 { 28 } else { 27 };
        assert_eq!(refused(&high), Refusal::Invalid);
        let mut two = p.clone();
        two.grant_signature[64] = 2;
        assert_eq!(refused(&two), Refusal::Invalid);
        let mut zero_based = p.clone();
        zero_based.grant_signature[64] -= 27;
        zero_based.login_signature[64] -= 27;
        assert!(verify(&zero_based.token(), now()).is_ok());
        assert!(verify(&p.token(), now()).is_ok());
    }

    #[test]
    fn malformed_tokens_are_invalid() {
        let good = make(Form::Lowercase);
        let token = good.token();
        let bytes = good.bytes();
        let with = |change: &dyn Fn(&mut Vec<u8>)| {
            let mut b = bytes.clone();
            change(&mut b);
            URL_SAFE_NO_PAD.encode(b)
        };
        let mut non_canonical = token.clone().into_bytes();
        // 199 bytes leave 2 spare bits in the last character; set one.
        let last = non_canonical.pop().unwrap();
        let alphabet = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        let index = alphabet.iter().position(|c| *c == last).unwrap();
        non_canonical.push(alphabet[index ^ 1]);
        let full = make(Form::Full);
        let mut full_flags = full.clone();
        full_flags.flags = 1;
        let mut not_utf8 = full.clone();
        not_utf8.tail[0] = 0xff;
        let mut empty_literal = good.clone();
        empty_literal.tail.clear();
        let mut long_literal = good.clone();
        long_literal.tail = vec![b'1'; MAX_EXPIRATION + 1];
        let mut control = good.clone();
        control.tail[3] = b'\n';
        let mut long_payload = full.clone();
        long_payload.tail = vec![b'a'; MAX_LOGIN_PAYLOAD + 1];
        let mut empty_payload = full.clone();
        empty_payload.tail.clear();
        for (label, bad) in [
            ("empty", String::new()),
            ("too long", "A".repeat(MAX_TOKEN + 1)),
            ("padding", format!("{token}=")),
            (
                "non-canonical trailing bits",
                String::from_utf8(non_canonical).unwrap(),
            ),
            (
                "standard alphabet",
                token.replace('-', "+").replace('_', "/") + "+",
            ),
            ("kind 0", with(&|b| b[0] = 0)),
            ("kind 3", with(&|b| b[0] = 3)),
            ("kind 4", with(&|b| b[0] = 4)),
            ("kind 255", with(&|b| b[0] = 255)),
            ("template bits", with(&|b| b[1] = 0b10)),
            ("short header", with(&|b| b.truncate(HEADER - 1))),
            ("header only", with(&|b| b.truncate(HEADER))),
            ("trailing byte", with(&|b| b.push(b'Z'))),
            (
                "missing byte",
                with(&|b| {
                    b.pop();
                }),
            ),
            ("full with flags", full_flags.token()),
            ("full not utf-8", not_utf8.token()),
            ("literal of 0", empty_literal.token()),
            ("literal over the bound", long_literal.token()),
            ("control character", control.token()),
            ("payload over the bound", long_payload.token()),
            ("payload of 0", empty_payload.token()),
        ] {
            assert_eq!(
                verify(&bad, now()).unwrap_err(),
                Refusal::Invalid,
                "{label}"
            );
        }
        assert!(long_payload.token().len() > MAX_TOKEN - 4);
    }

    #[test]
    fn contract_wallet_kinds_are_reserved() {
        for kind in [3, 4] {
            let mut p = make(Form::Full);
            p.kind = kind;
            assert_eq!(refused(&p), Refusal::Invalid, "{kind}");
        }
    }

    #[test]
    fn the_longest_full_token_fits_the_bound() {
        let mut p = make(Form::Full);
        p.tail = vec![b'a'; MAX_LOGIN_PAYLOAD];
        assert_eq!(p.token().len(), MAX_TOKEN);
    }

    /// The properties that keep the grant message apart from every other
    /// message an ephemeral key signs (ADR, "What an ephemeral key signs").
    #[test]
    fn the_grant_message_is_no_other_signed_message() {
        let message = grant_message(collection(), ISSUED.into(), i64::from(ISSUED) + 600);
        assert!(!message.starts_with("dcl-"), "comms challenges");
        assert!(
            message.starts_with(|c: char| c.is_ascii_uppercase()),
            "signed fetch lowercases its method"
        );
        let colons: Vec<usize> = message.match_indices(':').map(|(i, _)| i).collect();
        assert!(!colons.is_empty());
        for i in &colons {
            assert_eq!(
                &message[i + 1..i + 2],
                " ",
                "signed fetch's fields are not spaced"
            );
        }
        for pair in colons.windows(2) {
            let between = &message[pair[0] + 1..pair[1]];
            assert!(
                !between.bytes().all(|b| b.is_ascii_digit()),
                "a signed fetch timestamp between two colons"
            );
        }
        assert!(!message.contains('{'), "signed fetch metadata");
        assert!(dcl_auth::parse_ephemeral_payload(&message).is_err());
        assert!(!message.starts_with(dcl_auth::LOGIN_PURPOSE));
    }
}

#[cfg(test)]
mod vectors {
    use super::testing::{Form, Parts, full, parts};
    use super::*;
    use dcl_auth::Wallet;
    use serde_json::Value;

    const VECTORS: &str = include_str!("tests/preview-grant-vectors.json");

    fn form(name: &str) -> Form {
        match name {
            "compact-lowercase" => Form::Lowercase,
            "compact-checksummed" => Form::Checksummed,
            "full" => Form::Full,
            other => panic!("unknown form {other}"),
        }
    }

    fn build(case: &Value) -> Parts {
        let key = |k: &str| Wallet::from_hex(case[k].as_str().unwrap()).unwrap();
        let collection = Uuid::parse_str(case["collection"].as_str().unwrap()).unwrap();
        let issued = u32::try_from(case["issued"].as_u64().unwrap()).unwrap();
        let ttl = u16::try_from(case["ttl"].as_u64().unwrap()).unwrap();
        let mut p = match case["loginPayload"].as_str() {
            Some(payload) if case["form"] == "full" => full(
                &key("rootKey"),
                &key("ephemeralKey"),
                collection,
                issued,
                ttl,
                payload,
            ),
            _ => parts(
                &key("rootKey"),
                &key("ephemeralKey"),
                collection,
                issued,
                ttl,
                case["expiration"].as_str().unwrap(),
                form(case["form"].as_str().unwrap()),
            ),
        };
        if let Some(kind) = case["kind"].as_u64() {
            p.kind = u8::try_from(kind).unwrap();
        }
        p
    }

    fn at(case: &Value) -> DateTime<Utc> {
        DateTime::from_timestamp(case["now"].as_i64().unwrap(), 0).unwrap()
    }

    /// The vectors a client must reproduce byte for byte.
    #[test]
    fn the_fixed_vectors_are_reproduced_and_verify_as_recorded() {
        let vectors: Value = serde_json::from_str(VECTORS).unwrap();
        for case in vectors["valid"].as_array().unwrap() {
            let name = &case["name"];
            let p = build(case);
            let issued = i64::from(p.issued);
            let message = grant_message(p.collection, issued, issued + i64::from(p.ttl));
            assert_eq!(case["grantMessage"], message, "{name}");
            if case["form"] != "full" {
                let root = Wallet::from_hex(case["ephemeralKey"].as_str().unwrap()).unwrap();
                let address = if case["form"] == "compact-checksummed" {
                    root.address().parse::<Address>().unwrap().to_checksum(None)
                } else {
                    root.address()
                };
                assert_eq!(
                    case["loginPayload"],
                    login_message(&address, case["expiration"].as_str().unwrap()),
                    "{name}"
                );
            }
            assert_eq!(case["token"], p.token(), "{name}");
            let grant = verify(case["token"].as_str().unwrap(), at(case)).unwrap();
            assert_eq!(case["signer"], grant.signer(), "{name}");
            assert_eq!(case["collection"], grant.collection().to_string(), "{name}");
        }
        for case in vectors["invalid"].as_array().unwrap() {
            let name = &case["name"];
            assert_eq!(case["token"], build(case).token(), "{name}");
            let refusal = match verify(case["token"].as_str().unwrap(), at(case)) {
                Err(Refusal::Invalid) => "invalid",
                Err(Refusal::Expired) => "expired",
                Ok(_) => "verified",
            };
            assert_eq!(case["refusal"], refusal, "{name}");
        }
    }
}
