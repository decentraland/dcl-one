//! Online certificate status for production StoreKit signatures.
//! Only a previously authenticated Apple chain can reach the responder.
//! The request contains certificate identifiers, never the purchase.
use super::errors::ApiError;
use crate::http::Outbound;
use anyhow::{Context, Result, ensure};
use openssl::{
    hash::MessageDigest,
    ocsp::{OcspCertId, OcspCertStatus, OcspFlag, OcspRequest, OcspResponse, OcspResponseStatus},
    stack::Stack,
    x509::{X509, X509Ref, store::X509StoreBuilder},
};
use std::time::Duration;
use tokio::sync::Semaphore;

static SLOTS: Semaphore = Semaphore::const_new(8);
const DEADLINE: Duration = Duration::from_secs(5);
const MAX_RESPONSE: usize = 64 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Chain {
    pub leaf: Vec<u8>,
    pub issuer: Vec<u8>,
    pub root: Vec<u8>,
}

impl Chain {
    async fn check(&self, http: &Outbound) -> Result<()> {
        let leaf = X509::from_der(&self.leaf)?;
        let issuer = X509::from_der(&self.issuer)?;
        let root = X509::from_der(&self.root)?;
        tokio::try_join!(
            check_one(http, &leaf, &issuer, &root),
            check_one(http, &issuer, &root, &root),
        )?;
        Ok(())
    }
}

pub(super) async fn check(
    http: &Outbound,
    outer: &Chain,
    inner: Option<&Chain>,
) -> Result<(), ApiError> {
    let unavailable =
        || ApiError::service_unavailable("Apple signing certificate status unavailable");
    let _slot = SLOTS.try_acquire().map_err(|_| {
        tracing::warn!("App Store certificate status checks at capacity");
        unavailable()
    })?;
    let checks = async {
        outer.check(http).await?;
        if let Some(other) = inner.filter(|chain| *chain != outer) {
            other.check(http).await?;
        }
        Ok::<(), anyhow::Error>(())
    };
    match tokio::time::timeout(DEADLINE, checks).await {
        Ok(Ok(())) => return Ok(()),
        Ok(Err(error)) => {
            tracing::warn!(error = %error, "App Store certificate status check failed")
        }
        Err(_) => tracing::warn!("App Store certificate status check timed out"),
    }
    Err(unavailable())
}

fn allowed(url: &url::Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.host_str() == Some("ocsp.apple.com")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
}

async fn check_one(
    http: &Outbound,
    subject: &X509Ref,
    issuer: &X509Ref,
    root: &X509Ref,
) -> Result<()> {
    let responder = subject
        .ocsp_responders()?
        .iter()
        .filter_map(|s| url::Url::parse(s).ok())
        .find(allowed)
        .context("missing Apple OCSP endpoint")?;
    let mut request = OcspRequest::new()?;
    // SHA-1 identifies the issuer in the OCSP request. Response authentication
    // uses the issuer's signature or its authorized responder's signature.
    request.add_id(OcspCertId::from_cert(
        MessageDigest::sha1(),
        subject,
        issuer,
    )?)?;
    let response = http
        .post(responder)
        .max_redirects(0)
        .header("Content-Type", "application/ocsp-request")
        .header("Accept", "application/ocsp-response")
        .timeout(DEADLINE)
        .body(request.to_der()?)
        .send()
        .await?;
    ensure!(
        response.status() == reqwest::StatusCode::OK,
        "OCSP HTTP status {}",
        response.status()
    );
    let body = crate::http::read_body_capped(response, MAX_RESPONSE).await?;
    verify(&body, subject, issuer, root)
}

fn verify(body: &[u8], subject: &X509Ref, issuer: &X509Ref, root: &X509Ref) -> Result<()> {
    let response = OcspResponse::from_der(body)?;
    ensure!(response.status() == OcspResponseStatus::SUCCESSFUL);
    let signed = response.basic()?;
    let mut trust = X509StoreBuilder::new()?;
    trust.add_cert(root.to_owned())?;
    let mut issuers = Stack::new()?;
    issuers.push(issuer.to_owned())?;
    signed.verify(&issuers, &trust.build(), OcspFlag::NO_EXPLICIT)?;
    let id = OcspCertId::from_cert(MessageDigest::sha1(), subject, issuer)?;
    let state = signed
        .find_status(&id)
        .context("missing certificate status")?;
    ensure!(
        state.status != OcspCertStatus::REVOKED,
        "signing certificate revoked"
    );
    ensure!(
        state.status == OcspCertStatus::GOOD,
        "unknown signing certificate status"
    );
    ensure!(state.next_update().is_some(), "missing OCSP nextUpdate");
    state.check_validity(60, Some(7 * 24 * 3600))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_apple_responders_are_allowed() {
        assert!(allowed(
            &url::Url::parse("http://ocsp.apple.com/path").unwrap()
        ));
        for url in [
            "http://ocsp.apple.com.invalid/",
            "http://ocsp.apple.com@localhost/",
            "https://ocsp.apple.com:4000/",
            "file:///ocsp.apple.com",
            "http://127.0.0.1/",
        ] {
            assert!(!allowed(&url::Url::parse(url).unwrap()));
        }
    }

    // Generate proofs at test time so the verifier always uses the real clock.
    #[cfg(unix)]
    #[test]
    fn only_a_current_signed_good_response_for_this_certificate_is_accepted() {
        use std::{fs, os::unix::fs::DirBuilderExt, process::Command};
        let dir = std::env::temp_dir().join(format!("ocsp-{}", uuid::Uuid::new_v4()));
        fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        let fixture=Command::new("sh").current_dir(&dir).arg("-c").arg(r#"
set -eu
umask 077
trap 'rm -f ca.key leaf.key' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -subj /CN=Issuer -keyout ca.key -out ca.pem -days 3 -addext basicConstraints=critical,CA:TRUE
openssl req -new -newkey rsa:2048 -nodes -subj /CN=Leaf -keyout leaf.key -out leaf.csr
openssl x509 -req -in leaf.csr -CA ca.pem -CAkey ca.key -set_serial 1234 -days 2 -out leaf.pem
printf 'V\t490101000000Z\t\t04D2\tunknown\t/CN=Leaf\n' > good
printf 'R\t490101000000Z\t200101000000Z\t04D2\tunknown\t/CN=Leaf\n' > revoked
: > unknown
for k in good revoked unknown; do
    openssl ocsp -issuer ca.pem -cert leaf.pem -no_nonce -index "$k" -rsigner ca.pem -rkey ca.key -CA ca.pem -ndays 1 -respout "$k.der"
done
openssl ocsp -issuer ca.pem -cert leaf.pem -no_nonce -index good -rsigner ca.pem -rkey ca.key -CA ca.pem -respout missing.der
"#).output().unwrap();
        assert!(
            fixture.status.success(),
            "{}",
            String::from_utf8_lossy(&fixture.stderr)
        );
        let read = |name: &str| fs::read(dir.join(name)).unwrap();
        let ca = X509::from_pem(&read("ca.pem")).unwrap();
        let leaf = X509::from_pem(&read("leaf.pem")).unwrap();
        for name in ["good", "revoked", "unknown", "missing"] {
            let mut proof = read(&format!("{name}.der"));
            assert_eq!(
                verify(&proof, &leaf, &ca, &ca).is_ok(),
                name == "good",
                "{name}"
            );
            assert!(verify(&proof, &ca, &ca, &ca).is_err());
            proof[30] ^= 1;
            assert!(verify(&proof, &leaf, &ca, &ca).is_err());
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn a_chain_without_status_evidence_fails_closed() {
        let c = crate::credits::apple::testkit::chain(Default::default());
        let chain = Chain {
            leaf: c.leaf,
            issuer: c.intermediate,
            root: c.root,
        };
        assert!(check(&Outbound::for_tests(), &chain, None).await.is_err());
    }
}
