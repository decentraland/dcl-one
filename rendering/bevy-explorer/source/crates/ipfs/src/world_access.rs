//! Entry check for worlds. A world (a `/world/<name>` realm on the configured worlds server)
//! can restrict who gets in: its `/permissions` record names an access type — unrestricted, an
//! allow-list of wallets and communities, or a shared secret (a password). The worlds server
//! enforces this at the comms handshake, so an unchecked realm change lands the player in the
//! world's scenes but outside its rooms. [`check_world_access`] runs the same check the unity
//! explorer does before the realm change is accepted, and for a password world validates the
//! password with that very handshake, so the change only goes ahead when the comms login will.

use std::{future::Future, time::Duration};

use bevy::prelude::*;
use common::{
    base_domain::{self, Service},
    structs::{WorldPasswordPrompt, WorldPasswordPrompter},
};
use http::Uri;
use serde::Deserialize;
use tokio::sync::{oneshot, watch};
use wallet::{sign_service_request, SignedLoginMeta, Wallet};

use super::RealmChangeError;

pub const SUPERSEDED: &str = "superseded by a later realm change";

pub use common::structs::IssuedRealmChange as Issued;

/// Whether a later id has been issued since the change this belongs to.
pub struct Superseded {
    pub latest: watch::Receiver<Issued>,
    pub id: u64,
}

impl Superseded {
    // Drop the pending operation as soon as another entry takes over. In
    // particular, a late wrong-password answer must not open another prompt.
    pub(super) async fn while_current<T>(
        &mut self,
        operation: impl std::future::Future<Output = T>,
    ) -> Result<T, RealmChangeError> {
        tokio::select! {
            biased;
            reason = self.wait() => Err(RealmChangeError::Interrupted(reason)),
            answer = operation => Ok(answer),
        }
    }

    /// Resolves once superseded (or once nothing issues changes any more), with the refusal of
    /// the id that superseded it.
    pub async fn wait(&mut self) -> &'static str {
        let id = self.id;
        match self.latest.wait_for(|latest| latest.id != id).await {
            Ok(latest) => latest.refusal,
            Err(_) => SUPERSEDED,
        }
    }
}

/// The world's name when `realm` (a realm url, see `map_realm_name`) is a world on the configured
/// worlds server.
pub fn world_name(realm: &str) -> Option<String> {
    world_name_on(realm, &base_domain::service(Service::WorldsServer))
}

enum WorldRoute {
    Local(String),
    Other(String),
    Invalid,
}

/// Even an invalid address must enter through the hold, so it can be refused.
pub fn requires_admission(realm: &str) -> bool {
    world_route(realm, &base_domain::service(Service::WorldsServer)).is_some()
}

pub(super) fn invalid_world_address(realm: &str) -> bool {
    matches!(
        world_route(realm, &base_domain::service(Service::WorldsServer)),
        Some(WorldRoute::Invalid)
    )
}

fn admission_world(realm: &str) -> Option<String> {
    match world_route(realm, &base_domain::service(Service::WorldsServer))? {
        WorldRoute::Local(name) | WorldRoute::Other(name) => Some(name),
        WorldRoute::Invalid => None,
    }
}

/// Only the known aliases of this deployment can be rewritten. In particular, a
/// different test deployment under .zone is not the configured Worlds service.
pub(super) fn local_alias(realm: &str) -> Option<String> {
    let url = world_url(realm)?;
    let domain = base_domain::decentraland_domain(url.as_str())?;
    let service = base_domain::service(Service::WorldsServer);
    let host = url.host_str()?.strip_suffix(domain)?.strip_suffix('.')?;
    // An HTTP spelling of a known alias can only select the configured HTTPS service.
    if !(url.scheme() == "https" || (url.scheme() == "http" && service.starts_with("https://")))
        || url.port().is_some()
        || base_domain::decentraland_domain(&service) != Some(domain)
        || (host != Service::WorldsServer.composition().1 && host != "gateway")
    {
        return None;
    }
    admission_world(realm)
}

/// A redirect cannot supply a World that was never checked, or carry one
/// World's admission into a different World.
pub(super) fn redirects_into_world(realm: &str, about: &str) -> bool {
    match world_route(about, &base_domain::service(Service::WorldsServer)) {
        None => false,
        Some(WorldRoute::Local(name)) => world_name(realm).as_ref() != Some(&name),
        Some(_) => true,
    }
}

fn world_url(realm: &str) -> Option<url::Url> {
    let mut url = url::Url::parse(realm).ok()?;
    if let Some(host) = url.host_str()?.strip_suffix('.') {
        let host = host.to_owned();
        url.set_host(Some(&host)).ok()?;
    }
    // Compare the paths the gateway routes. Re-encode each segment separately
    // so escaped unreserved bytes are literal but an escaped slash stays data.
    if url.path().contains("//") || url.path().contains('%') {
        let mut path = String::with_capacity(url.path().len());
        for segment in url.path().split('/').filter(|segment| !segment.is_empty()) {
            path.push('/');
            let bytes = urlencoding::decode_binary(segment.as_bytes());
            path.push_str(&urlencoding::encode_binary(&bytes));
        }
        url.set_path(&path);
    }
    Some(url)
}

// The Worlds service matches routes case-insensitively.
fn strip_route<'a>(path: &'a str, route: &str) -> Option<&'a str> {
    path.get(..route.len())?
        .eq_ignore_ascii_case(route)
        .then(|| &path[route.len()..])
}

/// [`world_name`] against the worlds server at `worlds`. A gateway serves a world both under the
/// worlds server's path and at `/world/<name>` on its own origin, so either form names it.
fn world_name_on(realm: &str, worlds: &str) -> Option<String> {
    match world_route(realm, worlds)? {
        WorldRoute::Local(name) => Some(name),
        _ => None,
    }
}

/// A world name (`name.dcl.eth`, `name.eth`, in any case) is one path segment of the worlds
/// server's routes: non-empty labels of letters, digits and `-`, ending in `.eth`.
pub fn is_world_name(world: &str) -> bool {
    world.to_ascii_lowercase().ends_with(".eth")
        && world.split('.').all(|label| {
            !label.is_empty()
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

fn world_route(realm: &str, worlds: &str) -> Option<WorldRoute> {
    let realm = world_url(realm)?;
    let worlds = world_url(worlds)?;
    let local = realm.origin() == worlds.origin();
    let official = base_domain::decentraland_domain(realm.as_str()).is_some();
    if !local && !official {
        return None;
    }
    let path = realm.path();
    // world_url has uppercased escape codes. Refuse ambiguous path boundaries
    // before deciding whether this is an ordinary realm or a World.
    if path.contains("%2F") || path.contains("%5C") || path.contains("%25") {
        return Some(WorldRoute::Invalid);
    }
    let route = |path: &str, local: bool| {
        if path.eq_ignore_ascii_case("/world") {
            return Some(WorldRoute::Invalid);
        }
        let name = strip_route(path, "/world/")?.split('/').next()?;
        Some(if !is_world_name(name) {
            WorldRoute::Invalid
        } else if local {
            WorldRoute::Local(name.to_ascii_lowercase())
        } else {
            WorldRoute::Other(name.to_ascii_lowercase())
        })
    };
    if local {
        let prefix = worlds.path().trim_end_matches('/');
        if let Some(world) = strip_route(path, prefix)
            .and_then(|rest| route(rest, true))
            .or_else(|| route(path, true))
        {
            return Some(world);
        }
    }
    if !official {
        return None;
    }
    // "worlds" is a root alias in infra/gateway/gateway.py, not a service.
    let path = [Some("worlds"), Service::Catalyst.gateway_segment(true)]
        .into_iter()
        .flatten()
        .find_map(|segment| strip_gateway_segment(path, segment))
        .unwrap_or(path);
    // The gateway also routes dcl-name-stats to the Worlds server.
    let path = [
        Service::WorldsServer.gateway_segment(true),
        Some("dcl-name-stats"),
    ]
    .into_iter()
    .flatten()
    .find_map(|segment| strip_gateway_segment(path, segment))
    .unwrap_or(path);
    route(path, false)
}

fn strip_gateway_segment<'a>(path: &'a str, segment: &str) -> Option<&'a str> {
    let rest = strip_route(path.strip_prefix('/')?, segment)?;
    rest.starts_with('/').then_some(rest)
}

/// The validated password of the world being entered, for its signed comms login; `None` on
/// any other realm.
#[derive(Resource, Default)]
pub struct WorldCommsSecret(pub Option<String>);

/// `GET /world/<name>/permissions`, the parts that decide entry.
#[derive(Deserialize, Default)]
struct WorldPermissions {
    #[serde(default)]
    owner: Option<String>,
    #[serde(default)]
    permissions: Permissions,
}

#[derive(Deserialize, Default)]
struct Permissions {
    access: Option<AccessPermission>,
}

#[derive(Deserialize, Default)]
struct AccessPermission {
    #[serde(rename = "type", default)]
    ty: String,
    #[serde(default)]
    wallets: Option<Vec<String>>,
    #[serde(default)]
    communities: Option<Vec<String>>,
}

/// `GET /v2/communities/<id>`, the local user's role in it.
#[derive(Deserialize)]
struct Community {
    data: CommunityData,
}

#[derive(Deserialize)]
struct CommunityData {
    role: Option<String>,
}

/// A `{"error": ...}` body.
#[derive(Deserialize)]
struct ErrorBody {
    error: String,
}

/// What a world's rule says about the local user, before any password is asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorldEntry {
    /// No rule, or the user owns the name.
    Open,
    /// On the allow-list, by wallet or by a community.
    Listed,
    NotListed,
    /// A shared secret, and the user is not the owner.
    Password,
}

/// The rule's answer, or the communities that still have to be asked.
#[derive(Debug, PartialEq)]
enum Judged {
    Entry(WorldEntry),
    Communities(Vec<String>),
}

fn judge(permissions: WorldPermissions, address: &str) -> Result<Judged, String> {
    // the name's owner is let in whatever the rule, as the worlds server does
    if permissions
        .owner
        .as_deref()
        .is_some_and(|owner| owner.eq_ignore_ascii_case(address))
    {
        return Ok(Judged::Entry(WorldEntry::Open));
    }
    let access = permissions.permissions.access.unwrap_or_default();
    match access.ty.to_ascii_lowercase().as_str() {
        "" | "unrestricted" => Ok(Judged::Entry(WorldEntry::Open)),
        "allow-list" => {
            if access
                .wallets
                .iter()
                .flatten()
                .any(|wallet| wallet.eq_ignore_ascii_case(address))
            {
                return Ok(Judged::Entry(WorldEntry::Listed));
            }
            Ok(Judged::Communities(access.communities.unwrap_or_default()))
        }
        "shared-secret" => Ok(Judged::Entry(WorldEntry::Password)),
        other => Err(format!("unsupported world access type `{other}`")),
    }
}

/// What `world`'s rule says about the local user. `Err` is why it could not be told, in words
/// for the player.
pub async fn world_entry(
    world: &str,
    wallet: &Wallet,
    client: &reqwest::Client,
) -> Result<WorldEntry, String> {
    if !is_world_name(world) {
        return Err("invalid World name".to_owned());
    }
    let worlds = base_domain::service(Service::WorldsServer);
    let permissions = client
        .get(format!("{worlds}/world/{world}/permissions"))
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .and_then(|res| res.error_for_status())
        .map_err(|e| format!("couldn't check who may enter: {e}"))?
        .json::<WorldPermissions>()
        .await
        .map_err(|e| format!("couldn't check who may enter: {e}"))?;

    let address = wallet
        .address()
        .map(|address| format!("{address:#x}"))
        .unwrap_or_default();
    match judge(permissions, &address)? {
        Judged::Entry(entry) => Ok(entry),
        Judged::Communities(_) if address.is_empty() => Ok(WorldEntry::NotListed),
        Judged::Communities(communities) => {
            community_entry(&communities, |community| {
                is_community_member(community, wallet, client)
            })
            .await
        }
    }
}

async fn community_entry<'a, F>(
    communities: &'a [String],
    mut member: impl FnMut(&'a str) -> F,
) -> Result<WorldEntry, String>
where
    F: Future<Output = Result<bool, &'static str>>,
{
    let mut lookup_failure = None;
    for community in communities {
        match member(community).await {
            Ok(true) => return Ok(WorldEntry::Listed),
            Ok(false) => {}
            Err(category) => {
                lookup_failure.get_or_insert(category);
            }
        }
    }
    // A failed lookup leaves membership unknown even if other communities confirmed absence.
    if let Some(category) = lookup_failure {
        warn!(category, "failed to determine world community access");
        Err("couldn't check community access".to_owned())
    } else {
        Ok(WorldEntry::NotListed)
    }
}

/// Whether the local user may enter `world`, and with what password. `known_secret` is a password
/// that got them in before, tried before asking. `Err` is the reason they may not, in words for
/// the player.
pub(super) async fn check_world_access(
    realm: &str,
    world: &str,
    wallet: &Wallet,
    known_secret: Option<String>,
    client: &reqwest::Client,
    prompter: Option<&WorldPasswordPrompter>,
    superseded: &mut Superseded,
) -> Result<Option<String>, RealmChangeError> {
    match superseded
        .while_current(world_entry(world, wallet, client))
        .await?
        .map_err(RealmChangeError::Load)?
    {
        WorldEntry::Open | WorldEntry::Listed => Ok(None),
        WorldEntry::NotListed => Err(RealmChangeError::Refused(
            "you are not on this world's access list".to_owned(),
        )),
        WorldEntry::Password => {
            check_world_password(
                world,
                known_secret,
                prompter,
                superseded,
                |password| async move {
                    validate_password(realm, world, &password, wallet, client).await?;
                    Ok(password)
                },
            )
            .await
        }
    }
}

async fn check_world_password<F>(
    world: &str,
    known_secret: Option<String>,
    prompter: Option<&WorldPasswordPrompter>,
    superseded: &mut Superseded,
    mut validate: impl FnMut(String) -> F,
) -> Result<Option<String>, RealmChangeError>
where
    F: Future<Output = Result<String, String>>,
{
    if let Some(password) = known_secret {
        if let Ok(password) = superseded.while_current(validate(password)).await? {
            return Ok(Some(password));
        }
    }
    let Some(prompter) = prompter else {
        return Err(RealmChangeError::Refused(
            "this world needs a password, and there is no way to ask for one".to_owned(),
        ));
    };
    let mut error = None;
    loop {
        let (answer, answered) = oneshot::channel();
        let prompt = WorldPasswordPrompt {
            change_id: superseded.id,
            latest: superseded.latest.clone(),
            world: world.to_owned(),
            error: error.take(),
            answer,
        };
        // A lookup or validation can finish in the same poll that a login changes.
        // Keep the id stable through the synchronous send, never across an await.
        let sent = {
            let latest = superseded.latest.borrow();
            if latest.id != superseded.id {
                return Err(RealmChangeError::Interrupted(latest.refusal));
            }
            prompter.0.send(prompt)
        };
        let password = match sent {
            // Dropping the unanswered prompt withdraws it from the HUD.
            Ok(()) => superseded.while_current(answered).await?.ok().flatten(),
            Err(_) => None,
        };
        let Some(password) = password else {
            return Err(RealmChangeError::Refused(
                "this world needs a password to enter".to_owned(),
            ));
        };
        match superseded.while_current(validate(password)).await? {
            Ok(password) => return Ok(Some(password)),
            Err(e) => error = Some(e),
        }
    }
}

fn community_membership_uri(base: &str, community: &str) -> anyhow::Result<Uri> {
    // The world owner supplies this identifier. Only the membership route may be signed.
    anyhow::ensure!(
        !community.is_empty()
            && community
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-'),
        "invalid community identifier"
    );
    Ok(format!("{base}/v2/communities/{community}").parse()?)
}

async fn is_community_member(
    community: &str,
    wallet: &Wallet,
    client: &reqwest::Client,
) -> Result<bool, &'static str> {
    // Keep diagnostics bounded to a category. The rule and request can contain untrusted values.
    let uri = community_membership_uri(&base_domain::service(Service::SocialApi), community)
        .map_err(|_| "invalid_route")?;
    let url = uri.to_string();
    let headers = sign_service_request("get", &url, wallet, "{}".to_owned())
        .await
        .map_err(|_| "signing")?;
    let mut request = client.get(url).timeout(Duration::from_secs(10));
    for (key, value) in headers {
        request = request.header(key, value);
    }
    let response = request.send().await.map_err(|_| "transport")?;
    // The social API returns 404 for a community unavailable to this wallet.
    if response.status() == http::StatusCode::NOT_FOUND {
        return Ok(false);
    }
    let community: Community = response
        .error_for_status()
        .map_err(|error| match error.status() {
            Some(http::StatusCode::UNAUTHORIZED | http::StatusCode::FORBIDDEN) => "authorization",
            Some(status) if status.is_server_error() => "server_error",
            _ => "http_status",
        })?
        .json()
        .await
        .map_err(|_| "invalid_response")?;
    Ok(community.data.role.is_some_and(|role| role != "none"))
}

/// The world's comms handshake with the password: it answers 2xx only to the right one, so a
/// pass here means the comms login after the realm change will pass too.
async fn validate_password(
    realm: &str,
    world: &str,
    password: &str,
    wallet: &Wallet,
    client: &reqwest::Client,
) -> Result<(), String> {
    let worlds = base_domain::service(Service::WorldsServer);
    let uri = Uri::try_from(format!("{worlds}/worlds/{world}/comms"))
        .map_err(|e| format!("bad comms address: {e}"))?;
    let origin = Uri::try_from(realm).map_err(|e| format!("bad realm address: {e}"))?;
    let meta =
        SignedLoginMeta::new(wallet.is_any_guest(), origin).with_secret(Some(password.to_owned()));
    let meta = serde_json::to_string(&meta).map_err(|e| e.to_string())?;
    let headers = sign_service_request("post", &uri.to_string(), wallet, meta)
        .await
        .map_err(|e| e.to_string())?;

    let mut request = client
        .post(uri.to_string())
        .timeout(Duration::from_secs(30));
    for (key, value) in headers {
        request = request.header(key, value);
    }
    let response = request.send().await.map_err(|e| e.to_string())?;
    let status = response.status();
    if status.is_success() {
        return Ok(());
    }
    if status == reqwest::StatusCode::FORBIDDEN {
        return Err("Incorrect password".to_owned());
    }
    let body = response.text().await.unwrap_or_default();
    Err(serde_json::from_str::<ErrorBody>(&body)
        .map(|body| body.error)
        .ok()
        .filter(|error| !error.trim().is_empty())
        .unwrap_or_else(|| {
            if body.trim().is_empty() {
                format!("status: {status}")
            } else {
                body.trim().to_owned()
            }
        }))
}

#[cfg(test)]
mod tests {
    use super::{
        community_entry, community_membership_uri, judge, world_name, world_name_on, Judged,
        WorldEntry, WorldPermissions,
    };

    fn judged(record: &str, address: &str) -> Result<Judged, String> {
        judge(
            serde_json::from_str::<WorldPermissions>(record).unwrap(),
            address,
        )
    }

    #[test]
    fn the_owner_enters_under_any_rule() {
        for ty in [
            "unrestricted",
            "allow-list",
            "shared-secret",
            "something-new",
        ] {
            let record =
                format!(r#"{{"owner":"0xAB","permissions":{{"access":{{"type":"{ty}"}}}}}}"#);
            assert_eq!(
                judged(&record, "0xab"),
                Ok(Judged::Entry(WorldEntry::Open)),
                "{ty}"
            );
        }
    }

    #[test]
    fn a_rule_answers_or_names_the_communities_to_ask() {
        assert_eq!(judged("{}", "0xab"), Ok(Judged::Entry(WorldEntry::Open)));
        let listed = r#"{"permissions":{"access":{"type":"Allow-List","wallets":["0xAB"],"communities":["c1"]}}}"#;
        assert_eq!(
            judged(listed, "0xab"),
            Ok(Judged::Entry(WorldEntry::Listed))
        );
        assert_eq!(
            judged(listed, "0xcd"),
            Ok(Judged::Communities(vec!["c1".to_owned()]))
        );
        let secret = r#"{"owner":"0xab","permissions":{"access":{"type":"shared-secret"}}}"#;
        assert_eq!(
            judged(secret, "0xcd"),
            Ok(Judged::Entry(WorldEntry::Password))
        );
        let unknown = r#"{"permissions":{"access":{"type":"nft-ownership"}}}"#;
        assert!(judged(unknown, "0xab").is_err());
    }

    #[test]
    fn a_community_lookup_failure_does_not_report_a_policy_refusal() {
        let lookup = |community: &str| {
            std::future::ready(match community {
                "member" => Ok(true),
                "unavailable" => Err("server_error"),
                "misconfigured" => Err("invalid_route"),
                "unauthorized" => Err("authorization"),
                _ => Ok(false),
            })
        };
        let entry = |communities: &[&str]| {
            let communities: Vec<_> = communities.iter().map(|name| name.to_string()).collect();
            bevy::tasks::block_on(community_entry(&communities, lookup))
        };
        assert_eq!(entry(&["nonmember", "deleted"]), Ok(WorldEntry::NotListed));
        assert_eq!(entry(&["unavailable", "member"]), Ok(WorldEntry::Listed));
        assert_eq!(
            entry(&["nonmember", "unavailable"]),
            Err("couldn't check community access".to_owned())
        );
        assert_eq!(
            entry(&["misconfigured", "unauthorized"]),
            Err("couldn't check community access".to_owned())
        );
    }

    #[test]
    fn a_world_community_is_one_social_api_path_segment() {
        let base = "https://gateway.example.test/mount/social-api";
        for id in ["abc-123", "0a40fa82-0892-4b37-95f3-a7c16471b5bb"] {
            let uri = community_membership_uri(base, id).unwrap();
            assert_eq!(uri.to_string(), format!("{base}/v2/communities/{id}"));
        }
        for id in [
            "",
            ".",
            "..",
            "../../../auth-api/x",
            "%2e%2e%2fauth-api",
            "a/b",
            "a\\b",
            "a?query",
            "a#fragment",
        ] {
            assert!(community_membership_uri(base, id).is_err(), "{id}");
        }
    }

    #[test]
    fn permissions_tolerate_sparse_records() {
        let record: WorldPermissions = serde_json::from_str(
            r#"{"owner":"0xab","permissions":{"access":{"type":"Allow-List","wallets":null}}}"#,
        )
        .unwrap();
        let access = record.permissions.access.unwrap();
        assert_eq!(access.ty, "Allow-List");
        assert!(access.wallets.is_none() && access.communities.is_none());

        let record: WorldPermissions =
            serde_json::from_str(r#"{"owner":null,"permissions":{"access":{}}}"#).unwrap();
        assert!(record.owner.is_none());
        assert_eq!(record.permissions.access.unwrap().ty, "");

        let record: WorldPermissions = serde_json::from_str(r#"{}"#).unwrap();
        assert!(record.permissions.access.is_none());
    }

    #[test]
    fn names_a_world_on_the_worlds_server() {
        assert_eq!(
            world_name("https://worlds-content-server.decentraland.org/world/boedo.dcl.eth"),
            Some("boedo.dcl.eth".to_owned())
        );
        assert_eq!(
            world_name("https://worlds-content-server.decentraland.org/world/boedo.dcl.eth/"),
            Some("boedo.dcl.eth".to_owned())
        );
        // the current realm is known by its about url
        assert_eq!(
            world_name("https://worlds-content-server.decentraland.org/world/boedo.dcl.eth/about"),
            Some("boedo.dcl.eth".to_owned())
        );
    }

    #[test]
    fn names_a_world_at_the_gateway_origin() {
        let worlds = "https://dcl.example/worlds-content-server";
        for realm in [
            "https://dcl.example/worlds-content-server/world/boedo.dcl.eth",
            "https://dcl.example/world/boedo.dcl.eth",
            "https://dcl.example/world/boedo.dcl.eth/about",
            "https://DCL.example:443/world/boedo.dcl.eth",
            "https://dcl.example//worlds-content-server//%77orld//boedo%2Edcl.eth",
            "https://dcl.example./WoRlDs-CoNtEnT-SeRvEr/WORLD/Boedo.dcl.eth",
            "https://dcl.example/world/boedo.dcl.eth?realm=x#y",
        ] {
            assert_eq!(
                world_name_on(realm, worlds),
                Some("boedo.dcl.eth".to_owned()),
                "{realm}"
            );
        }
        for realm in [
            "https://other.example/world/boedo.dcl.eth",
            "https://dcl.example.evil/world/boedo.dcl.eth",
            "http://dcl.example/world/boedo.dcl.eth",
            "https://dcl.example:8443/world/boedo.dcl.eth",
            "https://dcl.example/worlds-content-server-x/world/boedo.dcl.eth",
            "https://dcl.example/main",
            "https://dcl.example/world/",
        ] {
            assert_eq!(world_name_on(realm, worlds), None, "{realm}");
        }
    }

    #[test]
    fn hosted_world_admission_recognizes_official_aliases() {
        use super::admission_world;
        for realm in [
            "https://worlds-content-server.decentraland.org/world/club.dcl.eth",
            "https://gateway.decentraland.org/worlds-content-server/world/club.dcl.eth",
            "https://gateway.decentraland.zone/dcl-name-stats/world/club.dcl.eth",
            "https://gateway.decentraland.org/worlds/world/club.dcl.eth",
            "https://gateway.decentraland.org//%77orlds//world//%63lub.dcl.eth",
            "https://gateway.decentraland.org/peer/world/club.dcl.eth",
            "https://gateway.decentraland.zone/peer/worlds-content-server/world/club.dcl.eth",
            "https://gateway.decentraland.org./WORLDS-CONTENT-SERVER/World/Club.dcl.eth",
            "https://worlds-content-server.decentraland.org/World/club.dcl.eth",
            "https://worlds-content-server.decentraland.zone/world/club.dcl.eth",
        ] {
            assert_eq!(admission_world(realm).as_deref(), Some("club.dcl.eth"));
        }
        assert!(admission_world("https://realm.example/world/club.dcl.eth").is_none());
        assert!(admission_world("https://realm-provider-ea.decentraland.org/main").is_none());
    }

    #[test]
    fn a_wrong_password_reprompts_and_only_the_correct_answer_is_returned() {
        use std::{
            future::Future,
            pin::pin,
            task::{Context, Poll, Waker},
        };
        let (_sender, latest) = super::watch::channel(super::Issued {
            id: 1,
            refusal: super::SUPERSEDED,
        });
        let mut current = super::Superseded { id: 1, latest };
        let (sender, mut prompts) = tokio::sync::mpsc::unbounded_channel();
        let prompter = super::WorldPasswordPrompter(sender);
        let mut check = pin!(super::check_world_password(
            "club.dcl.eth",
            None,
            Some(&prompter),
            &mut current,
            |password| async move {
                if password == "right" {
                    Ok(password)
                } else {
                    Err("Incorrect password".to_owned())
                }
            },
        ));
        let mut cx = Context::from_waker(Waker::noop());
        for (error, answer) in [(None, "wrong"), (Some("Incorrect password"), "right")] {
            assert!(check.as_mut().poll(&mut cx).is_pending());
            let prompt = prompts.try_recv().unwrap();
            assert_eq!(prompt.error.as_deref(), error);
            prompt.answer.send(Some(answer.to_owned())).unwrap();
        }
        assert!(
            matches!(check.as_mut().poll(&mut cx), Poll::Ready(Ok(Some(password))) if password == "right")
        );
        assert!(prompts.try_recv().is_err());
    }

    #[test]
    fn a_cancelled_check_cannot_enqueue_or_retry_a_password_prompt() {
        use super::*;

        for saved in [None, Some("old".to_owned())] {
            let issued = |id| Issued {
                id,
                refusal: SUPERSEDED,
            };
            let (changes, latest) = watch::channel(issued(1));
            let mut first = Superseded { id: 1, latest };
            let (sender, mut prompts) = tokio::sync::mpsc::unbounded_channel();
            let prompter = WorldPasswordPrompter(sender);
            if saved.is_none() {
                // The permissions response won its poll, then a new login took over.
                changes.send_replace(issued(2));
            }
            let result = async_std::task::block_on(check_world_password(
                "old.dcl.eth",
                saved,
                Some(&prompter),
                &mut first,
                |_| async {
                    // Cancellation during the last poll of a failed validation.
                    changes.send_replace(issued(2));
                    Err("Incorrect password".to_owned())
                },
            ));
            assert!(matches!(
                result,
                Err(RealmChangeError::Interrupted(SUPERSEDED))
            ));
            assert!(prompts.try_recv().is_err());
        }
    }

    #[test]
    fn cancellation_wins_over_a_ready_password_result() {
        let (_sender, latest) = super::watch::channel(super::Issued {
            id: 2,
            refusal: super::SUPERSEDED,
        });
        let mut first = super::Superseded { id: 1, latest };
        let result = async_std::task::block_on(
            first.while_current(async { panic!("the superseded check ran") }),
        );
        assert!(matches!(
            result,
            Err(super::RealmChangeError::Interrupted(super::SUPERSEDED))
        ));
    }

    #[test]
    fn redirects_cannot_change_which_world_was_checked() {
        let club = crate::map_realm_name("club.dcl.eth");
        let about = format!("{club}/about");
        let alternate =
            "https://worlds-content-server.decentraland.org//%77orld//club%2edcl.eth/about";
        assert!(!super::redirects_into_world(&club, &about));
        assert!(!super::redirects_into_world(&club, alternate));
        assert!(super::redirects_into_world(
            "https://example.org",
            alternate
        ));
        assert!(super::redirects_into_world(
            &crate::map_realm_name("other.dcl.eth"),
            alternate
        ));
        assert!(super::redirects_into_world("https://example.org", &about));
        assert!(super::redirects_into_world(
            &crate::map_realm_name("other.dcl.eth"),
            &about
        ));
        assert!(super::redirects_into_world(
            &club,
            "https://worlds-content-server.decentraland.zone/World/club.dcl.eth/about"
        ));
        assert!(!super::redirects_into_world(
            "https://example.org",
            "https://example.org/main/about"
        ));
    }

    #[test]
    fn malformed_world_routes_are_refused_instead_of_becoming_regular_realms() {
        for route in [
            "world%2Fclub.dcl.eth",
            "world/bad name",
            "world/a..dcl.eth",
            "world/.dcl.eth",
            "world/no-suffix",
            "world/",
            "world//",
        ] {
            let address = format!("https://gateway.decentraland.org/{route}");
            assert!(super::requires_admission(&address));
            assert!(super::invalid_world_address(&address));
            assert!(super::redirects_into_world("https://example.org", &address));
        }
        assert!(!super::requires_admission("https://example.org/main"));
    }

    #[test]
    fn a_world_is_loaded_at_its_checked_address() {
        let canonical = "https://worlds-content-server.decentraland.org/world/club.dcl.eth";
        for realm in [
            "Club.dcl.eth",
            "https://worlds-content-server.decentraland.org//World/Club%2Edcl.eth/",
            "https://worlds-content-server.decentraland.org/world/club.dcl.eth/about",
            "https://worlds-content-server.decentraland.org/world/club.dcl.eth?x=1#entry",
        ] {
            assert_eq!(crate::map_realm_name(realm), canonical, "{realm}");
        }
    }

    #[test]
    fn only_local_world_aliases_map_to_the_configured_server() {
        let canonical = crate::map_realm_name("club.dcl.eth");
        for prefix in ["peer", "worlds"] {
            assert_eq!(
                crate::map_realm_name(&format!(
                    "https://gateway.decentraland.org/{prefix}/world/club.dcl.eth"
                )),
                canonical
            );
        }
        for realm in [
            "https://gateway.decentraland.org/World/club.dcl.eth",
            "http://gateway.decentraland.org/worlds/world/club.dcl.eth",
            "http://worlds-content-server.decentraland.org/world/club.dcl.eth",
            "https://gateway.decentraland.org//%70eer//world/club%2Edcl.eth",
        ] {
            assert_eq!(crate::map_realm_name(realm), canonical);
        }
        for realm in [
            "https://test.decentraland.org/world/club.dcl.eth",
            "https://gateway.decentraland.zone/world/club.dcl.eth",
            "https://gateway.decentraland.org:8080/world/club.dcl.eth",
            "http://gateway.decentraland.org:8080/world/club.dcl.eth/",
            "http://gateway.decentraland.zone/world/club.dcl.eth/",
        ] {
            assert_eq!(crate::map_realm_name(realm), realm);
            assert!(super::admission_world(realm).is_some());
        }
    }

    #[test]
    fn a_url_trusted_as_a_name_stays_on_the_configured_service() {
        for realm in [
            "http://gateway.decentraland.org:8080/world/club.dcl.eth",
            "http://gateway.decentraland.zone/world/club.dcl.eth",
            "http://other.example/club.dcl.eth",
        ] {
            assert!(common::trusted_realm::trusts_as_world_name(realm));
            assert!(super::local_alias(realm).is_none());
            let mapped = crate::map_realm_name(realm);
            assert!(mapped.starts_with("https://worlds-content-server.decentraland.org/world/"));
            assert!(super::invalid_world_address(&mapped));
        }
    }

    #[test]
    fn other_realms_are_not_worlds() {
        assert_eq!(
            world_name("https://realm-provider-ea.decentraland.org/main"),
            None
        );
        assert_eq!(
            world_name("https://worlds-content-server.decentraland.org/world/"),
            None
        );
        assert_eq!(
            world_name("https://worlds-content-server.decentraland.zone/world/boedo.dcl.eth"),
            None
        );
    }
}
