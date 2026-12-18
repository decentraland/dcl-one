//! The Sentry project this run's reports go to: the only reader of `BEVY_SENTRY_DSN`.

use bevy::prelude::*;

/// The project's client key (DSN), a build-time value like the Segment write key.
const BUILD_DSN: Option<&str> = option_env!("BEVY_SENTRY_DSN");

/// Where the run's Sentry reports go.
#[derive(Resource, Clone, Debug, PartialEq)]
pub enum SentryDestination {
    /// No DSN: nothing is sent.
    Unset,
    /// A DSN that is not an https one: nothing is sent.
    Invalid,
    Project(Dsn),
}

/// Where a DSN sends envelopes, and the key that authorizes them.
#[derive(Clone, Debug, PartialEq)]
pub struct Dsn {
    pub(crate) envelope_url: String,
    public_key: String,
}

impl Default for SentryDestination {
    /// The build's DSN.
    fn default() -> Self {
        Self::resolve(None)
    }
}

impl SentryDestination {
    /// The run's DSN when one is given, else the build's. An invalid one of the run's sends nothing
    /// rather than falling back to the build's project.
    pub fn resolve(run_dsn: Option<&str>) -> Self {
        Self::parse(run_dsn.or(BUILD_DSN).unwrap_or_default())
    }

    fn parse(dsn: &str) -> Self {
        match dsn.trim() {
            "" => Self::Unset,
            dsn => Dsn::parse(dsn).map_or(Self::Invalid, Self::Project),
        }
    }
}

impl Dsn {
    /// `https://{public_key}@{host}[/{path}]/{project_id}`: only https, since a report can carry
    /// the session's log.
    fn parse(dsn: &str) -> Option<Self> {
        let rest = dsn.strip_prefix("https://")?;
        let (public_key, rest) = rest.split_once('@')?;
        let public_key = public_key.split(':').next()?;
        let (host_and_path, project_id) = rest.trim_end_matches('/').rsplit_once('/')?;
        if public_key.is_empty()
            || host_and_path.is_empty()
            || project_id.is_empty()
            || !project_id.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        Some(Self {
            envelope_url: format!("https://{host_and_path}/api/{project_id}/envelope/"),
            public_key: public_key.to_owned(),
        })
    }

    /// Sentry's auth header, which keeps the key out of the URL and so out of any error that
    /// prints the URL.
    pub(crate) fn auth_header(&self) -> String {
        format!(
            "Sentry sentry_version=7, sentry_key={}, sentry_client=dcl-bevy-explorer/1",
            self.public_key
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dsn_names_its_envelope_endpoint_and_key() {
        let dsn = Dsn::parse("https://abc123@o1.ingest.example.io/42").unwrap();
        assert_eq!(
            dsn.envelope_url,
            "https://o1.ingest.example.io/api/42/envelope/"
        );
        assert_eq!(
            dsn.auth_header(),
            "Sentry sentry_version=7, sentry_key=abc123, sentry_client=dcl-bevy-explorer/1"
        );
        assert_eq!(
            Dsn::parse("https://key:secret@example.io/prefix/7/").map(|d| d.envelope_url),
            Some("https://example.io/prefix/api/7/envelope/".into())
        );
    }

    #[test]
    fn only_an_https_dsn_is_a_destination() {
        assert_eq!(SentryDestination::parse(""), SentryDestination::Unset);
        assert_eq!(SentryDestination::parse("  "), SentryDestination::Unset);
        for bad in [
            "abc@example.io/1",
            "http://abc@example.io/1",
            "ftp://abc@example.io/1",
            "https://example.io/1",
            "https://abc@example.io/project",
            "https://abc@/1",
        ] {
            assert_eq!(
                SentryDestination::parse(bad),
                SentryDestination::Invalid,
                "{bad}"
            );
        }
    }

    // Whatever the build names: the run's own DSN decides, an invalid or empty one included.
    #[test]
    fn the_runs_dsn_replaces_the_builds() {
        assert!(matches!(
            SentryDestination::resolve(Some("https://run@example.io/2")),
            SentryDestination::Project(dsn) if dsn.public_key == "run"
        ));
        assert_eq!(
            SentryDestination::resolve(Some("http://run@example.io/2")),
            SentryDestination::Invalid
        );
        assert_eq!(
            SentryDestination::resolve(Some("")),
            SentryDestination::Unset
        );
    }
}
