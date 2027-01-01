//! Outbound mail: the confirmation email of the set-email flow and the
//! `email` delivery channel of the outbox worker (rendered per type by
//! `templates`), both SendGrid dynamic templates over the ONE outbound client (SendGrid and Turnstile are fixed
//! public hosts, so the guard costs nothing). Unconfigured means refused
//! loudly for the confirmation (the caller answers 500) and held `pending` for a
//! delivery row: never a silent success.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::http::header::{AUTHORIZATION, CONTENT_TYPE};
use parking_lot::RwLock;
use serde_json::{Value as Json, json};
use uuid::Uuid;

use super::disposable::{Source, TOPIC};
use super::errors::ApiError;
use super::{signing, templates};
use crate::explore::api::feature_flags::Snapshot;
use crate::http::{Outbound, SendError};
use futures::FutureExt;
use tokio::sync::Notify;

pub const CODE_LEN: usize = 32;
const TURNSTILE_VERIFY_URL: &str = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
/// Maximum age of a last-good list during an outage.
const MAX_AGE: Duration = Duration::from_secs(24 * 3600);
/// The first validation after this interval starts a refresh.
const DISPOSABLE_REFRESH: Duration = Duration::from_secs(3600);
/// Minimum wait before another request retries a failed fetch.
const DISPOSABLE_RETRY: Duration = Duration::from_secs(60);
const DISPOSABLE_TIMEOUT: Duration = Duration::from_secs(30);
const DISPOSABLE_MAX_BYTES: usize = 4 * 1024 * 1024;
/// `DISPOSABLE_EMAIL_DOMAINS_MIN`'s default: the upstream list holds thousands, so fewer is a broken download.
pub const DISPOSABLE_MIN_DOMAINS: usize = 1000;
/// The `dapps` flag that turns the confirm-email challenge on.
pub const TURNSTILE_FLAG: &str = "turnstile-verification";
/// The `dapps` flag whose variant lists refused email domains.
pub const BLACKLISTED_DOMAINS_FLAG: &str = "credits-blacklisted-domains";

/// The node's `dapps` flags (the communities mirror); empty, every flag is off.
#[derive(Clone)]
pub struct DappsFlags(pub Arc<Snapshot>);

impl Default for DappsFlags {
    fn default() -> Self {
        Self(Arc::new(Snapshot::empty()))
    }
}

impl std::fmt::Debug for DappsFlags {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("DappsFlags")
    }
}

/// 32 hex characters (a v4 uuid: 122 random bits); the old crate drew 32
/// alphanumerics from `rand`, which v2 does not otherwise depend on. The
/// confirm route checks length and equality only.
pub fn make_code() -> String {
    Uuid::new_v4().simple().to_string()
}

#[derive(Clone, Default)]
pub struct EmailConfig {
    pub notifications_cdn_url: String,
    pub shop_email_assets_url: String,
    pub sendgrid_api_key: Option<String>,
    pub sendgrid_account_api_key: Option<String>,
    /// `SENDGRID_API_URL`; empty means no SendGrid.
    pub api_url: String,
    /// `DISPOSABLE_EMAIL_DOMAINS_URL`; empty fetches no list.
    pub disposable_list_url: String,
    /// `DISPOSABLE_EMAIL_DOMAINS_MIN`: a download with fewer domains keeps the previous list.
    pub disposable_min_domains: usize,
    pub from_email: Option<String>,
    /// The generic dynamic template (old `SENDGRID_EMAIL_TEMPLATE_ID`): the
    /// outbox's `email` channel, the confirmation and the ad-hoc email; unset,
    /// every delivery row stays pending.
    pub notification_template_id: Option<String>,
    /// `SENDGRID_VALIDATE_EMAIL_TEMPLATE_ID`: the account confirmation's own template, when set.
    pub validate_email_template_id: Option<String>,
    /// `SENDGRID_VALIDATE_CREDITS_EMAIL_TEMPLATE_ID`: the credits confirmation's own template, when set.
    pub validate_credits_email_template_id: Option<String>,
    pub account_base_url: String,
    pub turnstile_secret_key: Option<String>,
    pub domain_blacklist: Vec<String>,
    /// `SENDGRID_SANDBOX_MODE`: SendGrid validates the generic-template mail but delivers none.
    pub sandbox_mode: bool,
    /// `ENV`: the `environment` custom arg of a notification email.
    pub environment: String,
    /// `turnstile-verification` and `credits-blacklisted-domains`.
    pub dapps_flags: DappsFlags,
}

impl std::fmt::Debug for EmailConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EmailConfig").finish_non_exhaustive()
    }
}

impl EmailConfig {
    /// `EMAIL_DOMAIN_BLACKLIST`: comma-separated, lowercased, blanks dropped.
    pub fn parse_domain_blacklist(raw: &str) -> Vec<String> {
        raw.split(',')
            .map(|d| d.trim().to_lowercase())
            .filter(|d| !d.is_empty())
            .collect()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EmailSource {
    Account,
    Credits,
}

impl EmailSource {
    pub fn as_str(self) -> &'static str {
        match self {
            EmailSource::Account => "account",
            EmailSource::Credits => "credits",
        }
    }

    pub fn from_credits_workflow(is_credits: bool) -> Self {
        if is_credits {
            EmailSource::Credits
        } else {
            EmailSource::Account
        }
    }

    pub fn parse(s: &str) -> Self {
        match s {
            "credits" => EmailSource::Credits,
            _ => EmailSource::Account,
        }
    }
}

pub use crate::shared::notifications::SendFailure;

/// Where a notification email's signed unsubscribe links point.
#[derive(Clone)]
struct Unsubscribe {
    signing_key: String,
    base_url: String,
}

#[derive(Clone)]
pub struct EmailSender {
    cfg: EmailConfig,
    http: Outbound,
    unsubscribe: Option<Unsubscribe>,
    /// The last disposable-domain list fetched; shared by every clone.
    disposable: Arc<RwLock<Disposable>>,
    source: Option<Source>,
    ready: Arc<Notify>,
    hint: Arc<std::sync::OnceLock<Arc<Notify>>>,
    failed_fetch: Arc<tokio::sync::Mutex<Option<Instant>>>,
}

#[derive(Default)]
struct Disposable {
    domains: HashSet<String>,
    fetched_at: Option<Instant>,
    stored_age: Duration,
}

/// A lost publication hint must still leave room for takeover and a
/// 40-second publication within the follower's 90-second budget.
/// Use a random byte from a v4 UUID to spread followers across half the window.
fn follower_delay(warm: bool, attempt: u32, jitter: u8) -> Duration {
    let initial_ms = if warm { 2_000 } else { 250 };
    let ceiling = (initial_ms << attempt.min(4)).min(4_000_u64);
    Duration::from_millis(ceiling / 2 + ceiling / 2 * u64::from(jitter) / 255)
}

impl EmailSender {
    pub fn new(cfg: EmailConfig, http: Outbound) -> Self {
        Self {
            cfg,
            http,
            unsubscribe: None,
            disposable: Arc::default(),
            source: None,
            ready: Arc::default(),
            hint: Arc::default(),
            failed_fetch: Arc::default(),
        }
    }

    /// `SIGNING_KEY` and `NOTIFICATIONS_SERVICE_BASE_URL`; without a key no notification email goes out.
    pub fn with_unsubscribe(mut self, signing_key: Option<&str>, base_url: &str) -> Self {
        self.unsubscribe = signing_key.filter(|k| !k.is_empty()).map(|k| Unsubscribe {
            signing_key: k.to_string(),
            base_url: base_url.to_string(),
        });
        self
    }

    /// Key, sender and the notification template are set; a missing
    /// signing key holds deliveries pending instead ([`Self::has_signing_key`]).
    pub fn notifications_configured(&self) -> bool {
        self.html_configured() && self.cfg.notification_template_id.is_some()
    }

    pub fn has_signing_key(&self) -> bool {
        self.unsubscribe.is_some()
    }

    /// The old domain validator's rules: more than one dot, or a leading or
    /// trailing dot, in the local part; a disposable domain; a domain in the
    /// `credits-blacklisted-domains` flag variant or in `EMAIL_DOMAIN_BLACKLIST`.
    pub fn is_domain_blacklisted(&self, email: &str) -> bool {
        let Some((local, domain)) = email.split_once('@') else {
            return true;
        };
        if domain.contains('@')
            || local.matches('.').count() > 1
            || local.starts_with('.')
            || local.ends_with('.')
        {
            return true;
        }
        let domain = domain.to_lowercase();
        if self.disposable.read().domains.contains(&domain) {
            return true;
        }
        let flagged = self
            .cfg
            .dapps_flags
            .0
            .variant_values("dapps", BLACKLISTED_DOMAINS_FLAG)
            .unwrap_or_default();
        flagged
            .iter()
            .chain(&self.cfg.domain_blacklist)
            .any(|d| d == &domain)
    }

    pub(super) fn with_domain_cache(mut self, pool: sqlx::PgPool) -> Self {
        if !self.cfg.disposable_list_url.is_empty() {
            self.source = Some(Source::new(
                pool,
                &self.cfg.disposable_list_url,
                self.cfg.disposable_min_domains,
            ));
        }
        self
    }

    pub(super) fn watch_domains(&self, jobs: &crate::jobs::Jobs) {
        if self.source.is_some() {
            let signal = self.hint.get_or_init(|| jobs.lazy_signal(TOPIC));
            assert!(
                jobs.owns_cache_signal(TOPIC, signal),
                "domain signals must share one listener"
            );
        }
    }

    async fn download(&self, url: &str) -> anyhow::Result<Vec<u8>> {
        let body = tokio::time::timeout(DISPOSABLE_TIMEOUT, async {
            let mut resp = self.http.get(url).send().await.map_err(|error| {
                // The outbound guard can include its target in a refusal.
                // Keep only bounded transport categories in refresh logs.
                let cause = if error.is_timeout() {
                    "timeout"
                } else if error.is_connect() {
                    "connection"
                } else if error.is_request() {
                    "request"
                } else {
                    "refusal or protocol"
                };
                anyhow::anyhow!("domain download failed ({cause})")
            })?;
            let status = resp.status();
            if !status.is_success() {
                anyhow::bail!("disposable email domains: {status}");
            }
            let mut body = Vec::new();
            while let Some(chunk) = resp.chunk().await.map_err(|e| e.without_url())? {
                if body.len() + chunk.len() > DISPOSABLE_MAX_BYTES {
                    anyhow::bail!("disposable email domains: over {DISPOSABLE_MAX_BYTES} bytes");
                }
                body.extend_from_slice(&chunk);
            }
            Ok(body)
        })
        .await
        .map_err(|_| anyhow::anyhow!("disposable email domains: timed out"))??;
        Ok(body)
    }

    fn parse_domains(body: &[u8], min_domains: usize) -> anyhow::Result<HashSet<String>> {
        let domains: HashSet<String> = String::from_utf8_lossy(body)
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty() && !l.starts_with('#'))
            .map(str::to_lowercase)
            .collect();
        let count = domains.len();
        if count < min_domains {
            anyhow::bail!(
                "disposable email domains: {count} domains, expected at least {min_domains}"
            );
        }
        Ok(domains)
    }

    fn install(&self, domains: HashSet<String>, stored_age: Duration) {
        *self.disposable.write() = Disposable {
            domains,
            fetched_at: Some(Instant::now()),
            stored_age,
        };
        self.ready.notify_waiters();
    }

    #[cfg(test)]
    pub async fn refresh_disposable_domains(
        &self,
        url: &str,
        min_domains: usize,
    ) -> anyhow::Result<usize> {
        let domains = Self::parse_domains(&self.download(url).await?, min_domains)?;
        let count = domains.len();
        self.install(domains, Duration::ZERO);
        Ok(count)
    }

    fn usable_for(&self, limit: Duration) -> bool {
        let held = self.disposable.read();
        held.fetched_at
            .is_some_and(|at| held.stored_age.saturating_add(at.elapsed()) < limit)
    }

    fn disposable_due(&self) -> bool {
        !self.usable_for(DISPOSABLE_REFRESH)
    }

    async fn load_shared(&self, source: &Source) -> anyhow::Result<()> {
        if let Some((body, age)) = source.load().await?
            && age < MAX_AGE
        {
            self.install(
                Self::parse_domains(&body, self.cfg.disposable_min_domains)?,
                age,
            );
        }
        Ok(())
    }

    async fn refresh(&self) -> anyhow::Result<()> {
        let owner = Uuid::new_v4();
        if let Some(source) = &self.source {
            self.load_shared(source).await?;
            if !self.disposable_due() {
                return Ok(());
            }
            if !source.claim(owner).await? {
                // A peer may have published between our read and claim.
                // Only the detached task waits for the owner. Warm requests
                // already have the installed snapshot. Keep the local guard
                // until publication so a burst cannot start competing claims.
                let mut attempt = 0_u32;
                loop {
                    while source.downloading().await? {
                        let interval = follower_delay(
                            self.usable_for(MAX_AGE),
                            attempt,
                            Uuid::new_v4().as_bytes()[0],
                        );
                        attempt = attempt.saturating_add(1);
                        if let Some(signal) = self.hint.get() {
                            let _ = tokio::time::timeout(interval, signal.notified()).await;
                        } else {
                            tokio::time::sleep(interval).await;
                        }
                    }
                    self.load_shared(source).await?;
                    if !self.disposable_due() {
                        return Ok(());
                    }
                    if source.claim(owner).await? {
                        break;
                    }
                    // A peer won takeover. Follow it under the same detached
                    // deadline, without marking a healthy download as failed.
                    if !source.downloading().await? {
                        self.load_shared(source).await?;
                        anyhow::ensure!(
                            !self.disposable_due(),
                            "peer did not publish a fresh domain list"
                        );
                        return Ok(());
                    }
                }
            }
        }
        // Only the claim owner needs to fit into the 45-second slot.
        tokio::time::timeout(Duration::from_secs(40), self.publish_domains(owner)).await?
    }

    async fn publish_domains(&self, owner: Uuid) -> anyhow::Result<()> {
        let download = async {
            let body = self.download(&self.cfg.disposable_list_url).await?;
            let domains = Self::parse_domains(&body, self.cfg.disposable_min_domains)?;
            Ok::<_, anyhow::Error>((body, domains))
        }
        .await;
        if let Some(source) = &self.source {
            let body = download.as_ref().ok().map(|(body, _)| body.as_slice());
            anyhow::ensure!(
                source.finish(owner, body).await?,
                "refresh ownership changed"
            );
        }
        self.install(download?.1, Duration::ZERO);
        Ok(())
    }

    fn take_publication_hint(&self) -> bool {
        self.hint
            .get()
            .is_some_and(|hint| hint.notified().now_or_never().is_some())
    }

    /// The owned guard keeps one refresh alive across client disconnects.
    /// Cold requests wait only until a usable local or persisted list arrives.
    pub(super) async fn ensure_domains(&self) -> Result<(), ApiError> {
        if self.cfg.disposable_list_url.is_empty() {
            return Ok(());
        }
        if !self.disposable_due() {
            // NOTIFY can arrive after installation, including on the publisher.
            // Consume that permit while fresh so it cannot bypass later backoff.
            self.take_publication_hint();
            return Ok(());
        }
        let ready = self.ready.notified();
        if let Ok(mut failure) = self.failed_fetch.clone().try_lock_owned() {
            let signaled = self.take_publication_hint();
            if self.disposable_due()
                && (signaled || failure.is_none_or(|at| at.elapsed() >= DISPOSABLE_RETRY))
            {
                let sender = self.clone();
                crate::shared::task::spawn(async move {
                    let result = crate::jobs::shared_cache::measured_refresh(
                        TOPIC,
                        Duration::from_secs(90),
                        sender.refresh(),
                    )
                    .await;
                    match result {
                        Ok(()) => {
                            if failure.take().is_some() {
                                tracing::info!("disposable email domains recovered");
                            }
                        }
                        Err(error) => {
                            if failure.replace(Instant::now()).is_none() {
                                tracing::warn!(error = %format!("{error:#}"), "disposable email domain refresh unavailable");
                            }
                        }
                    }
                });
            }
        }
        if !self.usable_for(MAX_AGE) {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(2)) => {},
                _ = ready => {},
                _ = self.failed_fetch.lock() => {},
            }
        }
        if !self.usable_for(MAX_AGE) {
            return Err(ApiError::service_unavailable(
                "Email validation unavailable",
            ));
        }
        Ok(())
    }

    pub(super) async fn check_domain(&self, email: &str) -> Result<bool, ApiError> {
        self.ensure_domains().await?;
        Ok(self.is_domain_blacklisted(email))
    }

    /// The challenge's secret while the `turnstile-verification` flag is on; `None` turns the check off.
    pub fn turnstile_secret(&self) -> Option<&str> {
        self.cfg
            .turnstile_secret_key
            .as_deref()
            .filter(|_| self.cfg.dapps_flags.0.enabled("dapps", TURNSTILE_FLAG))
    }

    /// The account site's page the confirmation links to, as the old inbox built it:
    /// the challenge page while Turnstile is on, else the source's own confirm page.
    pub fn confirm_url(&self, source: EmailSource, address: &str, code: &str) -> String {
        let base = self.cfg.account_base_url.trim_end_matches('/');
        match (self.turnstile_secret().is_some(), source) {
            (true, _) => format!(
                "{base}/confirm-email-challenge/{code}?address={address}&source={}",
                source.as_str()
            ),
            (false, EmailSource::Credits) => {
                format!("{base}/credits-email-confirmed/{code}?address={address}")
            }
            (false, EmailSource::Account) => {
                format!("{base}/confirm-email/{code}?address={address}")
            }
        }
    }

    fn send_url(&self) -> String {
        format!("{}/v3/mail/send", self.cfg.api_url.trim_end_matches('/'))
    }

    async fn sendgrid(&self, api_key: &str, body: &Json) -> Result<Option<String>, SendFailure> {
        let resp = self
            .http
            .post(self.send_url())
            .header(AUTHORIZATION, format!("Bearer {api_key}"))
            .json(&body)
            .send()
            .await
            .map_err(|e| {
                let text = format!("sendgrid request failed: {e}");
                let never_left = match &e {
                    SendError::Refused(_) | SendError::Unresolved(_) => true,
                    SendError::Http(e) => e.is_connect() || e.is_builder(),
                };
                if never_left {
                    SendFailure::Transient(text)
                } else {
                    SendFailure::Unanswered(text)
                }
            })?;
        let status = resp.status();
        if status.is_success() {
            let message_id = resp
                .headers()
                .get("x-message-id")
                .and_then(|v| v.to_str().ok())
                .map(|s| s.to_string());
            return Ok(message_id);
        }
        let detail = refusal_fields(&resp.text().await.unwrap_or_default());
        tracing::error!(status = %status, fields = %detail, "SendGrid send failed");
        match status.as_u16() {
            401 | 403 => Err(SendFailure::KeyRefused),
            429 | 500.. => Err(SendFailure::Transient(format!("sendgrid {status}"))),
            _ => Err(SendFailure::Permanent(format!(
                "sendgrid {status}: {detail}"
            ))),
        }
    }

    /// The source's own `SENDGRID_VALIDATE_*` template when set (and `true`), else the generic one.
    fn confirmation_template(&self, source: EmailSource) -> (Option<&str>, bool) {
        let own = match source {
            EmailSource::Account => self.cfg.validate_email_template_id.as_deref(),
            EmailSource::Credits => self.cfg.validate_credits_email_template_id.as_deref(),
        };
        match own {
            Some(id) => (Some(id), true),
            None => (self.cfg.notification_template_id.as_deref(), false),
        }
    }

    /// The old inbox's validate-email / validate-credits-email body through
    /// the generic template.
    pub async fn send_confirmation(
        &self,
        source: EmailSource,
        to: &str,
        address: &str,
        code: &str,
        user_name: Option<&str>,
    ) -> Result<Option<String>, SendFailure> {
        let link = self.confirm_url(source, address, code);
        let mut data = validate_email_data(source, &link, user_name);
        let (template, own) = self.confirmation_template(source);
        if own {
            // The dedicated templates' own fields.
            data["confirmUrl"] = json!(link);
            data["code"] = json!(code);
            data["source"] = json!(source.as_str());
        }
        let key = match source {
            EmailSource::Account => self
                .cfg
                .sendgrid_account_api_key
                .as_deref()
                .or(self.cfg.sendgrid_api_key.as_deref()),
            EmailSource::Credits => self.cfg.sendgrid_api_key.as_deref(),
        };
        let sent = self
            .send_with_template(
                key,
                template,
                to,
                data,
                json!({ "email_type": "validation_attempt" }),
            )
            .await;
        match &sent {
            Ok(message_id) => tracing::info!(
                source = source.as_str(),
                ?message_id,
                "confirmation email sent"
            ),
            Err(SendFailure::NotConfigured | SendFailure::NoSigningKey) => tracing::error!(
                source = source.as_str(),
                "SendGrid not configured; cannot send confirmation email"
            ),
            Err(_) => {}
        }
        sent
    }

    /// One message through the generic template with the old sendgrid-client's
    /// `dynamic_template_data` (`address` is the recipient) and `custom_args`
    /// (`environment` and a fresh `tracking_id` unless given).
    pub async fn send_generic(
        &self,
        to: &str,
        data: Json,
        custom_args: Json,
    ) -> Result<Option<String>, SendFailure> {
        self.send_with_template(
            self.cfg.sendgrid_api_key.as_deref(),
            self.cfg.notification_template_id.as_deref(),
            to,
            data,
            custom_args,
        )
        .await
    }

    async fn send_with_template(
        &self,
        api_key: Option<&str>,
        template_id: Option<&str>,
        to: &str,
        data: Json,
        custom_args: Json,
    ) -> Result<Option<String>, SendFailure> {
        let (Some(api_key), Some(from), Some(template_id), true) = (
            api_key,
            self.cfg.from_email.as_deref(),
            template_id,
            !self.cfg.api_url.trim().is_empty(),
        ) else {
            return Err(SendFailure::NotConfigured);
        };
        let body = self.template_body(from, template_id, to, data, custom_args);
        self.sendgrid(api_key, &body).await
    }

    /// The old sendgrid-client's body; `SENDGRID_SANDBOX_MODE` rides here only.
    fn template_body(
        &self,
        from: &str,
        template_id: &str,
        to: &str,
        mut data: Json,
        mut custom_args: Json,
    ) -> Json {
        data["address"] = json!(to);
        custom_args["environment"] = json!(self.cfg.environment);
        if custom_args.get("tracking_id").is_none() {
            custom_args["tracking_id"] = json!(Uuid::new_v4().to_string());
        }
        json!({
            "personalizations": [{ "to": [{ "email": to }], "dynamic_template_data": data }],
            "from": { "email": from, "name": "Decentraland" },
            "template_id": template_id,
            "custom_args": custom_args,
            "mail_settings": { "sandbox_mode": { "enable": self.cfg.sandbox_mode } },
        })
    }

    /// Key, sender and API URL are set: a code-rendered message can go out.
    pub fn html_configured(&self) -> bool {
        self.cfg.sendgrid_api_key.is_some()
            && self.cfg.from_email.is_some()
            && !self.cfg.api_url.trim().is_empty()
    }

    /// `TURNSTILE_SECRET_KEY` is set but the flag is off, so confirm-email runs no challenge.
    pub fn turnstile_secret_without_flag(&self) -> bool {
        self.cfg.turnstile_secret_key.is_some() && self.turnstile_secret().is_none()
    }

    /// One code-rendered message (a subject, an HTML body and its text
    /// twin, the Shop's availability alert) through the same key and
    /// sender; `custom_args` ride on the personalization so a redelivery
    /// is recognisable. The provider's message id when it gives one.
    pub async fn send_html(
        &self,
        to: &str,
        subject: &str,
        html: &str,
        text: &str,
        custom_args: &Json,
    ) -> Result<Option<String>, SendFailure> {
        let (Some(api_key), Some(from), true) = (
            self.cfg.sendgrid_api_key.as_deref(),
            self.cfg.from_email.as_deref(),
            self.html_configured(),
        ) else {
            return Err(SendFailure::NotConfigured);
        };
        let body = json!({
            "personalizations": [{ "to": [{ "email": to }], "custom_args": custom_args }],
            "from": { "email": from },
            "subject": subject,
            "content": [
                { "type": "text/plain", "value": text },
                { "type": "text/html", "value": html },
            ],
        });
        self.sendgrid(api_key, &body).await
    }

    /// The old processor's `dynamic_template_data`: the type's rendered
    /// fields, signed unsubscribe links and the account link. `None` when the
    /// type has no template.
    pub fn notification_data(
        &self,
        to: &str,
        address: &str,
        kind: &str,
        metadata: &Json,
    ) -> Result<Option<Json>, SendFailure> {
        let Some(unsubscribe) = &self.unsubscribe else {
            return Err(SendFailure::NoSigningKey);
        };
        let Some(rendered) = templates::render(kind, address, metadata, &self.cfg)
            .map_err(SendFailure::Permanent)?
        else {
            return Ok(None);
        };
        // `new URL(path, base)`: the absolute path replaces any base path.
        let sign = |path: String| {
            url::Url::parse(&unsubscribe.base_url)
                .and_then(|base| base.join(&path))
                .ok()
                .and_then(|u| signing::sign_url(&unsubscribe.signing_key, u.as_str()))
                .ok_or_else(|| SendFailure::Permanent(format!("unsignable unsubscribe url {path}")))
        };
        let mut data = serde_json::Map::new();
        data.insert(
            "subject".into(),
            rendered.fields.get("subject").cloned().unwrap_or_default(),
        );
        data.insert("address".into(), json!(to));
        data.insert("content".into(), json!(rendered.content));
        // Absent fields stay absent, as `JSON.stringify` dropped them.
        for key in [
            "actionButtonLink",
            "actionButtonText",
            "title",
            "titleHighlight",
            "bannerUrl",
            "bannerLabel",
        ] {
            if let Some(v) = rendered.fields.get(key) {
                data.insert(key.into(), v.clone());
            }
        }
        // `titleHighlight` goes raw in every email: the template's `{{ }}` escapes it. The link only percent-encodes
        // attribute-breaking characters, so it reads the same under `{{ }}` and
        // `{{{ }}}`, and a non-http(s) link drops the button.
        if let Some(Json::String(link)) = data.get("actionButtonLink").cloned() {
            if is_http_link(&link) {
                data.insert("actionButtonLink".into(), json!(attribute_safe_link(&link)));
            } else if !link.is_empty() {
                data.remove("actionButtonLink");
                data.remove("actionButtonText");
            }
        }
        data.insert(
            "unsubscribeAllUrl".into(),
            json!(sign(format!("/unsubscribe/{address}"))?),
        );
        data.insert(
            "unsubscribeOneUrl".into(),
            json!(sign(format!("/unsubscribe/{address}/{kind}"))?),
        );
        data.insert("accountLink".into(), json!(self.cfg.account_base_url));
        Ok(Some(Json::Object(data)))
    }

    /// One notification rendered for its type through the generic template;
    /// the id rides in `custom_args` so a redelivery is recognisable.
    pub async fn send_notification(
        &self,
        to: &str,
        address: &str,
        notification_id: Uuid,
        kind: &str,
        metadata: &Json,
    ) -> Result<(), SendFailure> {
        if !self.notifications_configured() {
            return Err(SendFailure::NotConfigured);
        }
        let Some(data) = self.notification_data(to, address, kind, metadata)? else {
            return Err(SendFailure::Permanent(format!(
                "no email template for {kind}"
            )));
        };
        let id = notification_id.to_string();
        let custom_args = json!({
            "tracking_id": id,
            "email_type": "notification",
            "notification_id": id,
        });
        self.send_generic(to, data, custom_args).await.map(|_| ())
    }
}

/// What `set-email` answers when its confirmation did not go out.
pub fn confirmation_error(failure: SendFailure) -> ApiError {
    ApiError::Internal(match failure {
        SendFailure::Transient(e) | SendFailure::Unanswered(e) => e,
        SendFailure::Permanent(_) | SendFailure::KeyRefused => {
            "failed to send confirmation email".into()
        }
        SendFailure::NotConfigured | SendFailure::NoSigningKey => {
            "email delivery is not configured".into()
        }
    })
}

/// Percent-encodes what could leave a quoted `href` or start markup (quotes,
/// angle brackets, backtick, whitespace and controls); `&`, `=`, `?` stay raw.
fn attribute_safe_link(link: &str) -> String {
    let mut out = String::with_capacity(link.len());
    for c in link.chars() {
        if matches!(c, '"' | '\'' | '<' | '>' | '`') || c.is_whitespace() || c.is_control() {
            let mut buf = [0u8; 4];
            for b in c.encode_utf8(&mut buf).bytes() {
                out.push_str(&format!("%{b:02X}"));
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// An absolute `http`/`https` URL.
pub(crate) fn is_http_link(link: &str) -> bool {
    url::Url::parse(link).is_ok_and(|u| matches!(u.scheme(), "http" | "https"))
}

#[cfg(test)]
tokio::task_local! {
    pub(super) static TEST_TURNSTILE_URL: String;
}

/// Turnstile's verdict and its `error-codes`. No secret configured passes
/// (the check is off); a missing token fails.
pub async fn verify_turnstile(
    http: &Outbound,
    secret: Option<&str>,
    token: Option<&str>,
) -> Result<(bool, Vec<String>), ApiError> {
    let Some(secret) = secret else {
        return Ok((true, Vec::new()));
    };
    let Some(token) = token.filter(|t| !t.is_empty()) else {
        return Ok((false, Vec::new()));
    };
    let form = format!(
        "secret={}&response={}",
        urlencoding::encode(secret),
        urlencoding::encode(token)
    );
    let endpoint = TURNSTILE_VERIFY_URL;
    #[cfg(test)]
    let endpoint = TEST_TURNSTILE_URL
        .try_with(Clone::clone)
        .unwrap_or_else(|_| endpoint.to_owned());
    let resp = http
        .post(endpoint)
        .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(form)
        .send()
        .await
        .map_err(|e| ApiError::Internal(format!("turnstile request failed: {e}")))?;
    let body: Json = resp
        .json()
        .await
        .map_err(|e| ApiError::Internal(format!("turnstile decode failed: {e}")))?;
    let codes = body["error-codes"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|c| c.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    Ok((body["success"].as_bool().unwrap_or(false), codes))
}

/// The refusal text of set-email and confirm-email.
pub const INVALID_EMAIL: &str = "Email address invalid. Please use a functioning email to continue";

/// `@dcl/schemas` `Email.validate`: `^[\w\-\.]+@([\w-]+\.)+[\w-]{2,}$` (ASCII `\w`).
pub fn is_valid_email(email: &str) -> bool {
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
    let Some((local, domain)) = email.split_once('@') else {
        return false;
    };
    let labels: Vec<&str> = domain.split('.').collect();
    !local.is_empty()
        && local.chars().all(|c| word(c) || c == '.')
        && labels.len() >= 2
        && labels.iter().all(|l| !l.is_empty() && l.chars().all(word))
        && labels.last().is_some_and(|l| l.len() >= 2)
}

/// Handlebars' `{{x}}` escaping, so rendered bodies match the old inbox's.
pub fn html_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#x27;"),
            '`' => out.push_str("&#x60;"),
            '=' => out.push_str("&#x3D;"),
            c => out.push(c),
        }
    }
    out
}

// from: notifications-workers@e2af2ee inbox/src/adapters/email-templates (Apache-2.0)
const VALIDATE_BUTTON: &str = r#"<p style='height: 41px; padding-top: 8px; padding-bottom: 8px;'>
  <a
    href='{link}'
    style='display: inline-block; background-color: #f03e53; color: #fff; text-decoration: none; padding: 10px 20px; border-radius: 5px; font-size: 16px; font-weight: bold;'
  >Click Here to Confirm Your Email</a>
</p>

<p>Or you can copy and paste this URL into the browser:
  <a href='{link}' style='font-size: 13px;'>{link}</a>
</p>"#;

/// The rendered validate-email / validate-credits-email template data.
pub fn validate_email_data(source: EmailSource, link: &str, user_name: Option<&str>) -> Json {
    let (intro, subject, banner, label) = match source {
        EmailSource::Account => (
            "<p>You're receiving this email because you signed up for email notifications from Decentraland.</p>\n<p>You'll be able to customize exactly what kind of notifications you'd like to receive (e.g., Marketplace, DAO, Events,\n  etc.), but you must first confirm your email.</p>",
            "[Action Needed] Confirm Your Email 📩",
            "dad9f8bb-b2c6-4d14-8a5c-27fcbbed0121",
            "Subscription Confirmation",
        ),
        EmailSource::Credits => (
            "<p>You're almost ready to start earning Marketplace Credits!<br>Click the button below to complete the email confirmation process.</p>",
            "[Action Needed] Confirm Your Email for Weekly Rewards 📩",
            "cb67605b-d594-4847-a163-34d0a1b27120",
            "Confirm Your Email",
        ),
    };
    let content = format!(
        "{intro}\n\n{}",
        VALIDATE_BUTTON.replace("{link}", &html_escape(link))
    );
    json!({
        "subject": subject,
        "content": content,
        "title": "Hey there",
        "titleHighlight": user_name.unwrap_or_default(),
        "bannerUrl": format!("http://cdn.mcauto-images-production.sendgrid.net/2322095804444b83/{banner}/600x240.png"),
        "bannerLabel": label,
    })
}

/// The rendered `common` template data of `POST /notifications/email`.
pub fn common_email_data(subject: &str, content: &str, title: &str, highlight: &str) -> Json {
    json!({
        "subject": html_escape(subject),
        "content": html_escape(content),
        "title": html_escape(title),
        "titleHighlight": highlight,
        "bannerUrl": "http://cdn.mcauto-images-production.sendgrid.net/2322095804444b83/519f099b-f5a6-4ef5-9d73-0319d560f6f5/600x240.png",
        "bannerLabel": "communication",
    })
}

/// What a SendGrid refusal may say in a log, a stored error or a response:
/// the request fields its `errors[]` blame (`personalizations.0.to.0.email`),
/// never their messages or the raw body, which can echo the recipient.
pub fn refusal_fields(body: &str) -> String {
    let fields: Vec<String> = serde_json::from_str::<Json>(body)
        .ok()
        .and_then(|v| v.get("errors")?.as_array().cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(|e| e.get("field")?.as_str().map(str::to_string))
        .filter(|f| {
            !f.is_empty()
                && f.len() <= 64
                && f.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-[]".contains(&b))
        })
        .collect();
    if fields.is_empty() {
        "no field named".to_string()
    } else {
        format!("fields {}", fields.join(", "))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_account_key_only_sends_account_confirmations() {
        use axum::http::{HeaderMap, StatusCode};
        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        let app = axum::Router::new().route(
            "/v3/mail/send",
            axum::routing::post(
                move |headers: HeaderMap, axum::Json(body): axum::Json<Json>| async move {
                    let key = headers[AUTHORIZATION].to_str().unwrap().to_owned();
                    let refused = key == "Bearer refused";
                    sent.send((key, body)).unwrap();
                    if refused {
                        StatusCode::UNAUTHORIZED
                    } else {
                        StatusCode::ACCEPTED
                    }
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut cfg = EmailConfig {
            api_url: format!("http://{}", listener.local_addr().unwrap()),
            account_base_url: "https://dev.example/account".into(),
            sendgrid_account_api_key: Some("account".into()),
            from_email: Some("sender@example.org".into()),
            validate_email_template_id: Some("confirmation".into()),
            notification_template_id: Some("generic".into()),
            ..Default::default()
        };
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let to = "user@example.org";
        let sender = EmailSender::new(cfg.clone(), Outbound::for_tests());
        assert!(!sender.html_configured() && !sender.notifications_configured());
        assert_eq!(
            sender.send_generic(to, json!({}), json!({})).await,
            Err(SendFailure::NotConfigured)
        );
        assert_eq!(
            sender.send_html(to, "s", "h", "t", &json!({})).await,
            Err(SendFailure::NotConfigured)
        );
        assert!(
            sender
                .send_confirmation(EmailSource::Credits, to, ADDR, CODE, None)
                .await
                .is_err()
        );
        assert!(received.try_recv().is_err());
        sender
            .send_confirmation(EmailSource::Account, to, ADDR, CODE, None)
            .await
            .unwrap();
        let (key, body) = received.try_recv().unwrap();
        assert_eq!(key, "Bearer account");
        assert_eq!(body["template_id"], "confirmation");
        assert_eq!(
            body["personalizations"][0]["dynamic_template_data"]["confirmUrl"],
            format!("https://dev.example/account/confirm-email/{CODE}?address={ADDR}")
        );

        cfg.sendgrid_api_key = Some("shared".into());
        cfg.sendgrid_account_api_key = Some("refused".into());
        let sender = EmailSender::new(cfg.clone(), Outbound::for_tests());
        assert!(
            sender
                .send_confirmation(EmailSource::Account, to, ADDR, CODE, None)
                .await
                .is_err()
        );
        assert_eq!(received.try_recv().unwrap().0, "Bearer refused");
        assert!(
            received.try_recv().is_err(),
            "a refusal must not retry with the shared key"
        );
        sender
            .send_confirmation(EmailSource::Credits, to, ADDR, CODE, None)
            .await
            .unwrap();
        assert_eq!(received.try_recv().unwrap().0, "Bearer shared");

        cfg.sendgrid_account_api_key = None;
        let sender = EmailSender::new(cfg, Outbound::for_tests());
        sender
            .send_confirmation(EmailSource::Account, to, ADDR, CODE, None)
            .await
            .unwrap();
        assert_eq!(received.try_recv().unwrap().0, "Bearer shared");
        server.abort();
    }

    #[test]
    fn email_debug_omits_credentials() {
        let config = EmailConfig {
            sendgrid_api_key: Some("mail-canary".into()),
            sendgrid_account_api_key: Some("account-canary".into()),
            turnstile_secret_key: Some("challenge-canary".into()),
            ..Default::default()
        };
        for output in [format!("{config:?}"), format!("{config:#?}")] {
            assert!(!output.contains("canary"));
        }
    }

    /// A refusal names only the request fields SendGrid blames: never the
    /// message or the body, which can echo the recipient.
    #[test]
    fn a_refusal_keeps_its_fields_and_drops_the_recipient() {
        let echoed = r#"{"errors":[{"message":"Does not contain a valid address: buyer@example.org","field":"personalizations.0.to.0.email","help":null},{"message":"x","field":"bad field buyer@example.org"}]}"#;
        assert_eq!(
            refusal_fields(echoed),
            "fields personalizations.0.to.0.email"
        );
        for body in [
            "buyer@example.org is not allowed",
            "",
            "{}",
            r#"{"errors":"buyer@example.org"}"#,
        ] {
            assert_eq!(refusal_fields(body), "no field named", "{body}");
        }
    }

    /// A SendGrid refusal that echoes the recipient comes back, and is
    /// logged, naming only the field it blames.
    #[tokio::test]
    async fn a_sendgrid_refusal_never_carries_the_recipient() {
        let app = axum::Router::new().route(
            "/v3/mail/send",
            axum::routing::post(|| async {
                (
                    axum::http::StatusCode::BAD_REQUEST,
                    axum::Json(json!({ "errors": [{ "message": "Invalid recipient buyer@example.org", "field": "personalizations.0.to.0.email" }] })),
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let api_url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let sender = EmailSender::new(
            EmailConfig {
                sendgrid_api_key: Some("SG.example".into()),
                from_email: Some("noreply@example.org".into()),
                api_url,
                ..Default::default()
            },
            Outbound::for_tests(),
        );
        let err = sender
            .send_html("buyer@example.org", "s", "<p>h</p>", "t", &json!({}))
            .await
            .unwrap_err();
        assert_eq!(
            err,
            SendFailure::Permanent(
                "sendgrid 400 Bad Request: fields personalizations.0.to.0.email".into()
            )
        );
    }

    /// Only a request that may have gone out counts toward the limit on mail sent twice.
    #[tokio::test]
    async fn a_send_is_unanswered_only_once_it_reached_the_provider() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let api_url = format!("http://{}", listener.local_addr().unwrap());
        let sender = EmailSender::new(
            EmailConfig {
                sendgrid_api_key: Some("SG.example".into()),
                from_email: Some("noreply@example.org".into()),
                api_url,
                ..Default::default()
            },
            Outbound::for_tests(),
        );
        let data = json!({});
        let send = || sender.send_html("buyer@example.org", "s", "<p>h</p>", "t", &data);
        let accepted_then_closed = async {
            use tokio::io::AsyncReadExt;
            let (mut socket, _) = listener.accept().await.unwrap();
            socket.read_exact(&mut [0; 16]).await.unwrap();
        };
        let (closed, ()) = tokio::join!(send(), accepted_then_closed);
        assert!(
            matches!(closed, Err(SendFailure::Unanswered(_))),
            "{closed:?}"
        );
        drop(listener);
        let refused = send().await;
        assert!(
            matches!(refused, Err(SendFailure::Transient(_))),
            "{refused:?}"
        );
    }

    fn sender() -> EmailSender {
        EmailSender::new(
            EmailConfig {
                account_base_url: "https://account.decentraland.org".into(),
                ..Default::default()
            },
            Outbound::for_tests(),
        )
    }

    const ADDR: &str = "0x1234567890abcdef1234567890abcdef12345678";
    const CODE: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef";

    fn dapps(flags: Json, variants: Json) -> DappsFlags {
        DappsFlags(Arc::new(Snapshot::from_document(
            json!({"flags": flags, "variants": variants}),
            true,
        )))
    }

    fn with_turnstile(secret: Option<&str>, flag: bool) -> EmailSender {
        EmailSender::new(
            EmailConfig {
                account_base_url: "https://account.decentraland.org".into(),
                turnstile_secret_key: secret.map(String::from),
                dapps_flags: dapps(json!({"dapps-turnstile-verification": flag}), json!({})),
                ..Default::default()
            },
            Outbound::for_tests(),
        )
    }

    #[test]
    fn turnstile_on_links_both_sources_to_the_challenge_page() {
        let s = with_turnstile(Some("secret"), true);
        assert_eq!(s.turnstile_secret(), Some("secret"));
        assert_eq!(
            s.confirm_url(EmailSource::Account, ADDR, CODE),
            format!(
                "https://account.decentraland.org/confirm-email-challenge/{CODE}?address={ADDR}&source=account"
            )
        );
        assert_eq!(
            s.confirm_url(EmailSource::Credits, ADDR, CODE),
            format!(
                "https://account.decentraland.org/confirm-email-challenge/{CODE}?address={ADDR}&source=credits"
            )
        );
    }

    #[test]
    fn turnstile_off_links_each_source_to_its_own_page() {
        for s in [
            with_turnstile(Some("secret"), false),
            with_turnstile(None, true),
            sender(),
        ] {
            assert_eq!(s.turnstile_secret(), None);
            assert_eq!(
                s.confirm_url(EmailSource::Account, ADDR, CODE),
                format!("https://account.decentraland.org/confirm-email/{CODE}?address={ADDR}")
            );
            assert_eq!(
                s.confirm_url(EmailSource::Credits, ADDR, CODE),
                format!(
                    "https://account.decentraland.org/credits-email-confirmed/{CODE}?address={ADDR}"
                )
            );
        }
    }

    #[test]
    fn the_send_url_honours_the_api_origin_and_an_empty_one_is_unconfigured() {
        assert_eq!(
            configured(false).send_url(),
            "https://api.sendgrid.com/v3/mail/send"
        );
        let mut cfg = configured(false).cfg;
        cfg.api_url = "https://sendgrid.example/".into();
        let s = EmailSender::new(cfg.clone(), Outbound::for_tests());
        assert_eq!(s.send_url(), "https://sendgrid.example/v3/mail/send");
        assert!(s.notifications_configured() && s.html_configured());
        cfg.api_url = String::new();
        let s = EmailSender::new(cfg, Outbound::for_tests());
        assert!(!s.notifications_configured() && !s.html_configured());
    }

    #[tokio::test]
    async fn an_empty_api_url_sends_nothing() {
        let mut cfg = configured(false).cfg;
        cfg.api_url = String::new();
        cfg.sendgrid_account_api_key = Some("account".into());
        let s = EmailSender::new(cfg, Outbound::for_tests());
        let unsent = s
            .send_confirmation(EmailSource::Account, "to@example.com", ADDR, CODE, None)
            .await
            .unwrap_err();
        assert_eq!(unsent, SendFailure::NotConfigured);
        assert!(matches!(
            confirmation_error(unsent),
            ApiError::Internal(message) if message == "email delivery is not configured"
        ));
        assert_eq!(
            s.send_html("to@example.com", "s", "<p>h</p>", "h", &json!({}))
                .await,
            Err(SendFailure::NotConfigured)
        );
        assert_eq!(
            s.send_generic("to@example.com", json!({}), json!({})).await,
            Err(SendFailure::NotConfigured)
        );
    }

    #[test]
    fn a_missing_or_unloaded_flag_document_turns_both_flags_off() {
        for flags in [
            DappsFlags::default(),
            dapps(json!({}), json!({})),
            dapps(
                json!({"dapps-credits-blacklisted-domains": true}),
                json!({}),
            ),
        ] {
            let s = EmailSender::new(
                EmailConfig {
                    turnstile_secret_key: Some("secret".into()),
                    dapps_flags: flags,
                    ..Default::default()
                },
                Outbound::for_tests(),
            );
            assert_eq!(s.turnstile_secret(), None);
            assert!(s.turnstile_secret_without_flag());
            assert!(!s.is_domain_blacklisted("x@spam.com"));
        }
        assert!(!with_turnstile(Some("s"), true).turnstile_secret_without_flag());
        assert!(!with_turnstile(None, false).turnstile_secret_without_flag());
    }

    #[test]
    fn the_flag_variant_refuses_its_domains_while_the_flag_is_on() {
        let flagged = |on: bool| {
            EmailSender::new(
                EmailConfig {
                    dapps_flags: dapps(
                        json!({"dapps-credits-blacklisted-domains": on}),
                        json!({"dapps-credits-blacklisted-domains": {"payload": {"value": "Spam.com,\njunk.io "}}}),
                    ),
                    ..Default::default()
                },
                Outbound::for_tests(),
            )
        };
        let on = flagged(true);
        assert!(on.is_domain_blacklisted("x@SPAM.com"));
        assert!(on.is_domain_blacklisted("x@junk.io"));
        assert!(!on.is_domain_blacklisted("x@fine.org"));
        assert!(!flagged(false).is_domain_blacklisted("x@spam.com"));
    }

    async fn serve_list(status: u16, body: String) -> String {
        let app = axum::Router::new().route(
            "/list.conf",
            axum::routing::get(move || async move {
                (axum::http::StatusCode::from_u16(status).unwrap(), body)
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await });
        format!("http://{addr}/list.conf")
    }

    #[test]
    fn follower_polling_spreads_retries_and_caps_takeover_delay() {
        for (warm, first) in [(false, 250), (true, 2_000)] {
            for attempt in [0, 1, 2, 3, 4, u32::MAX] {
                let max = (first * 2_u64.pow(attempt.min(4))).min(4_000);
                assert_eq!(
                    follower_delay(warm, attempt, 0),
                    Duration::from_millis(max / 2)
                );
                assert_eq!(
                    follower_delay(warm, attempt, 255),
                    Duration::from_millis(max)
                );
            }
        }
    }

    #[tokio::test]
    async fn publication_hint_bypasses_cold_backoff() {
        let sender = EmailSender::new(
            EmailConfig {
                disposable_list_url: serve_list(200, "blocked.example".into()).await,
                disposable_min_domains: 1,
                ..Default::default()
            },
            Outbound::for_tests(),
        );
        let hint = sender.hint.get_or_init(|| Arc::new(Notify::new()));
        *sender.failed_fetch.lock().await = Some(Instant::now());
        assert!(sender.ensure_domains().await.is_err());
        hint.notify_one();
        assert!(sender.check_domain("x@blocked.example").await.unwrap());
        assert!(sender.failed_fetch.lock().await.is_none());
    }

    #[tokio::test]
    async fn follower_waits_when_a_peer_wins_takeover() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let url = "https://example.invalid/domains".to_owned();
        let sender = EmailSender::new(
            EmailConfig {
                disposable_list_url: url,
                disposable_min_domains: 1,
                ..Default::default()
            },
            Outbound::for_tests(),
        )
        .with_domain_cache(pool.clone());
        let source = sender.source.as_ref().unwrap();
        let first = Uuid::new_v4();
        assert!(source.claim(first).await.unwrap());
        assert!(source.finish(first, None).await.unwrap());
        // The first claim sees the retry delay. Simulate a peer winning
        // precisely as this follower issues its second INSERT.
        sqlx::raw_sql(
            "CREATE SEQUENCE attempts;
             CREATE FUNCTION win_takeover() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN
                 IF nextval('attempts') = 2 THEN
                     UPDATE social.disposable_email_domains
                     SET owner='00000000-0000-0000-0000-000000000001', retry_at=now()+interval '45 seconds';
                     RETURN NULL;
                 END IF;
                 RETURN NEW;
             END $$;
             CREATE TRIGGER race BEFORE INSERT ON social.disposable_email_domains
             FOR EACH ROW EXECUTE FUNCTION win_takeover()",
        )
        .execute(&pool)
        .await
        .unwrap();
        let publish = async {
            while !source.downloading().await.unwrap() {
                tokio::task::yield_now().await;
            }
            assert!(
                source
                    .finish(Uuid::from_u128(1), Some(b"peer.example"))
                    .await
                    .unwrap()
            );
        };
        let (result, ()) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(sender.refresh(), publish)
        })
        .await
        .unwrap();
        result.unwrap();
        assert!(sender.is_domain_blacklisted("x@peer.example"));
    }

    #[tokio::test]
    async fn follower_reclaims_an_expired_slot() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let url = serve_list(200, "blocked.example".into()).await;
        let sender = EmailSender::new(
            EmailConfig {
                disposable_list_url: url,
                disposable_min_domains: 1,
                ..Default::default()
            },
            Outbound::for_tests(),
        )
        .with_domain_cache(pool.clone());
        let source = sender.source.as_ref().unwrap();
        assert!(source.claim(Uuid::new_v4()).await.unwrap());
        let expire = async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            sqlx::query("UPDATE social.disposable_email_domains SET retry_at=now()")
                .execute(&pool)
                .await
                .unwrap();
        };
        let (result, ()) = tokio::join!(sender.ensure_domains(), expire);
        result.unwrap();
        assert!(sender.is_domain_blacklisted("x@blocked.example"));
    }

    #[tokio::test]
    async fn disposable_refresh_survives_disconnect_and_replicas_reuse_the_result() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let started = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let calls = Arc::new(AtomicUsize::new(0));
        let app = axum::Router::new().route(
            "/list",
            axum::routing::get({
                let (started, release, calls) = (started.clone(), release.clone(), calls.clone());
                move || {
                    let (started, release, calls) =
                        (started.clone(), release.clone(), calls.clone());
                    async move {
                        calls.fetch_add(1, Ordering::Relaxed);
                        started.notify_one();
                        release.notified().await;
                        "blocked.example"
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/list", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await });
        let replica = || {
            EmailSender::new(
                EmailConfig {
                    disposable_list_url: url.clone(),
                    disposable_min_domains: 1,
                    ..Default::default()
                },
                Outbound::for_tests(),
            )
            .with_domain_cache(pool.clone())
        };
        let a = replica();
        let b = replica();
        let client = tokio::spawn(async move { a.ensure_domains().await });
        tokio::time::timeout(Duration::from_secs(5), started.notified())
            .await
            .unwrap();
        assert!(
            tokio::time::timeout(Duration::from_secs(4), client)
                .await
                .unwrap()
                .unwrap()
                .is_err()
        );
        assert_eq!(calls.load(Ordering::Relaxed), 1);
        let other = tokio::spawn(async move { b.check_domain("x@blocked.example").await });
        release.notify_one();
        assert!(
            tokio::time::timeout(Duration::from_secs(5), other)
                .await
                .unwrap()
                .unwrap()
                .unwrap()
        );
        assert!(replica().check_domain("x@blocked.example").await.unwrap());
        assert_eq!(calls.load(Ordering::Relaxed), 1);

        sqlx::query(
            "UPDATE social.disposable_email_domains SET fetched_at = now() - interval '2 hours'",
        )
        .execute(&pool)
        .await
        .unwrap();
        let restarted = replica();
        assert!(
            tokio::time::timeout(
                Duration::from_secs(5),
                restarted.check_domain("x@blocked.example")
            )
            .await
            .unwrap()
            .unwrap()
        );
        tokio::time::timeout(Duration::from_secs(5), started.notified())
            .await
            .unwrap();
        assert!(restarted.check_domain("x@blocked.example").await.unwrap());
        let standby = replica();
        assert!(
            tokio::time::timeout(
                Duration::from_secs(3),
                standby.check_domain("x@blocked.example")
            )
            .await
            .unwrap()
            .unwrap()
        );
        assert!(standby.disposable_due());
        release.notify_one();
        let failure = tokio::time::timeout(Duration::from_secs(6), standby.failed_fetch.lock())
            .await
            .unwrap();
        assert!(
            failure.is_none(),
            "a peer refresh should not trigger error backoff"
        );
        assert!(!standby.disposable_due());
        drop(restarted.failed_fetch.lock().await);
        // Deliver the owner's own publication after the request-independent
        // refresh completed, just as the shared listener does.
        let hint = restarted.hint.get_or_init(|| Arc::new(Notify::new()));
        hint.notify_one();
        assert!(restarted.check_domain("x@blocked.example").await.unwrap());
        assert!(!restarted.take_publication_hint());
        assert_eq!(calls.load(Ordering::Relaxed), 2);
    }

    #[tokio::test]
    async fn disposable_claim_is_fenced_and_expired_data_cannot_bypass_validation() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let url = serve_list(500, String::new()).await;
        let source = Source::new(pool.clone(), &url, 1);
        let old = Uuid::new_v4();
        let current = Uuid::new_v4();
        assert!(source.claim(old).await.unwrap());
        assert!(!source.claim(current).await.unwrap());
        sqlx::query("UPDATE social.disposable_email_domains SET retry_at=now()")
            .execute(&pool)
            .await
            .unwrap();
        assert!(source.claim(current).await.unwrap());
        assert!(!source.finish(old, Some(b"old.example")).await.unwrap());
        assert!(source.finish(current, Some(b"new.example")).await.unwrap());
        assert_eq!(source.load().await.unwrap().unwrap().0, b"new.example");
        sqlx::query(
            "UPDATE social.disposable_email_domains SET fetched_at=now()-interval '25 hours'",
        )
        .execute(&pool)
        .await
        .unwrap();
        assert!(source.load().await.unwrap().is_none());
        let sender = EmailSender::new(
            EmailConfig {
                disposable_list_url: url,
                disposable_min_domains: 1,
                ..Default::default()
            },
            Outbound::for_tests(),
        )
        .with_domain_cache(pool);
        assert_eq!(sender.ensure_domains().await.unwrap_err().wire().0, 503);
        assert!(!source.claim(old).await.unwrap());
    }

    #[tokio::test]
    async fn disposable_domains_load_on_first_use_and_share_the_result() {
        assert!(!sender().check_domain("x@fine.org").await.unwrap());
        let list: String = (0..DISPOSABLE_MIN_DOMAINS)
            .map(|i| format!("d{i}.example\n"))
            .collect();
        let s = EmailSender::new(
            EmailConfig {
                disposable_list_url: serve_list(200, list).await,
                disposable_min_domains: DISPOSABLE_MIN_DOMAINS,
                ..Default::default()
            },
            Outbound::for_tests(),
        );
        assert!(s.disposable_due());
        let (a, b) = tokio::join!(
            s.check_domain("x@d7.example"),
            s.check_domain("x@d8.example")
        );
        assert!(a.unwrap() && b.unwrap());
        assert!(!s.disposable_due());
    }

    #[tokio::test]
    async fn disposable_failure_blocks_cold_validation_and_backs_off_with_last_good_list() {
        let s = EmailSender::new(
            EmailConfig {
                disposable_list_url: serve_list(500, String::new()).await,
                disposable_min_domains: 1,
                ..Default::default()
            },
            Outbound::for_tests(),
        );
        assert_eq!(
            s.check_domain("x@fine.org").await.unwrap_err().wire().0,
            503
        );
        let failed = *s.failed_fetch.lock().await;
        assert!(failed.is_some());
        *s.disposable.write() = Disposable {
            domains: HashSet::from(["spam.com".to_owned()]),
            fetched_at: Some(Instant::now() - DISPOSABLE_REFRESH),
            stored_age: Duration::ZERO,
        };
        assert!(s.check_domain("x@spam.com").await.unwrap());
        assert!(!s.check_domain("x@fine.org").await.unwrap());
        assert_eq!(*s.failed_fetch.lock().await, failed);
    }

    #[tokio::test]
    async fn disposable_domains_are_refused_and_a_failed_refresh_keeps_the_last_list() {
        let s = sender();
        assert!(
            !s.is_domain_blacklisted("x@mailinator.com"),
            "no list yet refuses nothing"
        );
        assert!(s.disposable_due());
        let ok = serve_list(200, "# comment\n\nMailinator.com\n  yopmail.com \n".into()).await;
        assert_eq!(s.refresh_disposable_domains(&ok, 2).await.unwrap(), 2);
        assert!(!s.disposable_due(), "fresh for an hour");
        assert!(s.is_domain_blacklisted("x@mailinator.com"));
        assert!(
            s.clone().is_domain_blacklisted("x@YOPMAIL.com"),
            "clones share the list"
        );
        assert!(!s.is_domain_blacklisted("x@fine.org"));
        let failing = serve_list(503, String::new()).await;
        assert!(s.refresh_disposable_domains(&failing, 2).await.is_err());
        let short = serve_list(200, "only.one\n".into()).await;
        assert!(
            s.refresh_disposable_domains(&short, 2).await.is_err(),
            "an implausibly small list is refused"
        );
        let huge: String = (0..DISPOSABLE_MAX_BYTES / 8)
            .map(|i| format!("{i:07}\n"))
            .collect::<String>()
            + "overflow.io\n";
        let err = s
            .refresh_disposable_domains(&serve_list(200, huge).await, 2)
            .await
            .unwrap_err();
        assert!(
            err.to_string().contains("bytes"),
            "the download is capped: {err}"
        );
        assert!(
            s.is_domain_blacklisted("x@mailinator.com"),
            "kept on failure"
        );
    }

    #[test]
    fn email_validation_matches_dcl_schemas() {
        for ok in [
            "a@b.co",
            "first.last-x_1@sub.example.org",
            "a@b-c.io",
            ".@x.co",
        ] {
            assert!(is_valid_email(ok), "{ok}");
        }
        for bad in [
            "",
            "nope",
            "@x.com",
            "x@",
            "a+b@x.com",
            "a@x.c",
            "a@x",
            "a@.x.com",
            "a@x..com",
            "a@@x.com",
            "a b@x.com",
            "á@x.com",
            "a@x.com ",
        ] {
            assert!(!is_valid_email(bad), "{bad}");
        }
    }

    #[test]
    fn rendered_bodies_escape_like_handlebars() {
        let data = common_email_data("S&P", "<b>hi</b>", "New", "it's");
        assert_eq!(data["content"], "&lt;b&gt;hi&lt;/b&gt;");
        assert_eq!(data["subject"], "S&amp;P");
        assert_eq!(
            data["titleHighlight"], "it's",
            "raw: the template escapes it"
        );
        let link = with_turnstile(Some("s"), true).confirm_url(EmailSource::Credits, ADDR, CODE);
        let data = validate_email_data(EmailSource::Credits, &link, Some("Ann"));
        let content = data["content"].as_str().unwrap();
        assert!(content.starts_with("<p>You're almost ready"));
        assert!(content.contains(&format!("?address&#x3D;{ADDR}&amp;source&#x3D;credits'")));
        assert_eq!(data["titleHighlight"], "Ann");
        assert_eq!(
            validate_email_data(EmailSource::Account, &link, None)["titleHighlight"],
            ""
        );
    }

    #[test]
    fn base_url_trailing_slash_trimmed() {
        let s = EmailSender::new(
            EmailConfig {
                account_base_url: "https://account.decentraland.org/".into(),
                ..Default::default()
            },
            Outbound::for_tests(),
        );
        let url = s.confirm_url(EmailSource::Account, ADDR, CODE);
        assert!(url.starts_with("https://account.decentraland.org/confirm-email/"));
        assert!(!url.contains(".org//"));
    }

    #[tokio::test]
    async fn unconfigured_mailer_hard_fails() {
        let err = sender()
            .send_confirmation(EmailSource::Account, "user@example.com", ADDR, CODE, None)
            .await
            .expect_err("unconfigured mailer must error, never silently succeed");
        assert_eq!(err, SendFailure::NotConfigured);
        assert_eq!(
            sender()
                .send_notification(
                    "user@example.com",
                    ADDR,
                    Uuid::nil(),
                    "bid_received",
                    &json!({})
                )
                .await,
            Err(SendFailure::NotConfigured)
        );
        assert!(!sender().notifications_configured());
    }

    #[test]
    fn notification_artwork_comes_from_configuration_at_render_time() {
        let sender = EmailSender::new(
            EmailConfig {
                shop_email_assets_url: "https://images.example.org/email".into(),
                notifications_cdn_url: "https://images.example.org/icons".into(),
                ..Default::default()
            },
            Outbound::for_tests(),
        )
        .with_unsubscribe(Some("test-key"), "https://node.example.org");
        let render = |kind, metadata: &Json| {
            sender
                .notification_data("test@example.org", "0xa", kind, metadata)
                .unwrap()
                .unwrap()
        };
        let grant = render(
            "credits_on_demand_granted",
            &json!({"denomination":"USD","creditsGranted":150,"shopEmailAssets":"https://ignored.example.org"}),
        );
        let html = grant["content"].as_str().unwrap();
        assert_eq!(
            html.matches("https://images.example.org/email/hero-credits.png")
                .count(),
            3
        );
        assert!(html.contains("https://images.example.org/email/credit-glyph.png"));
        assert!(!html.contains("decentraland.org"));
        let seasonal = render("credits_on_demand_granted", &json!({"creditsGranted":10}));
        assert_eq!(
            seasonal["bannerUrl"],
            "https://images.example.org/email/seasonal-banner.png"
        );
        assert!(
            seasonal["content"]
                .as_str()
                .unwrap()
                .contains("https://images.example.org/email/seasonal-icon.png")
        );
        let pending = json!({"image":"https://assets-cdn.decentraland.org/streaming/streaming-notification.png"});
        let event = render("events_started", &pending);
        assert!(
            event["content"]
                .as_str()
                .unwrap()
                .contains("https://images.example.org/icons/streaming/streaming-notification.png")
        );
        assert_eq!(
            pending["image"],
            "https://assets-cdn.decentraland.org/streaming/streaming-notification.png"
        );
    }

    #[test]
    fn notification_data_matches_the_old_renderer_snapshot() {
        let s = EmailSender::new(
            EmailConfig {
                account_base_url: "https://decentraland.zone/account".into(),
                ..Default::default()
            },
            Outbound::for_tests(),
        );
        assert_eq!(
            s.notification_data("e@example.com", "0xa", "ban_lifted", &json!({})),
            Err(SendFailure::NoSigningKey),
            "no signing key, no unsubscribe link, no email"
        );
        let s = s.with_unsubscribe(
            Some("some-super-secret-key"),
            "https://notifications.decentraland.org/base-path-is-replaced/",
        );
        // notifications-workers processor/test/unit/adapters/__snapshots__/email-renderer.spec.ts.snap
        const OLD: &str = "0x1234567890ABCDEF1234567890ABCDEF12345678";
        let data = s
            .notification_data(
                "email@example.com",
                OLD,
                "ban_lifted",
                &json!({"userName": "TestUser"}),
            )
            .unwrap()
            .unwrap();
        assert_eq!(
            data,
            json!({
                "subject": "Your Access Has Been Restored",
                "address": "email@example.com",
                "content": "<p style=\"font-size: 16px; line-height: 24px; text-align: center; color: #43404A; padding: 0 24px;\">\n  Your ban has been lifted, and your account is active again. You can jump back into Decentraland.\n</p>\n",
                "actionButtonLink": "https://play.decentraland.org",
                "actionButtonText": "JUMP IN",
                "title": "",
                "titleHighlight": "TestUser",
                "bannerUrl": "http://cdn.mcauto-images-production.sendgrid.net/2322095804444b83/8da268fe-54f4-4b40-959e-afd3d44d1470/456x125.png",
                "bannerLabel": "Access Restored",
                "unsubscribeAllUrl": format!("https://notifications.decentraland.org/unsubscribe/{OLD}?signature=fd03dab02225f386464bdc0ea85ddffb0dd4ad1bc53e6be420224fd381cc58e5"),
                "unsubscribeOneUrl": format!("https://notifications.decentraland.org/unsubscribe/{OLD}/ban_lifted?signature=94a944ada0b1ac2d96533358f267ebbf75e5b437f89ef0abb20826346f175a15"),
                "accountLink": "https://decentraland.zone/account",
            })
        );
        assert_eq!(
            s.notification_data("e@example.com", "0xa", "land_transfer_received", &json!({})),
            Ok(None)
        );
    }

    fn configured(sandbox_mode: bool) -> EmailSender {
        EmailSender::new(
            EmailConfig {
                sendgrid_api_key: Some("sg-example".into()),
                from_email: Some("noreply@example.com".into()),
                notification_template_id: Some("d-generic".into()),
                api_url: "https://api.sendgrid.com".into(),
                account_base_url: "https://account.decentraland.org".into(),
                sandbox_mode,
                environment: "prd".into(),
                ..Default::default()
            },
            Outbound::for_tests(),
        )
        .with_unsubscribe(Some("k"), "https://notifications.decentraland.org")
    }

    #[test]
    fn the_template_body_carries_the_sender_name_custom_args_and_sandbox_flag() {
        for sandbox in [false, true] {
            let body = configured(sandbox).template_body(
                "noreply@example.com",
                "d-generic",
                "to@example.com",
                json!({"subject": "s"}),
                json!({"tracking_id": "t1", "email_type": "notification", "notification_id": "t1"}),
            );
            assert_eq!(
                body["from"],
                json!({"email": "noreply@example.com", "name": "Decentraland"})
            );
            assert_eq!(body["template_id"], "d-generic");
            assert_eq!(
                body["custom_args"],
                json!({"tracking_id": "t1", "email_type": "notification", "notification_id": "t1", "environment": "prd"})
            );
            assert_eq!(
                body["personalizations"][0],
                json!({"to": [{"email": "to@example.com"}], "dynamic_template_data": {"subject": "s", "address": "to@example.com"}})
            );
            assert_eq!(body["mail_settings"]["sandbox_mode"]["enable"], sandbox);
        }
        let body = configured(false).template_body(
            "f@example.com",
            "d",
            "t@example.com",
            json!({}),
            json!({}),
        );
        assert!(
            body["custom_args"]["tracking_id"]
                .as_str()
                .is_some_and(|t| t.len() == 36),
            "a fresh tracking id when none is given"
        );
    }

    #[test]
    fn notification_data_passes_the_name_raw_and_keeps_only_http_links() {
        let s = configured(false);
        let data = |metadata: Json| {
            s.notification_data("e@example.com", "0xa", "item_sold", &metadata)
                .unwrap()
                .unwrap()
        };
        let d = data(json!({"userName": "<b>x</b>", "link": "https://market.example/a?b=1&c=2"}));
        assert_eq!(d["titleHighlight"], "<b>x</b>", "upstream sends it raw");
        assert_eq!(
            d["actionButtonLink"], "https://market.example/a?b=1&c=2",
            "a query string survives unchanged (no HTML escaping to double)"
        );
        let d = data(json!({"userName": "u", "link": "https://x.example/a?q=\"><script>`'\n b"}));
        let link = d["actionButtonLink"].as_str().unwrap();
        assert_eq!(
            link,
            "https://x.example/a?q=%22%3E%3Cscript%3E%60%27%0A%20b"
        );
        assert!(!link.contains(['"', '\'', '<', '>', '`', ' ']), "{link}");
        for bad in ["javascript:alert(1)", "data:text/html,x", "/relative"] {
            let d = data(json!({"userName": "u", "link": bad}));
            assert!(d.get("actionButtonLink").is_none(), "{bad}");
            assert!(d.get("actionButtonText").is_none(), "{bad}");
        }
    }

    #[test]
    fn confirmation_uses_its_own_template_when_set_else_the_generic_one() {
        let generic = configured(false);
        assert_eq!(
            generic.cfg.notification_template_id.as_deref(),
            Some("d-generic")
        );
        let mut cfg = generic.cfg.clone();
        cfg.validate_credits_email_template_id = Some("d-credits".into());
        let own = EmailSender::new(cfg, Outbound::for_tests());
        assert_eq!(
            own.confirmation_template(EmailSource::Credits),
            (Some("d-credits"), true)
        );
        assert_eq!(
            own.confirmation_template(EmailSource::Account),
            (Some("d-generic"), false)
        );
    }

    #[test]
    fn code_is_32_chars_and_unique() {
        let a = make_code();
        assert_eq!(a.len(), CODE_LEN);
        assert!(a.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_ne!(a, make_code());
    }

    #[test]
    fn domain_blacklist_parses_and_matches_case_insensitively() {
        let s = EmailSender::new(
            EmailConfig {
                domain_blacklist: EmailConfig::parse_domain_blacklist(" Spam.com, ,junk.io"),
                ..Default::default()
            },
            Outbound::for_tests(),
        );
        assert!(s.is_domain_blacklisted("x@SPAM.com"));
        assert!(s.is_domain_blacklisted("x@junk.io"));
        assert!(!s.is_domain_blacklisted("x@fine.org"));
        assert!(!s.is_domain_blacklisted("first.last@fine.org"));
        for bad in ["no-at-sign", "a.b.c@fine.org", ".a@fine.org", "a.@fine.org"] {
            assert!(s.is_domain_blacklisted(bad), "{bad}");
        }
        assert!(
            !sender().is_domain_blacklisted("x@spam.com"),
            "an empty list refuses no domain"
        );
    }

    #[tokio::test]
    async fn turnstile_without_a_secret_passes_and_without_a_token_fails() {
        let http = Outbound::for_tests();
        assert!(verify_turnstile(&http, None, None).await.unwrap().0);
        assert!(!verify_turnstile(&http, Some("s"), None).await.unwrap().0);
        assert!(
            !verify_turnstile(&http, Some("s"), Some(""))
                .await
                .unwrap()
                .0
        );
    }
}
