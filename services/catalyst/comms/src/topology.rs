//! Social's online view: a wallet is online when the population view holds it as a member.
//!
//! The population view (`comms::population`) is fed by Pulse's statistics stream and holds
//! one record per wallet with a live native Pulse session. This module answers "is this
//! wallet online" from it and nothing else: LiveKit room membership, World or Genesis, does
//! not count, so a participant that is not a Pulse member (a Cast watcher, a voice-only
//! identity, a bot) is not online. The wallet is the identity, so a wallet that holds several
//! sessions, or stands in a World, is online once; it is offline once Pulse no longer lists it.
//!
//! # When the view is not fresh, and when Pulse restarts
//!
//! `ConnectivityStatus` is online, offline or away: it has no "unknown", so social never
//! says unknown. It holds the last state instead, as the ADR for Pulse as the online
//! authority records:
//!
//! - **Fresh**: the members are served as they are.
//! - **Stale** (a gap is open, or the last update is between 10 s and 30 s old): the last
//!   state is served.
//! - **Unavailable** (no update for more than 30 s): the last known state is still served.
//!   Nobody is flipped to offline and no event is sent, so an outage between this process
//!   and Pulse does not turn every friend offline and back online. The hold ends after
//!   [`UNAVAILABLE_HOLD`] (5 minutes) of unavailability, when the state is too old to call
//!   anyone online: then everyone is offline. When the view recovers, ordinary transitions
//!   follow. A view that never received anything serves nobody.
//! - **After a producer replacement** (a Pulse restart) the new snapshot is near-empty but
//!   fresh while clients reconnect. For [`PRODUCER_GRACE`] (30 s) the wallets that were
//!   members just before the restart stay online alongside the new members, so a wallet
//!   that is still reconnecting is not flipped offline. Wallets that are members of the new
//!   producer appear at once; anyone who has not come back when the grace ends goes offline.
//!   A held wallet's hold ends 30 s after the restart that first held it, and never later
//!   than the end of the unavailable hold of its old state, however many restarts follow.
//!
//! All of it is a function of one read of the population view and its (injectable) clock.
//!
//! # Known limit: Worlds outside Pulse's parcel grid
//!
//! Pulse places members on parcels from -150..163 by -150..158. The Bevy client does not stop
//! at that edge: out of the grid it still holds its Pulse session, states its realm in a
//! teleport clamped to the nearest edge parcel, and sends no further positions there. Such
//! a member counts as online (and in its World's total) but is placed on an edge parcel of
//! the grid, not on its scene's real parcels. Online status reads membership only, so it is
//! not affected.
//!
//! The island frames of `engine.islands` are not an input to this view.

pub use crate::population::{PRODUCER_GRACE, UNAVAILABLE_HOLD};
use crate::population::{STALE_WITHIN, View};

use parking_lot::Mutex;
use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;
use tokio::time::Instant;

/// How long one social operation may take (the deadline social gives a status delivery, and
/// the age at which the island feed's pending frame expires).
pub const STATUS_DELIVERY_DEADLINE: Duration = Duration::from_secs(5);

#[derive(Clone, Debug)]
pub struct WalletTopology {
    /// Every wallet that counts as online, lower-case.
    pub wallets: Arc<BTreeSet<String>>,
    /// Counts changes of `wallets`.
    pub generation: u64,
    expires_at: Option<Instant>,
}

impl WalletTopology {
    pub fn is_online(&self, wallet: &str) -> bool {
        self.wallets.contains(&wallet.to_ascii_lowercase())
    }

    fn status_is_current(&self, generation: u64, wallet: &str, online: bool) -> bool {
        generation <= self.generation && self.is_online(wallet) == online
    }

    /// The next moment `wallets` changes without any update arriving: the end of a
    /// producer grace, or the end of the unavailable hold. A deadline that has passed wakes
    /// the worker; a later update moves it later.
    pub fn expires_at(&self) -> Option<Instant> {
        self.expires_at
    }
}

struct Current {
    view: WalletTopology,
    /// The view revision, whether the unavailable hold had ended and how many wallets a
    /// producer grace still held, which `view.wallets` was built for.
    built_for: Option<(u64, bool, usize)>,
    /// The wallets that left `view.wallets` since [`Topology::take_changes`].
    left: BTreeSet<String>,
}

pub struct Topology {
    population: Arc<View>,
    current: Mutex<Current>,
}

impl Default for Topology {
    fn default() -> Self {
        Self::new(Arc::default())
    }
}

impl Topology {
    pub fn new(population: Arc<View>) -> Self {
        Self {
            population,
            current: Mutex::new(Current {
                view: WalletTopology {
                    wallets: Arc::default(),
                    generation: 0,
                    expires_at: None,
                },
                built_for: None,
                left: BTreeSet::new(),
            }),
        }
    }

    /// Wakes when the population's member set changed. Use [`Self::snapshot`] to see the
    /// wallets; a snapshot also notices the grace and the hold ending, at `expires_at`.
    pub fn changes(&self) -> watch::Receiver<u64> {
        self.population.members_changed()
    }

    /// Brings the cached wallet set in line with the view. One state of the view answers
    /// its age, its members and its last producer replacement. The generation moves only
    /// when the set does.
    fn refresh(&self, current: &mut Current) {
        let revision = self.population.members_revision();
        let population = self.population.read();
        let age = population.received_age();
        // Never received: nobody. Received, but silent for the stale window and the hold:
        // too old to call anyone online.
        let cut_off = age.is_none_or(|age| age > STALE_WITHIN + UNAVAILABLE_HOLD);
        // Each held wallet's hold ends on its own; their count only falls while the state is
        // the same, so it tells the cached set apart from the live one.
        let grace: Vec<(&str, Duration)> = if cut_off {
            Vec::new()
        } else {
            population.grace_holds().collect()
        };
        let key = (revision, cut_off, grace.len());
        if current.built_for != Some(key) {
            // A checkpoint or a position change moves the revision but not the wallets:
            // compare against the held set first and build a new one only when they differ.
            let unchanged = if cut_off {
                current.view.wallets.is_empty()
            } else if grace.is_empty() {
                population.total() == current.view.wallets.len()
                    && population
                        .members()
                        .all(|member| current.view.wallets.contains(&*member.wallet))
            } else {
                false
            };
            if !unchanged {
                let mut wallets: BTreeSet<String> = BTreeSet::new();
                if !cut_off {
                    wallets.extend(population.members().map(|member| member.wallet.to_string()));
                    wallets.extend(grace.iter().map(|(wallet, _)| wallet.to_string()));
                }
                if *current.view.wallets != wallets {
                    let left = current.view.wallets.difference(&wallets).cloned();
                    current.left.extend(left);
                    current.view.wallets = Arc::new(wallets);
                    current.view.generation += 1;
                }
            }
            current.built_for = Some(key);
        }
        // One millisecond past each bound: at exactly the bound the old state still holds.
        let now = Instant::now();
        let hold_ends = age
            .filter(|_| !cut_off)
            .map(|age| (STALE_WITHIN + UNAVAILABLE_HOLD).saturating_sub(age));
        let grace_ends = grace.iter().map(|(_, left)| *left).min();
        current.view.expires_at = hold_ends
            .into_iter()
            .chain(grace_ends)
            .min()
            .filter(|_| !current.view.wallets.is_empty())
            .map(|left| now + left + Duration::from_millis(1));
    }

    pub fn snapshot(&self) -> WalletTopology {
        let mut current = self.current.lock();
        self.refresh(&mut current);
        current.view.clone()
    }

    /// [`Self::snapshot`], with every wallet that an earlier one held and that left since
    /// the last call, back by now or not. Only the worker that announces statuses calls it.
    pub fn take_changes(&self) -> (WalletTopology, BTreeSet<String>) {
        let mut current = self.current.lock();
        self.refresh(&mut current);
        (current.view.clone(), std::mem::take(&mut current.left))
    }

    /// Hold the same short lock as replacement through synchronous queue publication.
    /// Publish a still-current status even if another wallet advanced the generation.
    pub fn deliver_if_current(
        &self,
        generation: u64,
        wallet: &str,
        online: bool,
        deliver: impl FnOnce(),
    ) -> bool {
        let mut current = self.current.lock();
        self.refresh(&mut current);
        if !current.view.status_is_current(generation, wallet, online) {
            return false;
        }
        deliver();
        true
    }

    /// Unrelated wallet changes need not erase an already queued, still-true update.
    /// Compare its generation and current status again at queue consumption.
    pub fn queued_status_is_current(&self, generation: u64, wallet: &str, online: bool) -> bool {
        let mut current = self.current.lock();
        self.refresh(&mut current);
        current.view.status_is_current(generation, wallet, online)
    }

    /// Tests: a topology over its own view whose clock is tokio's, so a test that pauses and
    /// advances tokio time ages the view with it.
    #[cfg(any(test, feature = "test-support"))]
    pub fn on_tokio_clock_for_tests() -> Self {
        struct TokioClock;
        impl crate::population::Clock for TokioClock {
            fn now(&self) -> std::time::Instant {
                tokio::time::Instant::now().into_std()
            }
        }
        Self::new(Arc::new(View::with_clock(
            crate::world_identity::GENESIS_CITY_REALM,
            Arc::new(TokioClock),
        )))
    }

    /// Tests: Pulse restarted and its new producer's first snapshot holds exactly `wallets`.
    #[cfg(any(test, feature = "test-support"))]
    pub fn replace_producer_for_tests<'a>(&self, wallets: impl IntoIterator<Item = &'a str>) {
        self.population.producer_replaced();
        self.set_members_for_tests(wallets);
    }

    /// Tests: exactly `wallets` are the population's members now, as one complete Pulse
    /// snapshot would make them. Wallets that are not valid addresses are dropped.
    #[cfg(any(test, feature = "test-support"))]
    pub fn set_members_for_tests<'a>(&self, wallets: impl IntoIterator<Item = &'a str>) {
        use crate::protocol::bus::statistics::{Member, Snapshot};
        let members = wallets
            .into_iter()
            .filter_map(crate::protocol::bus::wallet_token)
            .collect::<BTreeSet<_>>()
            .into_iter()
            .map(|wallet| Member {
                wallet: wallet.into(),
                realm: Some("main".into()),
                position: [0.0; 3],
                parcel: None,
                updated_ms: 0,
            })
            .collect();
        self.population.replace(
            &Snapshot {
                members,
                ..Snapshot::default()
            },
            self.population.now(),
        );
    }
}

#[cfg(test)]
mod tests;
