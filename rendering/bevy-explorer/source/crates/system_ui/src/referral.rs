//! A new account's referral registration: once the account's first profile is published, `POST /v1/referral-progress {"referrer"}` attributes it to the inviter this launch
//! carries, then `PATCH /v1/referral-progress` marks the invited player signed up.
//!
//! The inviter comes from the launch: `--referrer` (the launcher forwards the download link's), or
//! on web the entry url's. Anything but `0x` and 40 hex digits is none.
//!
//! Without an inviter nothing is sent: an account made here without one has no referral to mark.
//! Nothing is sent either for an account whose profile read failed (it may not be new), nor for
//! one Decentraland's peer, in the environment the requests go to ([`dao_peer_for`]), does not
//! answer its profile not-found for (a 404 whose `message` or `error` says "profile not found"):
//! the catalyst that answered the login may not hold an established account's older profile. The
//! login task asks it ([`confirm_new`]) before the login completes, so before the account's first
//! profile can be published and served there.
//!
//! Best effort and once per new account: nothing here fails onboarding. The first client-login
//! report waits until both requests are answered: a login reported before the referral exists
//! counts no day.

use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

use bevy::{
    prelude::*,
    tasks::{IoTaskPool, Task},
};
use bevy_console::ConsoleCommand;
use common::{
    base_domain::{self, Service},
    util::{reqwest_client, TaskCompat, TaskExt},
};
use comms::profile::CurrentUserProfile;
use console::{AddDebugSection, DebugSection, DoAddConsoleCommand};
use wallet::Wallet;

/// Each request, signing included.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

pub(crate) struct ReferralPlugin;

impl Plugin for ReferralPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<LaunchReferrer>()
            .init_resource::<ReferralRegistration>()
            .add_systems(Update, drive)
            .add_console_command::<ReferralDebug, _>(debug)
            .add_debug_section(DebugSection {
                title: "Referral registration",
                query: "/referral_state",
                fields: &[
                    ("Inviter known", "referrerKnown"),
                    ("Awaiting first profile", "awaiting"),
                    ("Request in flight", "inFlight"),
                    ("Attribution (POST)", "post"),
                    ("Signed up (PATCH)", "patch"),
                ],
                actions: &[],
                inputs: &[],
            });
    }
}

/// The inviter this launch carries, validated.
#[derive(Resource, Default, Clone, Debug, PartialEq, Eq)]
pub struct LaunchReferrer(Option<String>);

impl LaunchReferrer {
    pub fn from_option(raw: Option<&str>) -> Self {
        Self(raw.and_then(parse_referrer))
    }

    pub(crate) fn address(&self) -> Option<&str> {
        self.0.as_deref()
    }
}

/// An inviter: exactly a wallet address (`0x` or `0X` and 40 hex digits), lowercased.
fn parse_referrer(raw: &str) -> Option<String> {
    let hex = raw.strip_prefix("0x").or_else(|| raw.strip_prefix("0X"))?;
    (hex.len() == 40 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| raw.to_ascii_lowercase())
}

#[derive(Resource, Default)]
pub(crate) struct ReferralRegistration {
    /// The new account whose first published profile registers the referral, and its inviter.
    awaiting: Option<(String, String)>,
    task: Option<Task<Outcome>>,
    /// Set when the account goes away: a PATCH not yet sent is not sent.
    cancelled: Arc<AtomicBool>,
    post: &'static str,
    patch: &'static str,
}

#[derive(Debug, PartialEq, Eq)]
struct Outcome {
    post: &'static str,
    patch: &'static str,
}

/// What the DAO peer answers for an account: an authoritative not-found, a profile, or anything
/// else (a failure, a timeout, a server error or another body), which tells nothing. `Mismatch`:
/// the requests and the base domain name different Decentraland environments, so none was asked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Absence {
    Confirmed,
    HasProfile,
    Unknown,
    Mismatch,
}

/// The DAO peer of the Decentraland environment the referral requests go to: the `SocialApi`
/// endpoint's when it is on a Decentraland domain; for one that is not (a dcl-one node), the base
/// domain's, else decentraland.org's. None when the endpoint and the base domain are on different
/// Decentraland domains: no peer answers for both.
fn dao_peer_for(social_endpoint: &str, base_domain: &str) -> Option<String> {
    let base = base_domain::decentraland_domain(&format!("https://{base_domain}/"));
    let domain = match (base_domain::decentraland_domain(social_endpoint), base) {
        (Some(endpoint), Some(base)) if endpoint != base => return None,
        (Some(endpoint), _) => endpoint,
        (None, base) => base.unwrap_or(base_domain::DEFAULT),
    };
    Some(format!("https://peer.{domain}"))
}

fn dao_peer() -> Option<&'static str> {
    static PEER: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    PEER.get_or_init(|| dao_peer_for(endpoint(), base_domain::get()))
        .as_deref()
}

/// Whether the DAO peer confirms that `address` (`0x…`, lowercase) has no profile. The login task
/// asks it for an account the catalyst has none for, when the launch carries an inviter, before
/// the login completes.
pub(crate) async fn confirm_new(address: &str) -> Absence {
    let Some(peer) = dao_peer() else {
        warn!(
            "referral: the SocialApi endpoint and the base domain are different Decentraland environments"
        );
        return Absence::Mismatch;
    };
    let url = format!("{peer}/lambdas/profiles/{address}");
    dao_peer_absence(&url, &reqwest_client(), REQUEST_TIMEOUT).await
}

fn endpoint() -> &'static str {
    // Launch options latch service resolution before the systems run.
    static ENDPOINT: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    ENDPOINT.get_or_init(|| base_domain::url(Service::SocialApi, "/v1/referral-progress"))
}

impl ReferralRegistration {
    /// A login completed. `absence`: the DAO peer's answer for an account the catalyst answered
    /// it has no profile for, asked by the login task when the launch carries an inviter; None for
    /// any other login. Only a confirmed new account with an inviter registers; a guest
    /// (throwaway or guest account) never does.
    pub(crate) fn login_completed(
        &mut self,
        wallet: &Wallet,
        guest_account: bool,
        absence: Option<Absence>,
        referrer: &LaunchReferrer,
    ) {
        self.reset();
        let Some(absence) = absence else { return };
        if guest_account || wallet.is_guest() {
            return;
        }
        let (Some(address), Some(referrer)) = (wallet.address(), referrer.0.clone()) else {
            return;
        };
        let refused = match absence {
            Absence::Confirmed => {
                self.awaiting = Some((format!("{address:#x}"), referrer));
                return;
            }
            Absence::HasProfile => "not new",
            Absence::Unknown => "not confirmed new",
            Absence::Mismatch => "environment mismatch",
        };
        self.post = refused;
        self.patch = "not sent";
    }

    /// The account went away (sign-out, guest): nothing more to register for it. Requests
    /// already sent finish on their own.
    pub(crate) fn reset(&mut self) {
        self.cancelled.store(true, Ordering::Relaxed);
        if let Some(task) = self.task.take() {
            task.detach();
        }
        *self = Self::default();
    }

    /// Whether the first client-login report should wait: a new account with an inviter, until
    /// its profile is published and both requests are answered.
    pub(crate) fn holds_login_report(&self) -> bool {
        self.awaiting.is_some() || self.task.is_some()
    }

    fn drive_at(&mut self, wallet: &Wallet, current: &CurrentUserProfile, endpoint: &str) {
        if let Some(mut task) = self.task.take() {
            match task.complete() {
                Some(outcome) => {
                    self.post = outcome.post;
                    self.patch = outcome.patch;
                }
                None => self.task = Some(task),
            }
        }
        let Some((address, referrer)) = self.awaiting.clone() else {
            return;
        };
        let active = wallet
            .address()
            .filter(|_| !wallet.is_guest())
            .map(|a| format!("{a:#x}"));
        if active.as_deref() != Some(address.as_str()) {
            self.awaiting = None;
            return;
        }
        // the first profile is made: the welcome page's save, or the login's own deploy
        let published = current
            .peer_profile()
            .is_some_and(|profile| profile.content.eth_address.eq_ignore_ascii_case(&address));
        if !published {
            return;
        }
        self.awaiting = None;
        self.post = "sending";
        self.patch = "sending";
        let wallet = wallet.snapshot();
        let endpoint = endpoint.to_owned();
        let cancelled = self.cancelled.clone();
        self.task = Some(IoTaskPool::get().spawn_compat(async move {
            register(&wallet, &referrer, &endpoint, &cancelled, reqwest_client()).await
        }));
    }
}

fn drive(
    mut state: ResMut<ReferralRegistration>,
    wallet: Res<Wallet>,
    current: Res<CurrentUserProfile>,
) {
    if !state.holds_login_report() {
        return;
    }
    state.drive_at(&wallet, &current, endpoint());
}

/// Whether the DAO peer has a profile for the account at `url` (`{peer}/lambdas/profiles/{address}`).
/// Only a 404 within `deadline` whose `message` or `error` says "profile not found", as the peer
/// answers an unused address (`{"error":"Not Found","message":"Profile not found"}`), confirms it
/// has none; a 200 with `avatars` is a profile, and any other answer is unknown.
async fn dao_peer_absence(url: &str, client: &reqwest::Client, deadline: Duration) -> Absence {
    let answer = async_std::future::timeout(deadline, async {
        let response = client.get(url).send().await.ok()?;
        let status = response.status().as_u16();
        let body = response.json::<serde_json::Value>().await.ok()?;
        Some((status, body))
    })
    .await
    .ok()
    .flatten();
    let Some((status, body)) = answer else {
        return Absence::Unknown;
    };
    let says_profile_not_found = |key: &str| {
        body.get(key)
            .and_then(serde_json::Value::as_str)
            .is_some_and(|text| text.to_ascii_lowercase().contains("profile not found"))
    };
    match status {
        200 if body
            .get("avatars")
            .is_some_and(|avatars| !avatars.is_null()) =>
        {
            Absence::HasProfile
        }
        404 if says_profile_not_found("message") || says_profile_not_found("error") => {
            Absence::Confirmed
        }
        _ => Absence::Unknown,
    }
}

/// The attribution, then the signup mark, in that order: the PATCH needs the row the POST makes.
async fn register(
    wallet: &Wallet,
    referrer: &str,
    endpoint: &str,
    cancelled: &AtomicBool,
    client: reqwest::Client,
) -> Outcome {
    let body = serde_json::json!({ "referrer": referrer }).to_string();
    let post = match send(wallet, reqwest::Method::POST, endpoint, Some(body), &client).await {
        Ok(200..=299) => "registered",
        // the server's refusals: self-referral, the IP quota, a banned inviter, or the account
        // already attributed to another inviter
        Ok(400) => "refused",
        Ok(status) => {
            warn!(status, "referral attribution failed");
            "failed"
        }
        Err(error) => {
            warn!("referral attribution failed: {error}");
            "failed"
        }
    };
    // the mark needs the row this attribution made, and an account that went away marks nothing
    if post != "registered" {
        return Outcome {
            post,
            patch: "not sent",
        };
    }
    if cancelled.load(Ordering::Relaxed) {
        return Outcome {
            post,
            patch: "cancelled",
        };
    }
    let patch = match send(wallet, reqwest::Method::PATCH, endpoint, None, &client).await {
        Ok(200..=299) => "signed up",
        // nobody invited this account
        Ok(404) => "no referral",
        // already marked, granted or rejected
        Ok(400) => "not pending",
        Ok(status) => {
            warn!(status, "referral signup mark failed");
            "failed"
        }
        Err(error) => {
            warn!("referral signup mark failed: {error}");
            "failed"
        }
    };
    Outcome { post, patch }
}

async fn send(
    wallet: &Wallet,
    method: reqwest::Method,
    endpoint: &str,
    body: Option<String>,
    client: &reqwest::Client,
) -> Result<u16, String> {
    async_std::future::timeout(REQUEST_TIMEOUT, async {
        let url = endpoint
            .parse::<reqwest::Url>()
            .map_err(|e| e.to_string())?;
        let headers = wallet::sign_service_request(
            method.as_str(),
            endpoint,
            wallet,
            serde_json::json!({ "signer": "dcl:explorer" }).to_string(),
        )
        .await
        .map_err(|e| e.to_string())?;
        let mut request = client.request(method, url);
        for (name, value) in headers {
            request = request.header(name, value);
        }
        if let Some(body) = body {
            request = request
                .header("content-type", "application/json")
                .body(body);
        }
        let response = request.send().await.map_err(|e| e.to_string())?;
        let status = response.status().as_u16();
        #[cfg(not(target_arch = "wasm32"))]
        crate::login::client_login::drain(response).await;
        Ok(status)
    })
    .await
    .map_err(|_| "timed out".to_owned())?
}

#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/referral_state")]
struct ReferralDebug;

fn debug(
    mut cmd: ConsoleCommand<ReferralDebug>,
    state: Res<ReferralRegistration>,
    referrer: Res<LaunchReferrer>,
) {
    let Some(Ok(_)) = cmd.take() else { return };
    let or_idle = |value: &'static str| if value.is_empty() { "idle" } else { value };
    cmd.reply_ok(
        serde_json::json!({
            "referrerKnown": referrer.0.is_some(),
            "awaiting": state.awaiting.is_some(),
            "inFlight": state.task.is_some(),
            "post": or_idle(state.post),
            "patch": or_idle(state.patch),
        })
        .to_string(),
    );
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::*;
    use comms::profile::UserProfile;
    use std::io::{Read, Write};

    const INVITER: &str = "0xabcdef0123456789abcdef0123456789abcdef01";

    fn now_ms() -> i64 {
        web_time::SystemTime::now()
            .duration_since(web_time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64
    }

    fn inviter(address: &str) -> LaunchReferrer {
        LaunchReferrer::from_option(Some(address))
    }

    #[test]
    fn referrer_is_an_address_or_nothing() {
        assert_eq!(
            parse_referrer("0xAbCdEf0123456789abcdef0123456789ABCDEF01").as_deref(),
            Some(INVITER)
        );
        assert_eq!(
            parse_referrer("0XABCDEF0123456789abcdef0123456789abcdef01").as_deref(),
            Some(INVITER)
        );
        for raw in [
            "",
            "0x",
            "abcdef0123456789abcdef0123456789abcdef01",
            "0xabcdef0123456789abcdef0123456789abcdef0",
            "0xabcdef0123456789abcdef0123456789abcdef012",
            "0xgbcdef0123456789abcdef0123456789abcdef01",
            " 0xabcdef0123456789abcdef0123456789abcdef01",
            "name.dcl.eth",
        ] {
            assert_eq!(parse_referrer(raw), None, "{raw:?}");
        }
        assert_eq!(LaunchReferrer::from_option(None), LaunchReferrer(None));
        assert_eq!(
            LaunchReferrer::from_option(Some("0x1")),
            LaunchReferrer(None)
        );
    }

    fn signed_wallet() -> Wallet {
        let root = wallet::local_guest::new_root_key();
        let (ephemeral, delegates) = wallet::local_guest::sign_identity(&root, now_ms()).unwrap();
        let mut wallet = Wallet::default();
        wallet.finalize(root.address(), ephemeral, delegates, false);
        wallet
    }

    fn address(wallet: &Wallet) -> String {
        format!("{:#x}", wallet.address().unwrap())
    }

    fn published(wallet: &Wallet) -> CurrentUserProfile {
        let mut current = CurrentUserProfile::default();
        current.profile = Some(UserProfile {
            version: 1,
            content: common::profile::SerializedProfile {
                eth_address: address(wallet),
                ..Default::default()
            },
            base_url: String::new(),
        });
        current.is_deployed = true;
        current
    }

    const NOT_FOUND: (u16, &str) = (
        404,
        r#"{"error":"Not Found","message":"Profile not found"}"#,
    );

    /// Answers each request with the next status and body and returns its base url and the
    /// requests as read.
    fn answering(
        responses: Vec<(u16, &'static str)>,
    ) -> (String, std::thread::JoinHandle<Vec<String>>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            responses
                .into_iter()
                .map(|(status, body)| {
                    let (mut stream, _) = listener.accept().unwrap();
                    stream
                        .set_read_timeout(Some(Duration::from_secs(5)))
                        .unwrap();
                    let mut request = Vec::new();
                    let mut buf = [0; 4096];
                    loop {
                        let n = stream.read(&mut buf).unwrap();
                        request.extend_from_slice(&buf[..n]);
                        let text = String::from_utf8_lossy(&request);
                        if let Some((head, rest)) = text.split_once("\r\n\r\n") {
                            let length = head
                                .lines()
                                .find_map(|line| {
                                    let (name, value) = line.split_once(':')?;
                                    name.eq_ignore_ascii_case("content-length")
                                        .then(|| value.trim().parse::<usize>().ok())
                                        .flatten()
                                })
                                .unwrap_or(0);
                            if rest.len() >= length {
                                break;
                            }
                        }
                        if n == 0 {
                            break;
                        }
                    }
                    write!(
                        stream,
                        "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .unwrap();
                    String::from_utf8_lossy(&request).into_owned()
                })
                .collect()
        });
        (base, handle)
    }

    /// A referral endpoint answering each request with the next status: the endpoint and the
    /// requests as read.
    fn server(statuses: Vec<u16>) -> (String, std::thread::JoinHandle<Vec<String>>) {
        let (base, handle) = answering(statuses.into_iter().map(|status| (status, "")).collect());
        (format!("{base}/v1/referral-progress"), handle)
    }

    const CONFIRMED: Option<Absence> = Some(Absence::Confirmed);

    fn run(
        state: &mut ReferralRegistration,
        wallet: &Wallet,
        current: &CurrentUserProfile,
        endpoint: &str,
    ) {
        IoTaskPool::get_or_init(Default::default);
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        state.drive_at(wallet, current, endpoint);
        while state.holds_login_report() {
            assert!(
                std::time::Instant::now() < deadline,
                "registration did not finish"
            );
            std::thread::sleep(Duration::from_millis(1));
            state.drive_at(wallet, current, endpoint);
        }
    }

    fn header<'a>(request: &'a str, name: &str) -> Option<&'a str> {
        request.lines().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.eq_ignore_ascii_case(name).then(|| value.trim())
        })
    }

    #[test]
    fn a_new_account_posts_its_inviter_then_patches_once_its_profile_is_published() {
        IoTaskPool::get_or_init(Default::default);
        let wallet = signed_wallet();
        let referrer = inviter(INVITER);
        let (endpoint, server) = server(vec![204, 204]);
        let mut state = ReferralRegistration::default();
        state.login_completed(&wallet, false, CONFIRMED, &referrer);
        assert!(state.holds_login_report());

        // nothing goes out before the profile is published
        state.drive_at(&wallet, &CurrentUserProfile::default(), &endpoint);
        assert!(state.task.is_none() && state.awaiting.is_some());

        run(&mut state, &wallet, &published(&wallet), &endpoint);
        assert_eq!((state.post, state.patch), ("registered", "signed up"));
        assert!(state.awaiting.is_none());
        assert!(!state.holds_login_report());

        let requests = server.join().unwrap();
        assert_eq!(requests.len(), 2);
        let (post, patch) = (&requests[0], &requests[1]);
        assert!(
            post.starts_with("POST /v1/referral-progress HTTP/1.1"),
            "{post}"
        );
        assert_eq!(header(post, "content-type"), Some("application/json"));
        let body: serde_json::Value =
            serde_json::from_str(post.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body, serde_json::json!({ "referrer": INVITER }));
        assert!(
            patch.starts_with("PATCH /v1/referral-progress HTTP/1.1"),
            "{patch}"
        );
        assert!(
            patch.ends_with("\r\n\r\n"),
            "a PATCH carries no body: {patch}"
        );
        for request in [post, patch] {
            assert_eq!(
                header(request, "x-identity-auth-chain-0").map(|chain| chain.contains("SIGNER")),
                Some(true),
                "{request}"
            );
            let metadata: serde_json::Value =
                serde_json::from_str(header(request, "x-identity-metadata").unwrap()).unwrap();
            assert_eq!(metadata, serde_json::json!({ "signer": "dcl:explorer" }));
        }
    }

    fn ask_peer(url: String, deadline: Duration) -> Absence {
        IoTaskPool::get_or_init(Default::default);
        bevy::tasks::block_on(
            IoTaskPool::get().spawn_compat(async move {
                dao_peer_absence(&url, &reqwest_client(), deadline).await
            }),
        )
    }

    #[test]
    fn only_the_peer_profile_not_found_confirms_a_new_account() {
        for (answer, absence) in [
            (NOT_FOUND, Absence::Confirmed),
            (
                (404, r#"{"message":"Profile NOT FOUND"}"#),
                Absence::Confirmed,
            ),
            (
                (404, r#"{"error":"Profile not found"}"#),
                Absence::Confirmed,
            ),
            // a not-found body on a 200 is not the peer's not-found
            ((200, r#"{"error":"Profile not found"}"#), Absence::Unknown),
            (
                (200, r#"{"avatars":[],"timestamp":1}"#),
                Absence::HasProfile,
            ),
            ((200, r#"{"avatars":[{"name":"x"}]}"#), Absence::HasProfile),
            // a profile body on another status is not a profile
            ((404, r#"{"avatars":[{"name":"x"}]}"#), Absence::Unknown),
            ((500, r#"{"error":"Profile not found"}"#), Absence::Unknown),
            (
                (410, r#"{"message":"Profile not found"}"#),
                Absence::Unknown,
            ),
            ((503, ""), Absence::Unknown),
            // a route's bare not-found says nothing about the profile
            ((404, r#"{"error":"Not Found"}"#), Absence::Unknown),
            ((404, r#"{"error":"not found"}"#), Absence::Unknown),
            ((404, r#"{"error":"Bad request"}"#), Absence::Unknown),
            ((404, "Profile not found"), Absence::Unknown),
            ((200, "{}"), Absence::Unknown),
            ((200, r#"{"avatars":null}"#), Absence::Unknown),
        ] {
            let (peer, server) = answering(vec![answer]);
            let url = format!("{peer}/lambdas/profiles/{INVITER}");
            let got = ask_peer(url, REQUEST_TIMEOUT);
            assert_eq!(got, absence, "{answer:?}");
            server.join().unwrap();
        }
        // no answer at all
        let got = ask_peer(
            "http://127.0.0.1:9/lambdas/profiles/0x0".to_owned(),
            REQUEST_TIMEOUT,
        );
        assert_eq!(got, Absence::Unknown);
    }

    #[test]
    fn a_peer_that_does_not_confirm_the_account_new_registers_nothing() {
        let wallet = signed_wallet();
        let referrer = inviter(INVITER);
        for (absence, post) in [
            (Absence::HasProfile, "not new"),
            (Absence::Unknown, "not confirmed new"),
            (Absence::Mismatch, "environment mismatch"),
        ] {
            let mut state = ReferralRegistration::default();
            state.login_completed(&wallet, false, Some(absence), &referrer);
            assert!(!state.holds_login_report());
            assert_eq!((state.post, state.patch), (post, "not sent"));
            state.drive_at(
                &wallet,
                &published(&wallet),
                "http://127.0.0.1:9/v1/referral-progress",
            );
            assert!(state.task.is_none());
        }
    }

    #[test]
    fn a_dao_peer_that_does_not_answer_in_time_confirms_nothing() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!(
            "http://{}/lambdas/profiles/{INVITER}",
            listener.local_addr().unwrap()
        );
        let deadline = Duration::from_millis(200);
        let started = std::time::Instant::now();
        let got = ask_peer(url, deadline);
        assert_eq!(got, Absence::Unknown);
        assert!(started.elapsed() < deadline + Duration::from_secs(2));
        drop(listener);
    }

    #[test]
    fn the_dao_peer_is_the_social_endpoint_s_environment() {
        let peer = |endpoint: &str, base: &str| dao_peer_for(endpoint, base);
        let org = Some("https://peer.decentraland.org".to_owned());
        let zone = Some("https://peer.decentraland.zone".to_owned());
        // the endpoint's Decentraland environment
        assert_eq!(
            peer("https://social-api.decentraland.org", "decentraland.org"),
            org
        );
        assert_eq!(
            peer("https://social-api.decentraland.zone", "decentraland.zone"),
            zone
        );
        assert_eq!(
            peer("https://a.b.decentraland.zone/social", "decentraland.zone"),
            zone
        );
        // with a base domain that is not Decentraland's
        assert_eq!(
            peer("https://social-api.decentraland.zone", "example.test"),
            zone
        );
        // an endpoint that is not on a Decentraland domain: the base domain's, else .org's
        assert_eq!(
            peer("https://node.example.test/social", "decentraland.zone"),
            zone
        );
        assert_eq!(
            peer("https://node.example.test/social", "example.test"),
            org
        );
        assert_eq!(
            peer("http://127.0.0.1:5222/social", "decentraland.org"),
            org
        );
        // two Decentraland environments: none
        assert_eq!(
            peer("https://social-api.decentraland.org", "decentraland.zone"),
            None
        );
        assert_eq!(
            peer("https://social-api.decentraland.zone", "decentraland.org"),
            None
        );
    }

    #[test]
    fn without_an_inviter_nothing_waits_or_goes_out() {
        let wallet = signed_wallet();
        let mut state = ReferralRegistration::default();
        state.login_completed(&wallet, false, CONFIRMED, &LaunchReferrer::default());
        assert!(!state.holds_login_report());
        state.drive_at(
            &wallet,
            &published(&wallet),
            "http://127.0.0.1:9/v1/referral-progress",
        );
        assert!(state.task.is_none() && state.post.is_empty());
    }

    #[test]
    fn inviting_itself_is_sent_and_left_to_the_server() {
        let wallet = signed_wallet();
        let referrer = inviter(&address(&wallet));
        let (endpoint, server) = server(vec![400]);
        let mut state = ReferralRegistration::default();
        state.login_completed(&wallet, false, CONFIRMED, &referrer);
        run(&mut state, &wallet, &published(&wallet), &endpoint);
        assert_eq!((state.post, state.patch), ("refused", "not sent"));
        let requests = server.join().unwrap();
        assert_eq!(requests.len(), 1);
        assert!(requests[0].starts_with("POST "), "{}", requests[0]);
    }

    #[test]
    fn only_a_made_attribution_is_marked_and_nothing_is_retried() {
        for (statuses, outcome) in [
            (vec![400], ("refused", "not sent")),
            (vec![500], ("failed", "not sent")),
            (vec![204, 400], ("registered", "not pending")),
            (vec![204, 500], ("registered", "failed")),
        ] {
            let wallet = signed_wallet();
            let referrer = inviter(INVITER);
            let (endpoint, server) = server(statuses);
            let mut state = ReferralRegistration::default();
            state.login_completed(&wallet, false, CONFIRMED, &referrer);
            run(&mut state, &wallet, &published(&wallet), &endpoint);
            assert_eq!((state.post, state.patch), outcome);
            assert_eq!(server.join().unwrap().len(), statuses_len(outcome));
            // once per account: later frames send nothing more
            state.drive_at(&wallet, &published(&wallet), &endpoint);
            assert!(state.task.is_none());
        }
    }

    #[test]
    fn existing_accounts_guests_and_switched_accounts_register_nothing() {
        let wallet = signed_wallet();
        let referrer = inviter(INVITER);
        let endpoint = "http://127.0.0.1:9/v1/referral-progress";
        let mut state = ReferralRegistration::default();

        // an account the catalyst had a profile for, or whose profile read failed: not asked
        state.login_completed(&wallet, false, None, &referrer);
        assert!(state.awaiting.is_none() && state.post.is_empty());
        assert!(!state.holds_login_report());

        // a guest account
        state.login_completed(&wallet, true, CONFIRMED, &referrer);
        assert!(state.awaiting.is_none());

        // a throwaway guest
        let mut guest = Wallet::default();
        guest.finalize_as_guest();
        state.login_completed(&guest, false, CONFIRMED, &referrer);
        assert!(state.awaiting.is_none());

        // the account changed before its profile was published
        state.login_completed(&wallet, false, CONFIRMED, &referrer);
        let other = signed_wallet();
        state.drive_at(&other, &published(&other), endpoint);
        assert!(state.awaiting.is_none() && state.task.is_none());

        // signed out
        state.login_completed(&wallet, false, CONFIRMED, &referrer);
        state.reset();
        assert!(state.awaiting.is_none());
    }

    #[test]
    fn the_login_report_waits_until_both_requests_are_answered() {
        IoTaskPool::get_or_init(Default::default);
        let wallet = signed_wallet();
        let referrer = inviter(INVITER);
        let (endpoint, server) = server(vec![204, 500]);
        let mut state = ReferralRegistration::default();
        state.login_completed(&wallet, false, CONFIRMED, &referrer);
        // however long the profile takes
        state.drive_at(&wallet, &CurrentUserProfile::default(), &endpoint);
        assert!(state.holds_login_report());
        run(&mut state, &wallet, &published(&wallet), &endpoint);
        assert!(!state.holds_login_report());
        assert_eq!(server.join().unwrap().len(), 2);
        // signing out releases it too
        state.login_completed(&wallet, false, CONFIRMED, &referrer);
        state.reset();
        assert!(!state.holds_login_report());
    }

    fn statuses_len(outcome: (&str, &str)) -> usize {
        if outcome.1 == "not sent" {
            1
        } else {
            2
        }
    }

    #[test]
    fn an_account_gone_before_the_mark_sends_no_patch() {
        let wallet = signed_wallet();
        let (base, server) = answering(vec![(204, "")]);
        let endpoint = format!("{base}/v1/referral-progress");
        IoTaskPool::get_or_init(Default::default);
        let outcome = bevy::tasks::block_on(IoTaskPool::get().spawn_compat(async move {
            let cancelled = AtomicBool::new(true);
            register(&wallet, INVITER, &endpoint, &cancelled, reqwest_client()).await
        }));
        assert_eq!((outcome.post, outcome.patch), ("registered", "cancelled"));
        assert_eq!(server.join().unwrap().len(), 1);
    }
}
