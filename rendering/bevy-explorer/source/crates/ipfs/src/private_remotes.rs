//! Private remotes: URL prefixes whose files belong to one account (a builder collection's
//! unpublished items, read through a grant in the path). Their bytes stay out of every cache and
//! shared download and a failure is not remembered. `common::scrub` hides the grant in text.

use common::sync::{MutexExt, RwLockExt};

/// The most denied bases, and missing files, kept until the self-preview session takes them.
const MAX_DENIED: usize = 64;

#[derive(Default)]
pub(crate) struct PrivateRemotes {
    /// Each private prefix, with the base a scene is told for a file under it.
    prefixes: std::sync::RwLock<Vec<(String, String)>>,
    state: std::sync::Mutex<State>,
}

#[derive(Default)]
struct State {
    denied: Vec<String>,
    missing: Vec<String>,
    ok: u64,
    refused: u64,
}

/// Reads of private remotes since launch, for diagnostics.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PrivateReads {
    pub ok: u64,
    pub denied: u64,
}

fn normalised(url: &str) -> Option<String> {
    url::Url::parse(url).ok().map(|url| url.to_string())
}

impl PrivateRemotes {
    pub(crate) fn add_prefix(&self, prefix: &str, scene_base: &str) {
        let Some(prefix) = normalised(prefix) else {
            return;
        };
        let mut prefixes = self.prefixes.write_ignore_poison();
        if !prefixes.iter().any(|(known, _)| *known == prefix) {
            prefixes.push((prefix, scene_base.to_owned()));
        }
    }

    /// The base a scene is told for `remote` (a normalised URL), if it is private.
    fn scene_base_of(&self, remote: &str) -> Option<String> {
        self.prefixes
            .read_ignore_poison()
            .iter()
            .find(|(prefix, _)| remote.starts_with(prefix.as_str()))
            .map(|(_, scene_base)| scene_base.clone())
    }

    pub(crate) fn is_private(&self, remote: &str) -> bool {
        self.scene_base_of(remote).is_some()
    }

    /// `base` as a scene may learn it: a private one becomes the base its prefix was registered
    /// with, so no grant in the path reaches a scene.
    pub(crate) fn scene_base(&self, base: String) -> String {
        normalised(&base)
            .and_then(|url| self.scene_base_of(&url))
            .unwrap_or(base)
    }

    pub(crate) fn record(&self, remote: &str, status: Option<u16>) {
        if !self.is_private(remote) {
            return;
        }
        let mut state = self.state.lock_ignore_poison();
        match status {
            None => state.ok += 1,
            // read before its upload ended
            Some(404) => {
                if !state.missing.iter().any(|known| known == remote)
                    && state.missing.len() < MAX_DENIED
                {
                    state.missing.push(remote.to_owned());
                }
            }
            Some(401) => {
                state.refused += 1;
                // the files' base: the remote without its hash
                let base = match remote.rfind('/') {
                    Some(at) => remote[..=at].to_owned(),
                    None => return,
                };
                if !state.denied.contains(&base) && state.denied.len() < MAX_DENIED {
                    state.denied.push(base);
                }
            }
            Some(_) => (),
        }
    }

    pub(crate) fn take_denied(&self) -> Vec<String> {
        std::mem::take(&mut self.state.lock_ignore_poison().denied)
    }

    pub(crate) fn take_missing(&self) -> Vec<String> {
        std::mem::take(&mut self.state.lock_ignore_poison().missing)
    }

    pub(crate) fn reads(&self) -> PrivateReads {
        let state = self.state.lock_ignore_poison();
        PrivateReads {
            ok: state.ok,
            denied: state.refused,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PREFIX: &str = "https://builder-api.example.test/v1/storage/";
    // a token of the real shape (the builder's compact-lowercase vector)
    const GRANTED: &str = concat!(
        "https://builder-api.example.test/v1/storage/preview/",
        "AQBbfjwan0JNjrahDC0-T1pra0nSAAJYGefjdufCE7fn5-Rsxwpd0Iba_yr38uMDyG3Kx9ceM4cnvqrMeRPSuvUqdXrfk3pbHeieMBxXDj0WtlIS2MAlwf3yhZesPdYnKJQ3Qa-HPCdtKrpmHN9odmYfqLsxz1m1Al0I3wkK6mNf-Xxup-68u9LCLD-eFApIAprsqVPC-fCHhIbRNYJfN_z6mS0ZrrmMa59OZcAcGDIwMjctMDItMTRUMDg6MDA6MDAuMDAwWg",
        "/contents/bafyfile"
    );

    fn remotes() -> PrivateRemotes {
        let remotes = PrivateRemotes::default();
        remotes.add_prefix(PREFIX, &format!("{PREFIX}contents/"));
        remotes
    }

    #[test]
    fn only_urls_under_a_registered_prefix_are_private() {
        let remotes = remotes();
        assert!(remotes.is_private(GRANTED));
        assert!(!remotes.is_private("https://builder-api.example.test/v1/collections/x/items"));
        assert!(!remotes.is_private("https://other.example.test/v1/storage/contents/bafyfile"));
        assert!(!PrivateRemotes::default().is_private(GRANTED));
    }

    #[test]
    fn a_scene_sees_a_private_base_without_its_grant() {
        let remotes = remotes();
        assert_eq!(
            remotes.scene_base(GRANTED.trim_end_matches("bafyfile").to_owned()),
            format!("{PREFIX}contents/")
        );
        let public = "https://peer.example.test/content/contents/".to_owned();
        assert_eq!(remotes.scene_base(public.clone()), public);
    }

    #[test]
    fn a_401_reports_its_base_once_and_other_answers_none() {
        let remotes = remotes();
        remotes.record(GRANTED, Some(401));
        remotes.record(&GRANTED.replace("bafyfile", "other"), Some(401));
        remotes.record(GRANTED, Some(404));
        remotes.record(GRANTED, None);
        remotes.record("https://peer.example.test/contents/x", Some(401));
        assert_eq!(
            remotes.take_denied(),
            [GRANTED.trim_end_matches("bafyfile")]
        );
        assert!(remotes.take_denied().is_empty());
        assert_eq!(remotes.reads(), PrivateReads { ok: 1, denied: 2 });
    }

    #[test]
    fn a_404_reports_its_url_once_and_only_a_private_one() {
        let remotes = remotes();
        remotes.record(GRANTED, Some(404));
        remotes.record(GRANTED, Some(404));
        remotes.record(GRANTED, Some(500));
        remotes.record("https://peer.example.test/contents/x", Some(404));
        assert_eq!(remotes.take_missing(), [GRANTED]);
        assert!(remotes.take_missing().is_empty());
        assert!(remotes.take_denied().is_empty());
    }
}
