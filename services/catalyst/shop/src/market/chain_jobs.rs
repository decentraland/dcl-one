//! The market chain index jobs: one supervisor per network,
//! `chain-walk-ethereum` and `chain-walk-matic`. Each walks the projections
//! this process has enabled on its network, every one under its own lease
//! named `<index job>-<network>` (`nft-index-matic`), so processes with
//! different projections enabled share a network: a projection is walked by
//! whoever holds its lease.
//!
//! Each lease acquisition gets a fresh index (the nft walk's memory never
//! outlives it, and an attempt that panicked leaves its index behind), its
//! own [`Holdings`] and backoff, and at most one task in flight: an attempt
//! alone (a whole [`chain_walk::job_pass`]), its part in a shared walk
//! ([`chain_group::walk_together`]), or the close or walks-alone read that
//! follows its part. A lease request is a task of its own as well, run to
//! its end. A projection keeps its own cadence: the interval after an
//! attempt that ran (bounded idle backoff for eligible projections), its
//! own doubling backoff after one that failed, so one
//! projection failing, waiting on its endpoint or waiting for its lease
//! never holds another back; one that reached the target may join a due
//! companion's shared walk ahead of its own turn. As with a leased periodic
//! job, every lease is asked for at once and each acquisition's first attempt
//! waits the projection's first-pass delay (its jitter); a projection standing
//! by asks again after the lease poll plus its jitter. A lost lease ends its
//! acquisition, backoff included, as soon as the supervisor sees it. The
//! supervisor reports standby once a lease request was answered without its
//! lease and it holds none.
//!
//! An attempt ends as soon as its lease is lost or the process stops, even
//! inside a fold, and a shared walk ends for every member once one member's
//! lease is lost (each reads its cursor again with a fresh index): the
//! supervisor collects it before the slot lets its lease
//! go or takes it again, and the attempts are the supervisor's tasks, so
//! aborting the supervisor aborts them. Writes an attempt had already
//! committed stay; the owner generation fences any later one.
//!
//! A process that runs no fleet jobs (`FLEET_JOBS_ENABLED=false`) takes no
//! lease, reads no chain and claims nothing. Without leases (one process),
//! every projection is walked and claimed on the pool.
//!
//! With `CHAIN_LOGS_SOURCE=shadow`, each network also runs a shadow worker
//! (`chain-logs-shadow-<network>`): the windows its walks accept are compared
//! with a portal in the background ([`crate::chain_index::portal::shadow`]).
//! The walks read and commit RPC data only, as without it.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use futures::FutureExt;
use futures::future::BoxFuture;
use sqlx::PgPool;
use tokio::task::JoinSet;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use super::MarketplaceState;
use super::chain_group::{self, Checkpoint, Member, MemberEnd};
use super::chain_walk::{self, Budget, ChainIndex, ChainNet, Holdings, IndexSettings, PassOutcome};
use crate::chain_index::portal::admit::{Admission, AdmittedPortal};
use crate::chain_index::portal::shadow::{self, Shadow, Shadowed};
use crate::chain_index::portal::{AddressHistory, PortalReader, Secret};
use crate::chain_index::rpc::RpcCost;
use crate::jobs::{JobContext, JobState, Jobs, LeaseGuard, Leases, PeriodicCfg};

/// How the walks use the portal.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PortalMode {
    /// `CHAIN_LOGS_SOURCE=shadow`: accepted windows are compared with it.
    Shadow,
    /// `CHAIN_LOGS_SOURCE=portal`: windows it admits are read from it
    /// ([`Admission`]), each admission and portal phase within `deadline`.
    Source { deadline: Duration },
}

/// `CHAIN_LOGS_SOURCE=shadow|portal`: the portal and how the walks use it.
/// `None` (`rpc`) reads everything from the RPC.
#[derive(Clone, Debug)]
pub struct PortalSettings {
    pub mode: PortalMode,
    pub origin: String,
    pub dataset_ethereum: String,
    pub dataset_matic: String,
    pub key: Option<Secret>,
    pub max_rps: f64,
    pub history: AddressHistory,
}

impl PortalSettings {
    /// The settings as the environment spells them: `None` for `rpc`; for
    /// `shadow` or `portal`, a portal origin and two known datasets, refused
    /// at startup otherwise.
    #[allow(
        clippy::too_many_arguments,
        reason = "one argument per environment variable it validates"
    )]
    pub fn parse(
        source: &str,
        origin: Option<&str>,
        dataset_ethereum: &str,
        dataset_matic: &str,
        key: Option<String>,
        max_rps: f64,
        assert_full_history: bool,
        deadline_secs: u64,
    ) -> anyhow::Result<Option<Self>> {
        let mode = match source {
            "rpc" => return Ok(None),
            "shadow" => PortalMode::Shadow,
            "portal" => {
                anyhow::ensure!(
                    (1..=600).contains(&deadline_secs),
                    "CHAIN_LOGS_PORTAL_DEADLINE_SECS must be between 1 and 600"
                );
                PortalMode::Source {
                    deadline: Duration::from_secs(deadline_secs),
                }
            }
            other => anyhow::bail!("CHAIN_LOGS_SOURCE={other}: rpc, shadow or portal"),
        };
        let Some(origin) = origin.map(str::trim).filter(|o| !o.is_empty()) else {
            anyhow::bail!("CHAIN_LOGS_SOURCE={source} needs CHAIN_LOGS_PORTAL_URL");
        };
        anyhow::ensure!(
            max_rps.is_finite() && max_rps > 0.0,
            "CHAIN_LOGS_PORTAL_MAX_RPS must be above 0"
        );
        let settings = Self {
            mode,
            origin: origin.to_string(),
            dataset_ethereum: dataset_ethereum.trim().to_string(),
            dataset_matic: dataset_matic.trim().to_string(),
            key: key.and_then(Secret::new),
            max_rps,
            history: if assert_full_history {
                AddressHistory::AssertedByOperator
            } else {
                AddressHistory::Unknown
            },
        };
        for net in ChainNet::ALL {
            let reader = settings.reader(net).map_err(anyhow::Error::msg)?;
            anyhow::ensure!(
                reader.chain() == net.chain_id_u64(),
                "the {} portal dataset {:?} is not {} mainnet",
                net.db_name(),
                reader.dataset(),
                net.db_name()
            );
        }
        Ok(Some(settings))
    }

    /// The reader of `net`'s dataset.
    pub fn reader(&self, net: ChainNet) -> Result<PortalReader, String> {
        let dataset = match net {
            ChainNet::Ethereum => &self.dataset_ethereum,
            ChainNet::Matic => &self.dataset_matic,
        };
        PortalReader::new(&self.origin, dataset, self.key.clone(), self.max_rps)
    }
}

/// Decides whether an attempt walks now: `Ok(None)` walks, `Ok(Some(why))`
/// waits for the next interval, an error fails the attempt.
pub type Gate = Arc<dyn Fn() -> BoxFuture<'static, anyhow::Result<Option<String>>> + Send + Sync>;

use crate::chain_index::runtime::admission;
mod registration;

/// A fresh index for each lease acquisition.
pub type MakeIndex = registration::Factory;

/// One projection a supervisor walks.
pub type Projection = registration::Runnable;

/// The projections of one network and what their attempts read with.
pub struct NetworkConfig {
    /// `chain-walk-<network>`.
    pub name: String,
    pub pool: PgPool,
    pub http: crate::http::Outbound,
    pub cooldowns: crate::chain_index::rpc::Cooldowns,
    pub timestamp_flights: Option<crate::chain_index::logs::TimestampFlights>,
    pub settings: IndexSettings,
    pub projections: Vec<Projection>,
    /// Maximum idle time for a solo gate (five times this for the whole
    /// gate) and fixed limit per shared step (gate, opening, filters, commit).
    pub member_deadline: Duration,
    /// Longest wait for the other closes of a shared walk ([`POST_FOLD_WAIT`]).
    pub post_fold_wait: Duration,
    /// Where accepted windows are compared (`CHAIN_LOGS_SOURCE=shadow`).
    pub shadow: Option<Arc<Shadow>>,
    /// The portal windows are read from where it admits them
    /// (`CHAIN_LOGS_SOURCE=portal`).
    pub portal: Option<Arc<Admission>>,
}

/// Twice the shortest wait at which every walk of five projections sent one
/// closing read (`benchmark_shared_advancing_heads`). Used up only when a
/// peer's fold takes longer.
pub const POST_FOLD_WAIT: Duration = Duration::from_millis(50);

/// The job name of `net`'s supervisor.
pub fn job_name(net: ChainNet) -> String {
    format!("chain-walk-{}", net.db_name())
}

/// The lease of a projection: its index job's name and the network.
pub fn lease_name(job: &str, net: ChainNet) -> String {
    format!("{job}-{}", net.db_name())
}

/// Where a supervisor takes its leases: the process's [`Leases`] in
/// production. A request runs to its end once started: one cut short could
/// leave the lock taken in PostgreSQL and unrecorded here.
#[async_trait::async_trait]
pub trait TakeLease: Send + Sync {
    async fn try_acquire(&self, name: &str) -> sqlx::Result<Option<LeaseGuard>>;
    /// How long a projection standing by for the lease `name` (another
    /// process holds it, or it was lost) waits before asking again.
    fn standby_wait(&self, name: &str) -> Duration;
}

struct ProcessLeases(Arc<Leases>);

#[async_trait::async_trait]
impl TakeLease for ProcessLeases {
    async fn try_acquire(&self, name: &str) -> sqlx::Result<Option<LeaseGuard>> {
        self.0.try_acquire(name).await
    }
    fn standby_wait(&self, name: &str) -> Duration {
        self.0.settings().standby_wait(name)
    }
}

/// The standby wait of `name`; a process without leases never stands by.
fn standby_wait(leases: &Option<Arc<dyn TakeLease>>, name: &str) -> Duration {
    leases
        .as_ref()
        .map_or(Duration::from_secs(15), |l| l.standby_wait(name))
}

/// Spawns the supervisor as a job of `jobs`, taking `jobs`' leases.
pub fn spawn(jobs: &Jobs, network_config: NetworkConfig) {
    let leases = jobs
        .leases()
        .cloned()
        .map(|l| Arc::new(ProcessLeases(l)) as Arc<dyn TakeLease>);
    spawn_with(jobs, network_config, leases);
}

/// [`spawn`] taking its leases from `leases` (`None`: a process without
/// leases, which walks every projection and claims on the pool).
pub fn spawn_with(jobs: &Jobs, network_config: NetworkConfig, leases: Option<Arc<dyn TakeLease>>) {
    let fleet = jobs.fleet_jobs();
    let signal = (fleet && leases.is_some() && network_config.name == job_name(ChainNet::Matic))
        .then(|| jobs.message_signal(PURCHASE));
    let cfgs: Vec<PeriodicCfg> = network_config
        .projections
        .iter()
        .map(|p| jobs.periodic_cfg(p.cfg.clone()))
        .collect();
    jobs.spawn(network_config.name.clone(), move |ctx| {
        run(ctx, network_config, cfgs, leases, fleet, signal)
    });
}

/// What one attempt came to.
enum Attempt {
    Ran(anyhow::Result<PassOutcome>),
    Waiting(String),
    /// Its lease was lost or the process is stopping.
    Interrupted,
    Panicked(String),
}

/// A task of the supervisor that ended.
enum Done {
    /// A lease request.
    Requested(sqlx::Result<Option<LeaseGuard>>),
    /// A solo attempt, its checkpoint and the final solo walk hint.
    Attempted(Attempt, Option<Checkpoint>, bool),
    /// Both a close and a pause hint finish a shared member at the base
    /// interval, even if its outcome otherwise qualifies for idle backoff.
    SharedMember(Attempt, Option<Checkpoint>, bool),
    /// A shared walk, member by member.
    Grouped(Vec<(usize, MemberEnd)>),
    /// A shared walk cut short by a lost lease or the stop.
    GroupInterrupted,
    /// A task that panicked outside its own catch (a lease request, a shared
    /// walk's own steps) or was aborted.
    Crashed(String),
}

/// One lease acquisition of a projection: its index, holdings and backoff
/// end with it.
struct Acquisition {
    /// `None` in a process without leases.
    guard: Option<LeaseGuard>,
    lost: CancellationToken,
    number: u64,
    index: Arc<dyn ChainIndex>,
    holdings: Arc<Holdings>,
    failures: u32,
}

impl Acquisition {
    fn new(projection: &Projection, guard: Option<LeaseGuard>) -> Self {
        let (lost, number) = match &guard {
            Some(g) => (g.lost().clone(), g.control().acquisition()),
            None => (CancellationToken::new(), 0),
        };
        Self {
            guard,
            lost,
            number,
            index: (projection.make)(),
            holdings: Arc::new(Holdings::default()),
            failures: 0,
        }
    }

    async fn release(self) {
        if let Some(guard) = self.guard {
            guard.release().await;
        }
    }
}

use crate::chain_index::runtime::schedule;
use crate::chain_index::runtime::supervisor::{self, NetworkDriver, any_cancelled};
use schedule::{Apart, Phase};

/// A task in flight: the slots it runs for and, for a shared walk, the count
/// of the requests it attempts.
struct Running {
    members: Vec<usize>,
    sent: Option<Arc<std::sync::atomic::AtomicUsize>>,
    /// Before its first request.
    started: Instant,
}

impl Running {
    fn one(slot: usize) -> Self {
        Self {
            members: vec![slot],
            sent: None,
            started: Instant::now(),
        }
    }
}

type Slot = schedule::Slot<Acquisition, Checkpoint, Budget>;

/// An interrupted attempt must start with a fresh index and checkpoint.
fn restart(slot: &mut Slot, projection: &Projection) {
    if let Some(a) = slot.acquisition.as_mut() {
        a.index = (projection.make)();
    }
    slot.forget_checkpoint();
}

async fn run(
    ctx: JobContext,
    network_config: NetworkConfig,
    cfgs: Vec<PeriodicCfg>,
    leases: Option<Arc<dyn TakeLease>>,
    fleet: bool,
    signal: Option<Arc<tokio::sync::Notify>>,
) -> anyhow::Result<()> {
    if !fleet {
        ctx.set_state(Some(JobState::StoodDown));
        ctx.progress("stood down: this process runs no fleet jobs");
        ctx.cancel.cancelled().await;
        return Ok(());
    }
    let driver = ShopDriver {
        ctx,
        network_config: Arc::new(network_config),
        cfgs,
        leases,
        running: HashMap::new(),
        signal,
        purchase: PurchaseTimer::default(),
    };
    supervisor::run(driver).await;
    Ok(())
}

/// Bind the shared scheduling loop to Shop's lease backend, provider
/// cooldowns, pass factories and publication lifecycle.
struct ShopDriver {
    signal: Option<Arc<tokio::sync::Notify>>,
    purchase: PurchaseTimer,
    ctx: JobContext,
    network_config: Arc<NetworkConfig>,
    cfgs: Vec<PeriodicCfg>,
    leases: Option<Arc<dyn TakeLease>>,
    running: HashMap<tokio::task::Id, Running>,
}

impl supervisor::Lease for Acquisition {
    fn lost(&self) -> &CancellationToken {
        &self.lost
    }
}

impl NetworkDriver for ShopDriver {
    type Acquisition = Acquisition;
    type Checkpoint = Checkpoint;
    type Budget = Budget;
    type Done = Done;

    fn signal(&self) -> Option<Arc<tokio::sync::Notify>> {
        self.signal.clone()
    }

    fn on_signal(&mut self, slots: &[Slot]) {
        if slots.iter().any(purchase_member) {
            self.purchase.offer(Instant::now());
        }
    }

    fn early_deadline(&self) -> Option<Instant> {
        self.purchase.due
    }

    fn start_early(&mut self, slots: &mut [Slot], tasks: &mut JoinSet<Done>) {
        let now = Instant::now();
        self.purchase.fire(now);
        for i in 0..slots.len() {
            if self.ctx.cancel.is_cancelled() {
                break;
            }
            // Only a purchase index can start a walk. Keep the ordinary
            // companions together so they retain a common checkpoint.
            if !purchase_ready(&slots[i], now) || held_until(&self.network_config, i).is_some() {
                continue;
            }
            if early_group_ready(&self.network_config, slots, i, now) {
                self.dispatch(i, slots, tasks, now);
            } else {
                tracing::info!(lease = %self.network_config.projections[i].lease, "skipping early Polygon walk to keep peers together");
            }
        }
    }

    fn projection_count(&self) -> usize {
        self.network_config.projections.len()
    }

    fn shutdown(&self) -> &CancellationToken {
        &self.ctx.cancel
    }

    fn expire(&mut self, i: usize, slot: &mut Slot, now: Instant) {
        let projection = &self.network_config.projections[i];
        lost_lease(
            projection,
            slot,
            now,
            standby_wait(&self.leases, &projection.lease),
        );
    }

    fn dispatch(&mut self, i: usize, slots: &mut [Slot], tasks: &mut JoinSet<Done>, now: Instant) {
        let projection = &self.network_config.projections[i];
        let slot = &mut slots[i];
        if slot.acquisition.is_none() {
            let Some(leases) = &self.leases else {
                slot.acquisition = Some(Acquisition::new(projection, None));
                slot.due = now + self.cfgs[i].first_delay(&projection.lease);
                slot.line = "waiting for the first pass".into();
                return;
            };
            let (leases, name) = (leases.clone(), projection.lease.clone());
            let handle =
                tasks.spawn(async move { Done::Requested(leases.try_acquire(&name).await) });
            self.running.insert(handle.id(), Running::one(i));
            slot.phase = Phase::Requesting;
            slot.line = "asking for the lease".into();
            return;
        }
        // Defer even a carried solo fallback before its gate, lease
        // ownership checks or RPC preflight. Keep its budget in place.
        if defer_for_rpc(&self.network_config, i, slot) {
            return;
        }
        let others = companions(&self.network_config, slots, i, now);
        let outcome = if others.is_empty() {
            alone_because(&self.network_config, slots, i, now)
        } else {
            "shared"
        };
        for &j in others.iter().chain([&i]) {
            if let Some(a) = &slots[j].acquisition {
                let network = a.index.net().db_name();
                chain_walk::WALKS
                    .handle([a.index.indexer(), network, outcome])
                    .increment(1);
                // The alert on failing passes misses a count its series starts with.
                for result in ["failed", "published", "paused", "unpublished"] {
                    let passes = chain_walk::PASSES.handle([a.index.indexer(), network, result]);
                    passes.increment(0);
                }
                if j == i {
                    chain_walk::WALK_DISPATCHES.handle([network]).increment(1);
                }
            }
        }
        if others.is_empty() {
            dispatch_attempt(
                &self.ctx,
                &self.network_config,
                i,
                &mut slots[i],
                tasks,
                &mut self.running,
            );
        } else {
            let mut members = vec![i];
            members.extend(others);
            dispatch_group(
                &self.ctx,
                &self.network_config,
                members,
                slots,
                tasks,
                &mut self.running,
            );
        }
    }

    fn progress(&self, slots: &[Slot], standby: bool) {
        self.ctx
            .progress(progress_line(&self.network_config, slots));
        self.ctx.set_state(standby.then_some(JobState::Standby));
    }

    async fn settle(
        &mut self,
        slots: &mut [Slot],
        tasks: &mut JoinSet<Done>,
        done: Result<(tokio::task::Id, Done), tokio::task::JoinError>,
        stopping: bool,
    ) {
        settle(
            &self.ctx,
            &self.network_config,
            &self.cfgs,
            slots,
            tasks,
            &mut self.running,
            done,
            &self.leases,
            stopping,
        )
        .await;
    }

    async fn release(&mut self, acquisition: Acquisition) {
        acquisition.release().await;
    }
}

pub(crate) const PURCHASE: &str = "shop-polygon-purchase";

#[derive(Default)]
struct PurchaseTimer {
    due: Option<Instant>,
    earliest: Option<Instant>,
    retry: bool,
}

impl PurchaseTimer {
    // Do not move an armed deadline. A new hint during the trailing
    // interval shares that attempt and earns at most one further try.
    fn offer(&mut self, now: Instant) {
        let first = now + Duration::from_secs(6);
        self.due
            .get_or_insert(first.max(self.earliest.unwrap_or(first)));
        self.retry = true;
    }

    fn fire(&mut self, now: Instant) {
        let next = now + Duration::from_secs(12);
        self.earliest = Some(next);
        self.due = std::mem::take(&mut self.retry).then_some(next);
    }
}

fn purchase_member(slot: &Slot) -> bool {
    slot.acquisition.as_ref().is_some_and(|a| {
        healthy(a)
            && a.guard.is_some()
            && a.index.net() == ChainNet::Matic
            && matches!(
                a.index.indexer(),
                chain_walk::INDEXER_NFT
                    | chain_walk::INDEXER_TRADE_EVENTS
                    | chain_walk::INDEXER_SALES
            )
    })
}

// A running peer can still finish at this checkpoint, even if its
// last known position is different or absent. Leave ordinary deadlines
// alone when an early walk would strand that peer.
fn early_group_ready(config: &NetworkConfig, slots: &[Slot], i: usize, now: Instant) -> bool {
    let Some(at) = slots[i].shared_checkpoint() else {
        return false;
    };
    neighbours(config, i).all(|j| {
        let peer = &slots[j];
        peer.acquisition.is_none()
            || (peer.phase != Phase::Running
                && (peer.checkpoint.as_ref().is_some_and(|other| other != at)
                    || peer.can_join(at, now, healthy)))
    })
}

fn purchase_ready(slot: &Slot, now: Instant) -> bool {
    slot.phase == Phase::Idle
        && slot.invitable
        && slot.due > now
        && slot.shared_checkpoint().is_some_and(|c| c.full_history)
        && purchase_member(slot)
}

/// When the hold on projection `i`'s endpoint ends, while there is one.
fn held_until(network_config: &NetworkConfig, i: usize) -> Option<Instant> {
    let url = &network_config.projections[i].url;
    network_config.cooldowns.until(url)
}

/// Sends projection `i` back to its group, once, when its shared walk or
/// close failed and its endpoint did too at some point since `started`. The
/// hold may have ended by then: a read sent beside the failed one can take
/// longer. Nothing says that the endpoint caused this failure. If it did not,
/// the group walks together once more before its members go on alone.
fn retry_after_hold(
    network_config: &NetworkConfig,
    i: usize,
    slot: &mut Slot,
    at: Option<Checkpoint>,
    started: Instant,
    now: Instant,
) -> bool {
    let url = &network_config.projections[i].url;
    if !network_config.cooldowns.set_since(url, started) || !slot.retry_together(at, now) {
        return false;
    }
    // Its peers settle at about the same time. With no hold left to wait
    // for, a slot due now would leave without them.
    slot.due = now + POST_FOLD_WAIT;
    slot.line = "the endpoint failed during a shared walk; walking together again".into();
    true
}

/// Up to a second after the hold that ends at `until`, the same for every
/// slot standing at block `at`, so those that can share fall due together.
fn shared_jitter(until: Instant, at: i64) -> Duration {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    (until, at).hash(&mut hasher);
    Duration::from_millis(hasher.finish() % 1_001)
}

fn defer_for_rpc(network_config: &NetworkConfig, i: usize, slot: &mut Slot) -> bool {
    let Some(until) = held_until(network_config, i) else {
        return false;
    };
    let jitter = slot.shared_checkpoint().map_or_else(
        || Duration::from_millis(rand::random_range(0..=1_000)),
        |at| shared_jitter(until, at.block),
    );
    slot.due = until + jitter;
    slot.cadence = schedule::IdleCadence::default();
    slot.line = "waiting for the RPC endpoint to recover".into();
    true
}

/// Whether a projection holds its lease and is out of backoff.
fn healthy(a: &Acquisition) -> bool {
    !a.lost.is_cancelled() && a.failures == 0
}

/// The other projections reading slot `i`'s endpoint.
fn neighbours(network_config: &NetworkConfig, i: usize) -> impl Iterator<Item = usize> {
    let projections = &network_config.projections;
    (0..projections.len()).filter(move |&j| j != i && projections[j].url == projections[i].url)
}

/// The projections that walk with slot `i`, due now: idle ones holding their
/// lease, out of backoff, reading the same endpoint and standing at the same
/// checkpoint, and either due as well or ahead of their turn after an attempt
/// that reached the target. None when `i` walks alone this time.
fn companions(
    network_config: &NetworkConfig,
    slots: &[Slot],
    i: usize,
    now: Instant,
) -> Vec<usize> {
    let Some(at) = slots[i].shared_checkpoint() else {
        return Vec::new();
    };
    neighbours(network_config, i)
        .filter(|&j| slots[j].can_join(at, now, healthy))
        .collect()
}

/// Why slot `i` found no companions: its own state first, then the peer on
/// its endpoint that came nearest to joining.
fn alone_because(
    network_config: &NetworkConfig,
    slots: &[Slot],
    i: usize,
    now: Instant,
) -> &'static str {
    if slots[i].must_walk_alone() {
        return "alone";
    }
    let Some(at) = slots[i].shared_checkpoint() else {
        return "unplaced";
    };
    neighbours(network_config, i)
        .filter_map(|j| slots[j].apart(at, now, healthy))
        .min()
        .map_or("no_peer", |apart| match apart {
            Apart::NotDue => "not_due",
            Apart::Busy => "busy",
            Apart::Elsewhere => "elsewhere",
            Apart::Unavailable => "unavailable",
        })
}

fn dispatch_attempt(
    ctx: &JobContext,
    network_config: &Arc<NetworkConfig>,
    i: usize,
    slot: &mut Slot,
    tasks: &mut JoinSet<Done>,
    running: &mut HashMap<tokio::task::Id, Running>,
) {
    let budget = slot.begin_attempt(|| Budget::fresh(network_config.settings.requests_per_pass));
    let acquisition = slot
        .acquisition
        .as_ref()
        .expect("an acquisition to attempt under");
    let task = attempt(
        network_config.clone(),
        i,
        acquisition.index.clone(),
        acquisition.holdings.clone(),
        acquisition.guard.as_ref().map(LeaseGuard::control),
        budget,
        acquisition.lost.clone(),
        ctx.cancel.clone(),
        ctx.clone(),
    );
    let handle = tasks.spawn(task);
    running.insert(handle.id(), Running::one(i));
    slot.phase = Phase::Running;
}

/// A shared walk of `members` (the first is due) from its checkpoint, cut
/// short when the stop comes or any member's lease is lost.
fn dispatch_group(
    ctx: &JobContext,
    network_config: &Arc<NetworkConfig>,
    members: Vec<usize>,
    slots: &mut [Slot],
    tasks: &mut JoinSet<Done>,
    running: &mut HashMap<tokio::task::Id, Running>,
) {
    let at = slots[members[0]]
        .checkpoint
        .clone()
        .expect("a group gathers at a checkpoint");
    let url = network_config.projections[members[0]].url.clone();
    let mut lost = Vec::new();
    let walkers: Vec<Member> = members
        .iter()
        .map(|&j| {
            let a = slots[j]
                .acquisition
                .as_ref()
                .expect("a member holds its lease");
            lost.push(a.lost.clone());
            Member {
                slot: j,
                index: a.index.clone(),
                holdings: a.holdings.clone(),
                lease: a.guard.as_ref().map(LeaseGuard::control),
                gate: network_config.projections[j].gate.clone(),
            }
        })
        .collect();
    let names: Vec<&str> = members
        .iter()
        .map(|&j| network_config.projections[j].lease.as_str())
        .collect();
    let line = format!("walking together: {}", names.join(", "));
    let (config, stop) = (network_config.clone(), ctx.cancel.clone());
    // The walk's count lives with the supervisor, so it outlives the task
    // even when the task panics.
    let sent = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = sent.clone();
    let started = Instant::now();
    let handle = tasks.spawn(async move {
        let cost = RpcCost::group(walkers[0].index.net().db_name());
        let walk = chain_group::walk_together(
            &config.pool,
            crate::chain_index::rpc::Rpc::at(&config.http, &url)
                .with_cooldowns(&config.cooldowns)
                .with_timestamp_flights(config.timestamp_flights.as_ref())
                .with_cost(&cost),
            &config.settings,
            walkers,
            &at,
            config.member_deadline,
            &counted,
            config.shadow.as_deref(),
            config.portal.as_deref(),
        );
        tokio::select! {
            biased;
            _ = stop.cancelled() => Done::GroupInterrupted,
            _ = any_cancelled(lost) => Done::GroupInterrupted,
            ends = walk => Done::Grouped(ends),
        }
    });
    for &j in &members {
        slots[j].phase = Phase::Running;
        slots[j].line = line.clone();
    }
    running.insert(
        handle.id(),
        Running {
            members,
            sent: Some(sent),
            started,
        },
    );
}

/// The close of slot `i` after a shared walk: its fold and publish, in a
/// task of its own so a slow fold holds back only its projection.
#[allow(
    clippy::too_many_arguments,
    reason = "the network configuration, the slot and what its walk left"
)]
fn dispatch_close(
    ctx: &JobContext,
    network_config: &Arc<NetworkConfig>,
    i: usize,
    slot: &mut Slot,
    out: PassOutcome,
    close_options: chain_walk::Close,
    tasks: &mut JoinSet<Done>,
    running: &mut HashMap<tokio::task::Id, Running>,
) {
    let acquisition = slot.acquisition.as_ref().expect("a member holds its lease");
    let (config, index, holdings, lease, lost, stop, checkpoint) = (
        network_config.clone(),
        acquisition.index.clone(),
        acquisition.holdings.clone(),
        acquisition.guard.as_ref().map(LeaseGuard::control),
        acquisition.lost.clone(),
        ctx.cancel.clone(),
        slot.checkpoint.clone(),
    );
    let run = Running::one(i);
    let handle = tasks.spawn(async move {
        let close = async {
            let projection = &config.projections[i];
            let cost = RpcCost::new(index.indexer(), index.net().db_name(), "close");
            let source = Shadowed::new(
                AdmittedPortal::new(
                    chain_walk::RpcSource::new(
                        crate::chain_index::rpc::Rpc::at(&config.http, &projection.url)
                            .with_cooldowns(&config.cooldowns)
                            .with_cost(&cost),
                    ),
                    config.portal.as_deref(),
                ),
                config.shadow.as_deref(),
            );
            let owner = holdings
                .owner(
                    &config.pool,
                    lease.as_ref(),
                    index.as_ref(),
                    &config.settings,
                )
                .await?;
            let mut out = out;
            let closed = chain_walk::close(
                &config.pool,
                &source,
                index.as_ref(),
                &config.settings,
                &owner,
                close_options,
                &mut out,
            )
            .await;
            if let Err(e) = &closed
                && e.chain()
                    .any(|c| c.downcast_ref::<chain_walk::Fenced>().is_some())
            {
                holdings.forget(index.indexer(), index.net());
            }
            closed.map(|()| out)
        };
        let close = std::panic::AssertUnwindSafe(close).catch_unwind();
        let attempt = tokio::select! {
            biased;
            _ = lost.cancelled() => Attempt::Interrupted,
            _ = stop.cancelled() => Attempt::Interrupted,
            outcome = close => match outcome {
                Ok(result) => Attempt::Ran(result),
                Err(panic) => Attempt::Panicked(panic_message(panic.as_ref())),
            },
        };
        // The close's outcome stands; only then is the hint read, in this
        // projection's own task.
        let alone = match &attempt {
            Attempt::Ran(Ok(_)) => hint(&config, index.as_ref(), &lost, &stop).await,
            _ => false,
        };
        Done::SharedMember(attempt, checkpoint, alone)
    });
    running.insert(handle.id(), run);
    slot.phase = Phase::Running;
    slot.line = "closing after a shared walk".into();
}

/// Whether `index` walks alone next, read in its slot's own task, raced
/// against its lease and the stop (either says no; the walk itself stands).
async fn hint(
    network_config: &NetworkConfig,
    index: &dyn ChainIndex,
    lost: &CancellationToken,
    stop: &CancellationToken,
) -> bool {
    tokio::select! {
        biased;
        _ = lost.cancelled() => false,
        _ = stop.cancelled() => false,
        alone = chain_group::walks_alone(&network_config.pool, index, network_config.member_deadline) => alone,
    }
}

/// A member a shared walk paused at its budget: its walk stands as it is,
/// and its walks-alone hint is read in a task of its own, so a slow read
/// holds back no one else. The read ends at once when `stop` fires.
#[allow(
    clippy::too_many_arguments,
    reason = "the network configuration, the slot and what its walk left"
)]
fn dispatch_hint(
    stop: &CancellationToken,
    network_config: &Arc<NetworkConfig>,
    i: usize,
    slot: &mut Slot,
    out: PassOutcome,
    checkpoint: Option<Checkpoint>,
    tasks: &mut JoinSet<Done>,
    running: &mut HashMap<tokio::task::Id, Running>,
) {
    let acquisition = slot.acquisition.as_ref().expect("a member holds its lease");
    let (config, index, lost, stop) = (
        network_config.clone(),
        acquisition.index.clone(),
        acquisition.lost.clone(),
        stop.clone(),
    );
    let handle = tasks.spawn(async move {
        let alone = hint(&config, index.as_ref(), &lost, &stop).await;
        Done::SharedMember(Attempt::Ran(Ok(out)), checkpoint, alone)
    });
    running.insert(handle.id(), Running::one(i));
    slot.phase = Phase::Running;
}

/// Ends an acquisition whose lease was lost: the slot asks for the lease
/// again after `standby`, and the next acquisition starts with no backoff.
fn lost_lease(projection: &Projection, slot: &mut Slot, now: Instant, standby: Duration) {
    if let Some(a) = slot.lose_lease(now + standby) {
        tracing::warn!(lease = %projection.lease, acquisition = a.number, "marketplace chain index: lease lost; standing by");
    }
    slot.line = "lease lost; standing by".into();
}

fn progress_line(network_config: &NetworkConfig, slots: &[Slot]) -> String {
    network_config
        .projections
        .iter()
        .zip(slots)
        .map(|(p, s)| format!("{}: {}", p.lease, s.line))
        .collect::<Vec<_>>()
        .join("; ")
}

/// Records a task that ended and sets its slots' next step. While
/// `stopping`, a lease just taken is let go at once and no close starts. It
/// runs none of the projection's code: a projection whose state was cut
/// short gets a fresh index.
#[allow(
    clippy::too_many_arguments,
    reason = "the network configuration, the task and the mode"
)]
async fn settle(
    ctx: &JobContext,
    network_config: &Arc<NetworkConfig>,
    cfgs: &[PeriodicCfg],
    slots: &mut [Slot],
    tasks: &mut JoinSet<Done>,
    running: &mut HashMap<tokio::task::Id, Running>,
    done: Result<(tokio::task::Id, Done), tokio::task::JoinError>,
    leases: &Option<Arc<dyn TakeLease>>,
    stopping: bool,
) {
    let (
        Running {
            members,
            sent,
            started,
        },
        done,
    ) = match done {
        Ok((id, done)) => match running.remove(&id) {
            Some(task) => (task, done),
            None => return,
        },
        Err(err) => match running.remove(&err.id()) {
            Some(task) => (task, Done::Crashed(err.to_string())),
            None => return,
        },
    };
    let requests = sent
        .as_ref()
        .map_or(0, |s| s.load(std::sync::atomic::Ordering::SeqCst));
    let now = Instant::now();
    match done {
        Done::Grouped(ends) => {
            summarize(network_config, &members, &ends, requests);
            for &j in &members {
                slots[j].phase = Phase::Idle;
            }
            // Companions use one network and endpoint. Only closes of
            // this walk may share a fresh post-fold read.
            let closing = |end: &MemberEnd| matches!(end, MemberEnd::Walked { close: Some(_), .. });
            let count = ends.iter().filter(|(_, end)| closing(end)).count();
            let batch = (count > 1).then(|| {
                Arc::new(chain_walk::PostFoldBatch::new(
                    count,
                    network_config.post_fold_wait,
                ))
            });
            for (j, mut end) in ends {
                if let MemberEnd::Walked {
                    close: Some(close), ..
                } = &mut end
                {
                    close.batch = batch.clone();
                }
                settle_member(
                    ctx,
                    network_config,
                    cfgs,
                    slots,
                    j,
                    end,
                    started,
                    tasks,
                    running,
                    leases,
                    stopping,
                );
            }
        }
        Done::GroupInterrupted => {
            tracing::warn!(members = ?names(network_config, &members), requests, "marketplace chain index: a shared walk was cut short");
            for &j in &members {
                let projection = &network_config.projections[j];
                let slot = &mut slots[j];
                slot.phase = Phase::Idle;
                count_pass(slot, "interrupted");
                restart(slot, projection);
                slot.due = now;
                slot.line = "a shared walk was cut short".into();
                if slot
                    .acquisition
                    .as_ref()
                    .is_some_and(|a| a.lost.is_cancelled())
                {
                    lost_lease(
                        projection,
                        slot,
                        now,
                        standby_wait(leases, &projection.lease),
                    );
                }
            }
        }
        Done::Crashed(msg) if sent.is_some() => {
            tracing::error!(members = ?names(network_config, &members), requests, panic = %msg, "marketplace chain index: a shared walk panicked");
            for &j in &members {
                slots[j].phase = Phase::Idle;
                settle_member(
                    ctx,
                    network_config,
                    cfgs,
                    slots,
                    j,
                    MemberEnd::Failed {
                        error: anyhow::anyhow!("a shared walk panicked: {msg}"),
                        tainted: true,
                    },
                    started,
                    tasks,
                    running,
                    leases,
                    stopping,
                );
            }
        }
        done => {
            let i = members[0];
            settle_one(
                ctx,
                network_config,
                cfgs,
                &mut slots[i],
                i,
                done,
                started,
                leases,
                stopping,
            )
            .await;
        }
    }
}

fn names<'s>(network_config: &'s NetworkConfig, members: &[usize]) -> Vec<&'s str> {
    members
        .iter()
        .map(|&j| network_config.projections[j].lease.as_str())
        .collect()
}

/// One summary of a shared walk: its members, the requests it attempted and
/// how each member's part ended.
fn summarize(
    network_config: &NetworkConfig,
    members: &[usize],
    ends: &[(usize, MemberEnd)],
    requests: usize,
) {
    let outcomes: Vec<String> = ends
        .iter()
        .map(|(j, end)| {
            let what = match end {
                MemberEnd::Walked { close: Some(_), .. } => "reached the target",
                MemberEnd::Walked { close: None, .. } => "paused at its budget",
                MemberEnd::Waiting(_) => "waiting",
                MemberEnd::Ended(_) => "ended in its opening",
                MemberEnd::Failed { .. } => "failed",
                MemberEnd::Regroup { .. } => "regrouping",
                MemberEnd::Fallback { .. } => "a shared read failed",
            };
            format!("{}: {what}", network_config.projections[*j].lease)
        })
        .collect();
    tracing::info!(members = ?names(network_config, members), requests, outcomes = ?outcomes, "marketplace chain index: a shared walk");
}

/// Counts the end of a projection's pass under its `result`. A member of a
/// shared walk that goes on to its close or its hint ends there.
fn count_pass(slot: &Slot, result: &'static str) {
    if let Some(a) = &slot.acquisition {
        chain_walk::PASSES
            .handle([a.index.indexer(), a.index.net().db_name(), result])
            .increment(1);
    }
}

/// The result of a pass that ended without an error.
fn pass_result(o: &PassOutcome) -> &'static str {
    if o.published {
        "published"
    } else if o.paused {
        "paused"
    } else {
        "unpublished"
    }
}

fn idle_publication(o: &PassOutcome) -> bool {
    o.stable_tip
        && o.published
        && o.folded
        && !o.paused
        && !o.rebuilt
        && o.quarantined.is_none()
        && o.reorg_rewound_to.is_none()
        && o.indexed_to.checked_add(1) == Some(o.from_block)
}

/// Records the end of slot `i`'s lease request, attempt or close.
#[allow(
    clippy::too_many_arguments,
    reason = "the network configuration, the task and the mode"
)]
async fn settle_one(
    ctx: &JobContext,
    network_config: &NetworkConfig,
    cfgs: &[PeriodicCfg],
    slot: &mut Slot,
    i: usize,
    done: Done,
    started: Instant,
    leases: &Option<Arc<dyn TakeLease>>,
    stopping: bool,
) {
    let projection = &network_config.projections[i];
    let cfg = &cfgs[i];
    let now = Instant::now();
    let standby = standby_wait(leases, &projection.lease);
    // A crashed lease request fails like one, and is asked again after the
    // standby wait; a crashed attempt is one that panicked.
    let requesting = slot.phase == Phase::Requesting;
    slot.phase = Phase::Idle;
    if let (Done::Crashed(msg), true) = (&done, requesting) {
        ctx.error(format!("{}: lease request: {msg}", projection.lease));
        tracing::error!(lease = %projection.lease, error = %msg, "marketplace chain index: a lease request failed");
        slot.due = now + standby;
        slot.line = "standby: the lease request failed".into();
        slot.stood_by = true;
        return;
    }
    let shared = matches!(done, Done::SharedMember(..));
    let (outcome, checkpoint, alone) = match done {
        Done::Requested(Ok(Some(guard))) => {
            if stopping {
                guard.release().await;
                return;
            }
            let acquisition = Acquisition::new(projection, Some(guard));
            tracing::info!(lease = %projection.lease, acquisition = acquisition.number, "marketplace chain index: lease taken");
            slot.acquisition = Some(acquisition);
            slot.due = now + cfg.first_delay(&projection.lease);
            slot.line = "lease taken; waiting for the first pass".into();
            slot.stood_by = false;
            return;
        }
        Done::Requested(Ok(None)) => {
            slot.due = now + standby;
            slot.line = "standby: another process holds the lease".into();
            slot.stood_by = true;
            return;
        }
        Done::Requested(Err(err)) => {
            ctx.error(format!("{}: lease: {err}", projection.lease));
            slot.due = now + standby;
            slot.line = "standby: the lease connection is unavailable".into();
            slot.stood_by = true;
            return;
        }
        Done::Attempted(outcome, checkpoint, alone)
        | Done::SharedMember(outcome, checkpoint, alone) => (outcome, checkpoint, alone),
        Done::Crashed(msg) => (Attempt::Panicked(msg), None, false),
        Done::Grouped(_) | Done::GroupInterrupted => return,
    };
    slot.after_alone(alone);
    count_pass(
        slot,
        match &outcome {
            Attempt::Ran(Ok(o)) => pass_result(o),
            Attempt::Waiting(_) => "waiting",
            Attempt::Ran(Err(err)) if chain_walk::admission_fence_held(err) => "waiting",
            Attempt::Ran(Err(_)) | Attempt::Panicked(_) => "failed",
            Attempt::Interrupted => "interrupted",
        },
    );
    // A close of a shared walk goes back to its group after a hold.
    let together = shared
        && matches!(&outcome, Attempt::Ran(Err(err)) if !chain_walk::admission_fence_held(err))
        && retry_after_hold(network_config, i, slot, checkpoint.clone(), started, now);
    let Some(acquisition) = slot.acquisition.as_mut() else {
        return;
    };
    let number = acquisition.number;
    if !matches!(&outcome, Attempt::Ran(Ok(_))) {
        slot.cadence = schedule::IdleCadence::default();
    }
    match outcome {
        Attempt::Ran(Ok(o)) => {
            ctx.pass_done();
            acquisition.failures = 0;
            let idle = acquisition
                .index
                .idle_delay_cap()
                .filter(|_| {
                    network_config.settings.idle_backoff
                        && !shared
                        && !alone
                        && idle_publication(&o)
                })
                .map(|cap| (o.head, cap));
            slot.due = now + slot.cadence.next_delay(cfg.interval, idle);
            slot.invitable = o.folded && !o.paused && o.quarantined.is_none();
            slot.checkpoint = checkpoint;
            slot.succeeded();
            slot.line = o.summary();
            tracing::info!(lease = %projection.lease, acquisition = number, summary = %slot.line, "marketplace chain index pass");
        }
        Attempt::Waiting(why) => {
            ctx.pass_done();
            acquisition.failures = 0;
            slot.due = now + cfg.interval;
            slot.invitable = false;
            slot.line = why;
        }
        Attempt::Ran(Err(err)) if chain_walk::admission_fence_held(&err) => {
            ctx.pass_done();
            slot.due = now + cfg.interval;
            slot.forget_checkpoint();
            slot.line = "a sales admission fence was held; the next pass retries".into();
            tracing::info!(lease = %projection.lease, acquisition = number, error = %format!("{err:#}"), "marketplace chain index pass met a held sales admission fence; the next pass retries");
        }
        Attempt::Ran(Err(err)) if together => {
            ctx.pass_done();
            tracing::warn!(lease = %projection.lease, acquisition = number, error = %format!("{err:#}"), "marketplace chain index pass failed with its endpoint; its group walks again");
            ctx.error(format!("{}: {err:#}", projection.lease));
        }
        Attempt::Ran(Err(err)) => {
            ctx.pass_done();
            acquisition.failures += 1;
            let wait = cfg.wait_after_failure(acquisition.failures);
            slot.due = now + wait;
            slot.forget_checkpoint();
            slot.line = format!("failed; next in {} s", wait.as_secs());
            tracing::warn!(lease = %projection.lease, acquisition = number, error = %format!("{err:#}"), wait_ms = super::casts::millis(wait), "marketplace chain index pass failed");
            ctx.error(format!("{}: {err:#}", projection.lease));
        }
        Attempt::Panicked(msg) => {
            ctx.pass_done();
            acquisition.failures += 1;
            let wait = cfg.wait_after_failure(acquisition.failures);
            slot.due = now + wait;
            // A fresh index for the retry; the old one's state may be poisoned.
            restart(slot, projection);
            slot.line = format!("panicked; next in {} s", wait.as_secs());
            tracing::error!(lease = %projection.lease, acquisition = number, panic = %msg, "marketplace chain index pass panicked");
            ctx.error(format!("{}: panic: {msg}", projection.lease));
        }
        Attempt::Interrupted => {
            restart(slot, projection);
        }
    }
    if slot
        .acquisition
        .as_ref()
        .is_some_and(|a| a.lost.is_cancelled())
    {
        lost_lease(projection, slot, now, standby);
    }
}

/// Records how member `j` of a shared walk ended, starting its close when it
/// reached the target.
#[allow(
    clippy::too_many_arguments,
    reason = "the network configuration, the member and the mode"
)]
fn settle_member(
    ctx: &JobContext,
    network_config: &Arc<NetworkConfig>,
    cfgs: &[PeriodicCfg],
    slots: &mut [Slot],
    j: usize,
    end: MemberEnd,
    started: Instant,
    tasks: &mut JoinSet<Done>,
    running: &mut HashMap<tokio::task::Id, Running>,
    leases: &Option<Arc<dyn TakeLease>>,
    stopping: bool,
) {
    let projection = &network_config.projections[j];
    let cfg = &cfgs[j];
    let now = Instant::now();
    let slot = &mut slots[j];
    slot.phase = Phase::Idle;
    if slot.acquisition.is_none() {
        return;
    }
    if !matches!(&end, MemberEnd::Walked { close: Some(_), .. }) {
        slot.cadence = schedule::IdleCadence::default();
    }
    match end {
        MemberEnd::Walked {
            out,
            checkpoint,
            close: Some(fold_since),
            ..
        } if !stopping => {
            slot.checkpoint = checkpoint;
            dispatch_close(
                ctx,
                network_config,
                j,
                slot,
                out,
                fold_since,
                tasks,
                running,
            );
            return;
        }
        MemberEnd::Walked {
            out,
            checkpoint,
            close: None,
        } if !stopping => {
            slot.checkpoint = checkpoint.clone();
            dispatch_hint(
                &ctx.cancel,
                network_config,
                j,
                slot,
                out,
                checkpoint,
                tasks,
                running,
            );
            return;
        }
        MemberEnd::Walked {
            out, checkpoint, ..
        } => {
            count_pass(slot, "interrupted");
            ctx.pass_done();
            if let Some(a) = slot.acquisition.as_mut() {
                a.failures = 0;
            }
            slot.due = now + cfg.interval;
            slot.checkpoint = checkpoint;
            slot.invitable = false;
            slot.line = out.summary();
        }
        MemberEnd::Waiting(why) => {
            count_pass(slot, "waiting");
            ctx.pass_done();
            if let Some(a) = slot.acquisition.as_mut() {
                a.failures = 0;
            }
            slot.due = now + cfg.interval;
            slot.invitable = false;
            slot.line = why;
        }
        MemberEnd::Ended(out) => {
            count_pass(slot, pass_result(&out));
            ctx.pass_done();
            slot.succeeded();
            if let Some(a) = slot.acquisition.as_mut() {
                a.failures = 0;
            }
            slot.due = now + cfg.interval;
            slot.forget_checkpoint();
            slot.line = out.summary();
        }
        MemberEnd::Failed { error, tainted } if chain_walk::admission_fence_held(&error) => {
            count_pass(slot, "waiting");
            ctx.pass_done();
            if tainted {
                restart(slot, projection);
            }
            slot.due = now + cfg.interval;
            slot.forget_checkpoint();
            slot.line =
                "a sales admission fence was held in a shared walk; the next pass retries".into();
            tracing::info!(lease = %projection.lease, error = %format!("{error:#}"), tainted, "marketplace chain index: a shared walk's member met a held sales admission fence; the next pass retries");
        }
        MemberEnd::Failed { error, tainted } => {
            count_pass(slot, "failed");
            ctx.pass_done();
            let at = slot.checkpoint.clone();
            if tainted || !retry_after_hold(network_config, j, slot, at, started, now) {
                let failures = slot.acquisition.as_mut().map_or(1, |a| {
                    a.failures += 1;
                    a.failures
                });
                let wait = cfg.wait_after_failure(failures);
                slot.due = now + wait;
                if tainted {
                    restart(slot, projection);
                }
                slot.forget_checkpoint();
                slot.line = format!("failed in a shared walk; next in {} s", wait.as_secs());
            }
            tracing::warn!(lease = %projection.lease, error = %format!("{error:#}"), tainted, "marketplace chain index: a shared walk's member failed");
            ctx.error(format!("{}: {error:#}", projection.lease));
        }
        MemberEnd::Regroup { checkpoint, solo } => {
            count_pass(slot, "regrouped");
            regroup(slot, checkpoint, solo, now);
        }
        MemberEnd::Fallback { budget, checkpoint } => {
            if retry_after_hold(network_config, j, slot, Some(checkpoint), started, now) {
                count_pass(slot, "regrouped");
            } else {
                count_pass(slot, "fell_back");
                fall_back(slot, budget, now);
            }
        }
    }
    if slot
        .acquisition
        .as_ref()
        .is_some_and(|a| a.lost.is_cancelled())
    {
        lost_lease(
            projection,
            slot,
            now,
            standby_wait(leases, &projection.lease),
        );
    }
}

/// A member out of step with its walk: it keeps where its cursor really
/// stands (read again), and walks next, alone when `solo`.
fn regroup(slot: &mut Slot, checkpoint: Option<Checkpoint>, solo: bool, now: Instant) {
    slot.regroup(checkpoint, solo, now);
    slot.line = if solo {
        "walking alone next".into()
    } else {
        "regrouping".into()
    };
}

/// A member whose shared read failed: it walks next, alone, with what it had
/// left; the walk after that is alone too, on a whole budget.
fn fall_back(slot: &mut Slot, budget: Budget, now: Instant) {
    slot.fall_back(budget, now);
    slot.line = "a shared read failed; walking alone".into();
}

/// One attempt of projection `i` alone: its gate, then a whole job pass on
/// `budget`, then where its cursor stands. It ends at once when `lost` or
/// `stop` fires, wherever it is waiting.
#[allow(
    clippy::too_many_arguments,
    reason = "the acquisition's parts, the budget, the tokens and the job's trace"
)]
async fn attempt(
    network_config: Arc<NetworkConfig>,
    i: usize,
    index: Arc<dyn ChainIndex>,
    holdings: Arc<Holdings>,
    lease: Option<crate::jobs::LeaseControl>,
    budget: Budget,
    lost: CancellationToken,
    stop: CancellationToken,
    ctx: JobContext,
) -> Done {
    let walk = async {
        let projection = &network_config.projections[i];
        if let Some(gate) = &projection.gate {
            // Bound admission only. A stuck gate must leave its slot free
            // to retry, including when a shared walk falls back to solo.
            match admission::solo(network_config.member_deadline, gate()).await {
                Ok(Some(why)) => return (Attempt::Waiting(why), None, false),
                Ok(None) => {}
                Err(err) => return (Attempt::Ran(Err(err)), None, false),
            }
        }
        let recorder = crate::chain_index::observation::Recorder::new(&network_config.pool);
        let cost = RpcCost::new(index.indexer(), index.net().db_name(), "solo");
        let source = Shadowed::new(
            AdmittedPortal::new(
                chain_walk::RpcSource::new(
                    crate::chain_index::rpc::Rpc::at(&network_config.http, &projection.url)
                        .with_cooldowns(&network_config.cooldowns)
                        .with_timestamp_flights(network_config.timestamp_flights.as_ref())
                        .with_cost(&cost),
                )
                .recording(&recorder),
                network_config.portal.as_deref(),
            ),
            network_config.shadow.as_deref(),
        );
        let progress = |m: String| ctx.progress(format!("{}: {m}", projection.lease));
        let outcome = chain_walk::job_pass_with(
            &network_config.pool,
            &source,
            index.as_ref(),
            &network_config.settings,
            &holdings,
            lease.as_ref(),
            budget,
            // The select below owns the interruption: it drops this pass at
            // once on a stop or a lost lease.
            None,
            &progress,
        )
        .await;
        let (checkpoint, alone) = match &outcome {
            Ok(_) => (
                chain_walk::cursor(&network_config.pool, index.indexer(), index.net())
                    .await
                    .ok()
                    .flatten()
                    .and_then(|c| Checkpoint::of(&c)),
                chain_group::walks_alone(
                    &network_config.pool,
                    index.as_ref(),
                    network_config.member_deadline,
                )
                .await,
            ),
            Err(_) => (None, false),
        };
        (Attempt::Ran(outcome), checkpoint, alone)
    };
    let walk = std::panic::AssertUnwindSafe(walk).catch_unwind();
    let (attempt, checkpoint, alone) = tokio::select! {
        biased;
        _ = lost.cancelled() => (Attempt::Interrupted, None, false),
        _ = stop.cancelled() => (Attempt::Interrupted, None, false),
        outcome = walk => outcome.unwrap_or_else(|panic| (Attempt::Panicked(panic_message(panic.as_ref())), None, false)),
    };
    Done::Attempted(attempt, checkpoint, alone)
}

pub(crate) fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    if let Some(s) = payload.downcast_ref::<&'static str>() {
        (*s).to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "non-string panic payload".to_string()
    }
}

/// Per gate, retain at most one bounded publication. Dropping the gate
/// cancels it. The chain group never awaits the publication.
#[derive(Default)]
struct RepairPublication {
    next: Option<Instant>,
    task: JoinSet<()>,
}

impl RepairPublication {
    fn schedule(&mut self, mainnet: bool, work: impl Future<Output = ()> + Send + 'static) {
        if !mainnet {
            return;
        }
        if let Some(Err(error)) = self.task.try_join_next() {
            tracing::warn!(%error, "curation repair publication task failed");
        }
        let now = Instant::now();
        if !self.task.is_empty() || self.next.is_some_and(|due| now < due) {
            return;
        }
        self.next = Some(now + Duration::from_secs(30));
        self.task.spawn(work);
    }
}

/// The projections `state` enables on `net`, each with its endpoint, as the
/// switches and endpoints configure them; `rentals` is the rentals index's
/// switch (`None`: on for each configured Ethereum endpoint).
pub fn projections(
    state: &Arc<MarketplaceState>,
    net: ChainNet,
    rentals: Option<bool>,
) -> Vec<Projection> {
    let mut out = Vec::new();
    visit_projections(state, net, rentals, |registration| {
        if let Some(projection) = registration.bind(|job| lease_name(job, net)) {
            out.push(projection);
        }
    });
    out
}

/// Includes explicitly enabled projections even when their RPC is missing.
/// The committee index is the exception: it is on by default, so a node that
/// never asked for it and has no Polygon endpoint expects no cursor from it
/// (the startup line still names the endpoint it would need).
pub fn expected_cursors(
    state: &Arc<MarketplaceState>,
    net: ChainNet,
    rentals: Option<bool>,
) -> Vec<(Arc<dyn ChainIndex>, Option<String>)> {
    let mut out = Vec::new();
    visit_projections(state, net, rentals, |registration| {
        out.push(registration.expected());
    });
    out
}

fn visit_projections(
    state: &Arc<MarketplaceState>,
    net: ChainNet,
    rentals: Option<bool>,
    mut visit: impl FnMut(registration::Registration),
) {
    let settings = &state.settings.market.indexes;
    let market_cfg = || {
        PeriodicCfg::every(settings.interval)
            .with_jitter(Duration::from_secs(1))
            .with_error_backoff(Duration::from_secs(30))
    };
    let chain_id = settings.chain_id(net);
    let mainnet = settings.serves_mainnet(net);
    if settings.nft_enabled {
        let gate: Gate = {
            let state = state.clone();
            Arc::new(move || {
                let state = state.clone();
                async move {
                    Ok(super::nft_index::catalogue_wait(&state.pool, net, chain_id)
                        .await?
                        .map(|why| format!("nft {}: {why}", net.db_name())))
                }
                .boxed()
            })
        };
        visit(registration::Registration {
            job: "nft-index",
            url: state.catalogue_rpc_url(net),
            make: Arc::new(move || {
                Arc::new(
                    super::nft_index::NftIndex::for_chain(net, chain_id)
                        .expect("validated NFT index chain")
                        .with_catalogue_gate(),
                )
            }),
            gate: Some(gate),
            cfg: market_cfg(),
        });
    }
    if settings.sales_enabled && net == ChainNet::Ethereum && mainnet {
        visit(registration::Registration {
            job: "sales-index",
            url: state.chain_rpc_url(net),
            make: Arc::new(|| Arc::new(super::ethereum_sales::EthereumSalesIndex)),
            gate: None,
            cfg: market_cfg(),
        });
    }
    if settings.sales_enabled
        && (net == ChainNet::Matic || chain_id == ChainNet::Ethereum.testnet_chain_id())
    {
        let index = super::sales_index::SalesIndex::for_chain(chain_id)
            .expect("validated sales index chain")
            .with_catalogue_gate();
        let url = state.catalogue_rpc_url(net);
        let gate: Gate = {
            let (state, url) = (state.clone(), url.clone().unwrap_or_default());
            let venues_checked = Arc::new(AtomicBool::new(false));
            Arc::new(move || {
                let (state, url, venues_checked) =
                    (state.clone(), url.clone(), venues_checked.clone());
                async move {
                    if !venues_checked.load(Ordering::SeqCst) {
                        let cost = RpcCost::new(chain_walk::INDEXER_SALES, net.db_name(), "gate");
                        let rpc = crate::chain_index::rpc::Rpc::at(&state.http, &url)
                            .with_cooldowns(&state.rpc_holds)
                            .with_cost(&cost);
                        super::sales_index::check_venues(&rpc, &state.pool, index).await?;
                        venues_checked.store(true, Ordering::SeqCst);
                    }
                    Ok(super::nft_index::catalogue_wait(&state.pool, net, chain_id)
                        .await?
                        .map(|why| format!("sales {}: {why}", net.db_name())))
                }
                .boxed()
            })
        };
        visit(registration::Registration {
            job: "sales-index",
            url,
            make: Arc::new(move || Arc::new(index)),
            gate: (net == ChainNet::Matic).then_some(gate),
            cfg: market_cfg(),
        });
    }
    if settings.trade_events_enabled {
        let chain_id = settings.chain_id(net);
        visit(registration::Registration {
            job: "trade-events-index",
            url: state.trade_events_rpc_url(net),
            make: Arc::new(move || {
                Arc::new(super::trade_events::TradeEventsIndex { net, chain_id })
            }),
            gate: None,
            cfg: market_cfg(),
        });
    }
    if settings.committee_enabled && net == ChainNet::Matic {
        let index = super::committee_index::CommitteeIndex::for_chain(chain_id)
            .expect("validated Polygon index chain");
        if let Some(url) = state.polygon_index_rpc_url() {
            visit(registration::Registration {
                job: "committee-index",
                url: Some(url),
                make: Arc::new(move || Arc::new(index)),
                gate: None,
                cfg: market_cfg(),
            });
        }
    }
    if settings.collections_enabled && net == ChainNet::Matic {
        let factories = super::collections_index::Factories::for_chain(chain_id)
            .expect("validated Polygon index chain");
        if super::curation_attestation::source_warning_due(
            settings.collections_owned.contains(&ChainNet::Matic),
            state.settings.matic_collections_subgraph_url.as_deref(),
        ) {
            static WARNED: std::sync::atomic::AtomicBool =
                std::sync::atomic::AtomicBool::new(false);
            if !WARNED.swap(true, std::sync::atomic::Ordering::SeqCst) {
                let pool = state.pool.clone();
                tokio::spawn(async move {
                    super::curation_attestation::warn_without_source(&pool).await
                });
            }
        }
        let url = state.polygon_index_rpc_url();
        let gate: Gate = {
            // Keep retry policy local to this registration and RPC endpoint.
            let single_first = Arc::new(AtomicBool::new(false));
            let publication = Arc::new(std::sync::Mutex::new(RepairPublication::default()));
            let (state, url) = (state.clone(), url.clone().unwrap_or_default());
            Arc::new(move || {
                let (state, url) = (state.clone(), url.clone());
                let publication = publication.clone();
                let single_first = single_first.clone();
                async move {
                    let pool = state.pool.clone();
                    publication
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .schedule(mainnet, async move {
                            if let Err(error) =
                                super::curation_attestation::publish_debt(&pool).await
                            {
                                tracing::warn!(%error, "curation repair projection refresh failed");
                            }
                        });
                    let cost = RpcCost::new(chain_walk::INDEXER_COLLECTIONS, net.db_name(), "gate");
                    let rpc = crate::chain_index::rpc::Rpc::at(&state.http, &url)
                        .with_cooldowns(&state.rpc_holds)
                        .with_cost(&cost);
                    let graph = state
                        .settings
                        .matic_collections_subgraph_url
                        .as_deref()
                        .map(|url| super::curation_attestation::Graph {
                            index: &state.index,
                            url,
                        });
                    super::collections_index::gate_with_retry(
                        factories,
                        &state.pool,
                        &rpc,
                        graph,
                        &single_first,
                    )
                    .await
                }
                .boxed()
            })
        };
        visit(registration::Registration {
            job: "collections-index",
            url: url.clone(),
            make: {
                let project = settings.collections_owned.contains(&ChainNet::Matic);
                let (http, holds) = (state.http.clone(), state.rpc_holds.clone());
                Arc::new(move || {
                    let index = super::collections_index::CollectionsIndex::on(factories, project);
                    Arc::new(match &url {
                        Some(url) => index.reading(http.clone(), url.clone(), holds.clone()),
                        None => index,
                    })
                })
            },
            gate: Some(gate),
            cfg: market_cfg(),
        });
    }
    if settings.collections_enabled && net == ChainNet::Ethereum && mainnet {
        // The closed collections-v1 set: a static filter, no gate.
        let project = settings.collections_owned.contains(&ChainNet::Ethereum);
        visit(registration::Registration {
            job: "collections-index",
            url: state.chain_rpc_url(net),
            make: Arc::new(move || {
                Arc::new(super::collections_v1::CollectionsV1Index::projecting(
                    project,
                ))
            }),
            gate: None,
            cfg: market_cfg(),
        });
    }
    if settings.third_party_registry_enabled && net == ChainNet::Matic {
        let index = super::third_party_registry::ThirdPartyRegistryIndex::for_chain(chain_id)
            .expect("validated Polygon index chain");
        visit(registration::Registration {
            job: "third-party-registry-index",
            url: state.polygon_index_rpc_url(),
            make: Arc::new(move || Arc::new(index)),
            gate: None,
            cfg: market_cfg(),
        });
    }
    if settings.mana_transfers_enabled && mainnet {
        visit(registration::Registration {
            job: "mana-transfers-index",
            url: state.chain_rpc_url(net),
            make: Arc::new(move || Arc::new(super::mana_transfers::ManaTransfersIndex { net })),
            gate: None,
            cfg: market_cfg(),
        });
    }
    if net == ChainNet::Ethereum && rentals != Some(false) {
        use crate::rentals::index::RentalsIndex;
        let mainnet_url = state.venue_rpc_url(1);
        if rentals.unwrap_or(mainnet_url.is_some()) {
            visit(registration::Registration {
                job: "rentals-index",
                url: mainnet_url,
                make: Arc::new(|| Arc::new(RentalsIndex::mainnet())),
                gate: None,
                // LAND owner pages require a fresh mainnet Rentals publication.
                cfg: market_cfg().with_jitter(Duration::from_secs(20)),
            });
        }
        // A Sepolia endpoint opts the worker into the separate testnet history.
        if let Some(url) = state.sepolia_rentals_rpc_url() {
            let fold_listings = settings.chain_id_ethereum == ChainNet::Ethereum.testnet_chain_id();
            visit(registration::Registration {
                job: "rentals-index-sepolia",
                url: Some(url),
                make: Arc::new(move || Arc::new(RentalsIndex::sepolia(fold_listings))),
                gate: None,
                cfg: if fold_listings {
                    market_cfg().with_jitter(Duration::from_secs(20))
                } else {
                    PeriodicCfg::every(settings.interval)
                        .with_jitter(Duration::from_secs(20))
                        .with_error_backoff(Duration::from_secs(1800))
                },
            });
        }
    }
}

/// Schedule accounting alongside listings. Register the matching category
/// cleanup in expiry dispatch. Both require the same enabled network and RPC.
fn register_sales(
    state: &Arc<MarketplaceState>,
    jobs: &Jobs,
    group: &mut crate::jobs::PeriodicGroup<'_>,
) {
    for net in ChainNet::ALL {
        if state.settings.market.indexes.sales_enabled
            && state.settings.market.indexes.serves_mainnet(net)
            && let Some(url) = state.chain_rpc_url(net)
        {
            super::sale_history::register_receipt_counter(net);
            let pool = state.pool.clone();
            super::category_jobs::register(jobs, pool, net);
            let state = state.clone();
            let cfg = PeriodicCfg::every(state.settings.market.indexes.interval)
                .with_error_backoff(Duration::from_secs(60));
            group.register(
                match net {
                    ChainNet::Ethereum => "sales-accounting-ethereum",
                    ChainNet::Matic => "sales-accounting-matic",
                },
                cfg,
                move |ctx| {
                    let (state, url) = (state.clone(), url.clone());
                    async move {
                        let cost = RpcCost::new(chain_walk::INDEXER_SALES, net.db_name(), "accounting");
                        let rpc = crate::chain_index::rpc::Rpc::at(&state.http, &url)
                            .with_cooldowns(&state.rpc_holds)
                            .with_cost(&cost);
                        ctx.interruptible(state.rpc_holds.ended(&url)).await?;
                        match super::sale_fold::scheduled_pass(&state.pool, &rpc, net, &ctx).await {
                            Err(error) if chain_walk::admission_fence_held(&error) => {
                                tracing::info!(network = net.db_name(), error = %format!("{error:#}"), "sales accounting met a held sales admission fence; the next pass retries");
                                Ok(())
                            }
                            out => out,
                        }
                    }
                },
            );
        }
    }
}

/// Each projection keeps its own lease, retry schedule and transaction.
pub(super) fn register_listings(group: &mut crate::jobs::PeriodicGroup<'_>, pool: PgPool) {
    super::trade_listing::register(group, pool.clone());
    super::land_listing::register(group, pool.clone());
    super::item_offer::register(group, pool);
}

/// Schedule listings and per-network sales accounting under `market-listings`.
/// The chain supervisors ingest blocks independently of accounting RPCs.
pub fn spawn_jobs(state: &Arc<MarketplaceState>, jobs: &Jobs, rentals: Option<bool>) {
    log_switches(state, rentals);
    // The open-trade listing legs the catalogue reads serve from (#2852):
    // one fleet-wide drain of the journal its triggers keep. The LAND
    // on-sale offers and the item offers it copies into are refreshed by
    // independent leases and transactions under one scheduler.
    jobs.spawn_leased_group("market-listings", |group| {
        register_listings(group, state.pool.clone());
        super::account_listing::register_build(state, group);
        register_sales(state, jobs, group);
    });
    for net in ChainNet::ALL {
        let projections = projections(state, net, rentals);
        if projections.is_empty() {
            continue;
        }
        tracing::info!(
            job = %job_name(net),
            leases = ?projections.iter().map(|p| p.lease.as_str()).collect::<Vec<_>>(),
            "marketplace chain index supervisor"
        );
        let portal = state.settings.market.portal.as_ref();
        let shadow = portal
            .filter(|p| p.mode == PortalMode::Shadow)
            .and_then(|p| spawn_shadow(jobs, p, net));
        let portal_source = portal.and_then(|p| match p.mode {
            PortalMode::Source { deadline } => build_portal_source(p, net, deadline),
            PortalMode::Shadow => None,
        });
        spawn(
            jobs,
            NetworkConfig {
                name: job_name(net),
                pool: state.pool.clone(),
                http: state.http.clone(),
                cooldowns: state.rpc_holds.clone(),
                timestamp_flights: state
                    .settings
                    .market
                    .indexes
                    .share_timestamps
                    .then(Default::default),
                settings: state.settings.market.indexes.clone(),
                projections,
                member_deadline: Duration::from_secs(60),
                post_fold_wait: POST_FOLD_WAIT,
                shadow,
                portal: portal_source,
            },
        );
    }
}

/// `net`'s portal as a source; `None` when its reader cannot be built
/// (startup already checked it).
fn build_portal_source(
    settings: &PortalSettings,
    net: ChainNet,
    deadline: Duration,
) -> Option<Arc<Admission>> {
    let reader = match settings.reader(net) {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(network = net.db_name(), error = %e, "chain logs portal off for this network");
            return None;
        }
    };
    tracing::info!(
        network = net.db_name(),
        dataset = reader.dataset(),
        deadline_secs = deadline.as_secs(),
        "chain logs portal: windows its coverage admits are read from the portal"
    );
    Some(Arc::new(Admission::new(reader, net.db_name(), deadline)))
}

/// `net`'s shadow worker, as a job of its own that ends with the process;
/// `None` when its reader cannot be built (startup already checked it).
fn spawn_shadow(jobs: &Jobs, settings: &PortalSettings, net: ChainNet) -> Option<Arc<Shadow>> {
    let reader = match settings.reader(net) {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(network = net.db_name(), error = %e, "chain logs shadow off for this network");
            return None;
        }
    };
    tracing::info!(
        network = net.db_name(),
        dataset = reader.dataset(),
        address_history = ?settings.history,
        "chain logs shadow: accepted windows are compared with a portal"
    );
    let (handle, worker) = shadow::channel(reader, net.db_name(), settings.history);
    jobs.spawn(
        format!("chain-logs-shadow-{}", net.db_name()),
        move |ctx| async move {
            worker.run(ctx.cancel.cancelled_owned()).await;
            Ok(())
        },
    );
    Some(handle)
}

/// What [`log_switches`] says of `MARKETPLACE_COLLECTIONS_INDEX_OWNS`.
#[derive(Debug, PartialEq, Eq)]
enum OwnershipNote {
    /// The index is off, so the networks listed take nothing on this
    /// process. A posture's default lists both networks even when a CLI
    /// flag turns the index off.
    Inert(String),
    /// The index is on and lists Ethereum, but this process runs no
    /// collections-v1 walk.
    UnwalkedEthereum,
}

/// The note on the ownership list, if any, for a process whose Ethereum
/// collections-v1 walk runs (`ethereum_walk`) or not.
fn ownership_note(
    settings: &super::chain_walk::IndexSettings,
    ethereum_walk: bool,
) -> Option<OwnershipNote> {
    if settings.collections_owned.is_empty() {
        return None;
    }
    if !settings.collections_enabled {
        let listed: Vec<&str> = settings
            .collections_owned
            .iter()
            .map(|net| net.db_name())
            .collect();
        return Some(OwnershipNote::Inert(listed.join(",")));
    }
    (settings.collections_owned.contains(&ChainNet::Ethereum) && !ethereum_walk)
        .then_some(OwnershipNote::UnwalkedEthereum)
}

/// Logs each index switch that is off, or on with no endpoint to read.
fn log_switches(state: &Arc<MarketplaceState>, rentals: Option<bool>) {
    let settings = &state.settings.market.indexes;
    let any_url =
        |f: &dyn Fn(ChainNet) -> Option<String>| ChainNet::ALL.into_iter().any(|n| f(n).is_some());
    for net in ChainNet::ALL {
        if settings.mana_transfers_enabled && !settings.serves_mainnet(net) {
            tracing::info!(
                network = net.db_name(),
                "mainnet-only MANA transfer walk is off for this catalogue"
            );
        }
    }
    if !settings.sales_enabled {
        tracing::info!(
            job = "sales-index",
            "marketplace chain index off: its routes answer the unavailable envelope"
        );
    } else {
        for net in ChainNet::ALL {
            if (net == ChainNet::Matic || settings.serves_mainnet(net))
                && state.catalogue_rpc_url(net).is_none()
            {
                tracing::warn!(
                    job = "sales-index",
                    network = net.db_name(),
                    "sales index enabled without an RPC endpoint for this network"
                );
            }
        }
    }
    for (enabled, job, has_url) in [
        (
            settings.nft_enabled,
            "nft-index",
            any_url(&|n| state.catalogue_rpc_url(n)),
        ),
        (
            settings.trade_events_enabled,
            "trade-events-index",
            any_url(&|n| state.trade_events_rpc_url(n)),
        ),
        (
            settings.mana_transfers_enabled,
            "mana-transfers-index",
            any_url(&|n| state.chain_rpc_url(n)),
        ),
    ] {
        if !enabled {
            tracing::info!(
                job,
                "marketplace chain index off: its routes answer the unavailable envelope"
            );
        } else if !has_url {
            tracing::warn!(
                job,
                "marketplace chain index enabled but no JSON-RPC endpoint is configured for its chain: it stays off"
            );
        }
    }
    if !settings.committee_enabled {
        tracing::info!(
            job = "committee-index",
            "committee index off: every builder committee decision answers 503 unless some node publishes the index on this database"
        );
    } else if state.polygon_index_rpc_url().is_none() {
        tracing::warn!(
            job = "committee-index",
            chain_id = settings.chain_id(ChainNet::Matic),
            "committee index enabled but no Polygon JSON-RPC endpoint is configured for its chain (TRADE_RPC_URLS, or RPC_ENDPOINT_POLYGON on the chain ETH_NETWORK pairs): it stays off"
        );
    }
    if settings.collections_enabled && state.polygon_index_rpc_url().is_none() {
        tracing::warn!(
            job = "collections-index",
            chain_id = settings.chain_id(ChainNet::Matic),
            "collections index enabled but no Polygon JSON-RPC endpoint is configured for its chain (TRADE_RPC_URLS, or RPC_ENDPOINT_POLYGON on the chain ETH_NETWORK pairs): it stays off"
        );
    }
    let ethereum_walk = settings.serves_mainnet(ChainNet::Ethereum)
        && state.chain_rpc_url(ChainNet::Ethereum).is_some();
    if settings.collections_enabled && settings.serves_mainnet(ChainNet::Ethereum) && !ethereum_walk
    {
        tracing::warn!(
            job = "collections-index",
            "collections index enabled but no Ethereum JSON-RPC endpoint is configured (TRADE_RPC_URLS 1=, else ETH_RPC_URL): the collections-v1 walk stays off"
        );
    }
    match ownership_note(settings, ethereum_walk) {
        Some(OwnershipNote::Inert(listed)) => tracing::info!(
            job = "collections-index",
            "collections index off: MARKETPLACE_COLLECTIONS_INDEX_OWNS={listed} takes nothing on this process, and a network the database already gives the index stays the index's until a hand-back"
        ),
        Some(OwnershipNote::UnwalkedEthereum) => tracing::warn!(
            job = "collections-index",
            "MARKETPLACE_COLLECTIONS_INDEX_OWNS lists ethereum, but this process runs no collections-v1 walk (it needs Ethereum mainnet and an Ethereum JSON-RPC endpoint), so it walks and projects nothing on Ethereum"
        ),
        None => {}
    }
    if settings.third_party_registry_enabled && state.polygon_index_rpc_url().is_none() {
        tracing::warn!(
            job = "third-party-registry-index",
            chain_id = settings.chain_id(ChainNet::Matic),
            "third-party registry index enabled but no Polygon JSON-RPC endpoint is configured for its chain (TRADE_RPC_URLS, or RPC_ENDPOINT_POLYGON on the chain ETH_NETWORK pairs): it stays off"
        );
    }
    if rentals == Some(false) {
        tracing::info!(
            "rentals index off (SHOP_RENTALS_INDEX_ENABLED=false): on NFT walkers, owner pages that include LAND return 503 rentals-index while the Rentals publication is unavailable"
        );
    } else if state.venue_rpc_url(1).is_none() {
        let why = "no chain-1 JSON-RPC endpoint is configured (TRADE_RPC_URLS 1=, or ETH_RPC_URL on mainnet)";
        if rentals == Some(true) {
            tracing::warn!("rentals index enabled but {why}: it stays off");
        } else {
            tracing::info!("rentals index off: {why}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn only_mainnet_publishes_repairs_at_most_once_per_thirty_seconds() {
        let mut publication = RepairPublication::default();
        publication.schedule(false, async {});
        assert!(publication.task.is_empty());
        publication.schedule(true, async {});
        publication.task.join_next().await.unwrap().unwrap();
        tokio::time::advance(Duration::from_secs(29)).await;
        publication.schedule(true, async {});
        assert!(publication.task.is_empty());
        tokio::time::advance(Duration::from_secs(1)).await;
        publication.schedule(true, async {});
        assert_eq!(publication.task.len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn stalled_repair_is_single_flight_and_cancelled_with_the_gate() {
        let mut publication = RepairPublication::default();
        let (started, ready) = tokio::sync::oneshot::channel();
        let (cancelled, stopped) = tokio::sync::oneshot::channel::<()>();
        publication.schedule(true, async move {
            let _ = started.send(());
            std::future::pending::<()>().await;
            drop(cancelled);
        });
        ready.await.unwrap();
        tokio::time::advance(Duration::from_secs(30)).await;
        publication.schedule(true, async {});
        assert_eq!(publication.task.len(), 1);
        drop(publication);
        assert!(stopped.await.is_err());
    }

    /// A process with the index off says its ownership list takes nothing,
    /// whatever the list holds (a posture lists both networks when only a
    /// CLI flag turned the index off), and never warns about an Ethereum
    /// walk it was not asked to run. With the index on, an owned Ethereum
    /// without the walk is still warned about.
    #[test]
    fn the_ownership_note_follows_the_effective_index_switch() {
        let settings =
            |enabled: bool, owned: &[ChainNet]| super::super::chain_walk::IndexSettings {
                collections_enabled: enabled,
                collections_owned: owned.to_vec(),
                ..Default::default()
            };
        let both = [ChainNet::Matic, ChainNet::Ethereum];
        for ethereum_walk in [false, true] {
            assert_eq!(
                ownership_note(&settings(false, &both), ethereum_walk),
                Some(OwnershipNote::Inert("matic,ethereum".into()))
            );
            assert_eq!(ownership_note(&settings(false, &[]), ethereum_walk), None);
            assert_eq!(ownership_note(&settings(true, &[]), ethereum_walk), None);
            assert_eq!(
                ownership_note(&settings(true, &[ChainNet::Matic]), ethereum_walk),
                None
            );
        }
        assert_eq!(
            ownership_note(&settings(true, &both), false),
            Some(OwnershipNote::UnwalkedEthereum)
        );
        assert_eq!(ownership_note(&settings(true, &both), true), None);
    }

    #[test]
    fn the_portal_settings_are_read_as_the_environment_spells_them() {
        let parse = |source: &str, origin: Option<&str>, deadline: u64| {
            PortalSettings::parse(
                source,
                origin,
                "ethereum-mainnet",
                "polygon-mainnet",
                None,
                1.0,
                false,
                deadline,
            )
        };
        let portal = Some("https://portal.example");
        assert!(
            parse("rpc", portal, 0).unwrap().is_none(),
            "rpc reads nothing"
        );
        assert_eq!(
            parse("portal", portal, 20).unwrap().unwrap().mode,
            PortalMode::Source {
                deadline: Duration::from_secs(20)
            }
        );
        for deadline in [0, 601] {
            assert!(parse("portal", portal, deadline).is_err(), "{deadline}");
        }
        // The deadline is only the portal mode's.
        assert_eq!(
            parse("shadow", portal, 0).unwrap().unwrap().mode,
            PortalMode::Shadow
        );
        assert!(parse("portal", None, 20).is_err(), "portal needs a URL");
        assert!(parse("lake", portal, 20).is_err());
    }

    #[test]
    fn idle_polling_needs_a_published_unchanged_checkpoint() {
        let pass = PassOutcome {
            stable_tip: true,
            published: true,
            folded: true,
            indexed_to: 99,
            from_block: 100,
            ..Default::default()
        };
        assert!(idle_publication(&pass));
        for active in [
            PassOutcome {
                indexed_to: 100,
                ..pass.clone()
            },
            PassOutcome {
                reorg_rewound_to: Some(98),
                ..pass.clone()
            },
            PassOutcome {
                paused: true,
                ..pass.clone()
            },
            PassOutcome {
                published: false,
                ..pass.clone()
            },
            PassOutcome {
                rebuilt: true,
                ..pass.clone()
            },
            PassOutcome {
                stable_tip: false,
                ..pass.clone()
            },
            PassOutcome {
                folded: false,
                ..pass.clone()
            },
            PassOutcome {
                quarantined: Some("wrong chain".into()),
                ..pass.clone()
            },
        ] {
            assert!(!idle_publication(&active));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn only_independent_idle_committee_passes_can_delay_the_next_poll() {
        let jobs = Jobs::new();
        let (tx, rx) = tokio::sync::oneshot::channel();
        jobs.spawn("idle-cadence", move |ctx| async move {
            let mut delays = Vec::new();
            for (enabled, shared, alone, registry) in [
                (true, false, false, false),
                (false, false, false, false),
                (true, true, false, false),
                (true, false, true, false),
                (true, false, false, true),
            ] {
                let mut job = projection("test", "http://rpc");
                job.cfg = PeriodicCfg::every(Duration::from_secs(5));
                job.make = if registry {
                    Arc::new(|| Arc::new(crate::market::third_party_registry::POLYGON))
                } else {
                    Arc::new(|| Arc::new(crate::market::committee_index::POLYGON))
                };
                let mut config = network_config(vec![job]);
                config.settings.idle_backoff = enabled;
                let config = Arc::new(config);
                let job = &config.projections[0];
                let mut slot = slot(job, Some(checkpoint(99)), Instant::now());
                let idle_outcome = || PassOutcome {
                    stable_tip: true,
                    published: true,
                    folded: true,
                    indexed_to: 99,
                    from_block: 100,
                    head: 101,
                    ..Default::default()
                };
                let idle = || Attempt::Ran(Ok(idle_outcome()));
                let poll = async |slot: &mut Slot, done: Done| {
                    slot.phase = Phase::Running;
                    let now = Instant::now();
                    settle_one(
                        &ctx,
                        &config,
                        std::slice::from_ref(&job.cfg),
                        slot,
                        0,
                        done,
                        now,
                        &None,
                        false,
                    )
                    .await;
                    let delay = slot.due - now;
                    tokio::time::sleep_until(slot.due).await;
                    delay.as_secs()
                };
                let finish = if shared {
                    Done::SharedMember
                } else {
                    Done::Attempted
                };
                let mut series = Vec::new();
                for _ in 0..4 {
                    series.push(poll(&mut slot, finish(idle(), Some(checkpoint(99)), alone)).await);
                }
                if enabled && !shared && !alone && !registry {
                    // Start each interruption at the cap. Check the next idle passes
                    // too: the interruption alone can set due without clearing cadence.
                    // Real hints are paused today. Dispatch an otherwise idle
                    // outcome so only shared scheduling prevents backoff.
                    let out = idle_outcome();
                    assert!(idle_publication(&out));
                    let mut tasks = JoinSet::new();
                    dispatch_hint(
                        &CancellationToken::new(),
                        &config,
                        0,
                        &mut slot,
                        out,
                        Some(checkpoint(99)),
                        &mut tasks,
                        &mut HashMap::new(),
                    );
                    let hint = tasks.join_next().await.unwrap().unwrap();
                    assert!(matches!(hint, Done::SharedMember(_, _, false)));
                    for interruption in [
                        hint,
                        Done::Attempted(
                            Attempt::Ran(Err(anyhow::anyhow!("RPC failed"))),
                            None,
                            false,
                        ),
                        Done::Attempted(Attempt::Waiting("gate".into()), None, false),
                        Done::SharedMember(idle(), Some(checkpoint(99)), false),
                    ] {
                        assert_eq!(poll(&mut slot, interruption).await, 5);
                        for expected in [5, 5, 10, 15] {
                            assert_eq!(
                                poll(
                                    &mut slot,
                                    Done::Attempted(idle(), Some(checkpoint(99)), false)
                                )
                                .await,
                                expected
                            );
                        }
                    }
                }
                delays.push(series);
            }
            let _ = tx.send(delays);
            Ok(())
        });
        let delays = rx.await.unwrap();
        assert_eq!(delays[0], [5, 5, 10, 15]);
        for series in &delays[1..] {
            assert_eq!(series, &[5, 5, 5, 5]);
        }
    }

    fn checkpoint(block: i64) -> Checkpoint {
        Checkpoint {
            block,
            hash: format!("0x{block:064x}"),
            full_history: true,
        }
    }

    fn projection(lease: &str, url: &str) -> Projection {
        Projection {
            lease: lease.into(),
            url: url.into(),
            cfg: PeriodicCfg::every(Duration::from_secs(1)),
            make: Arc::new(|| {
                Arc::new(super::super::mana_transfers::ManaTransfersIndex {
                    net: ChainNet::Matic,
                }) as Arc<dyn ChainIndex>
            }),
            gate: None,
        }
    }

    fn slot(projection: &Projection, at: Option<Checkpoint>, due: Instant) -> Slot {
        let mut slot = Slot::new(due);
        slot.acquisition = Some(Acquisition::new(projection, None));
        slot.checkpoint = at;
        slot
    }

    fn network_config(projections: Vec<Projection>) -> NetworkConfig {
        NetworkConfig {
            name: "chain-walk-matic".into(),
            pool: sqlx::postgres::PgPoolOptions::new()
                .connect_lazy("postgres://localhost/unused")
                .unwrap(),
            http: crate::http::Outbound::for_tests(),
            cooldowns: Default::default(),
            timestamp_flights: None,
            settings: IndexSettings::default(),
            projections,
            member_deadline: Duration::from_secs(60),
            post_fold_wait: POST_FOLD_WAIT,
            shadow: None,
            portal: None,
        }
    }

    #[tokio::test(start_paused = true)]
    async fn attempt_bounds_a_stalled_solo_gate_at_sixty_seconds() {
        let jobs = Jobs::new();
        let (tx, rx) = tokio::sync::oneshot::channel();
        jobs.spawn("solo-timeouts", move |ctx| async move {
            let mut job = projection("stalled", "http://unused");
            job.gate = Some(Arc::new(|| Box::pin(std::future::pending())));
            let acquisition = Acquisition::new(&job, None);
            let config = Arc::new(network_config(vec![job]));
            let start = Instant::now();
            let done = attempt(
                config,
                0,
                acquisition.index,
                acquisition.holdings,
                None,
                Budget::fresh(1),
                acquisition.lost,
                ctx.cancel.clone(),
                ctx.clone(),
            )
            .await;
            let Done::Attempted(Attempt::Ran(Err(error)), None, false) = done else {
                panic!("a stalled gate must fail before the walk");
            };
            assert!(error.to_string().contains("no progress"), "{error:#}");
            assert_eq!(start.elapsed(), Duration::from_secs(60));
            let _ = tx.send(());
            Ok(())
        });
        rx.await.unwrap();
    }

    #[tokio::test]
    async fn a_failed_endpoint_delays_its_fallbacks_without_consuming_their_budget() {
        let url = unavailable_endpoint().await;
        let config = network_config(vec![
            projection("a", &url),
            projection("b", &url),
            projection("c", "https://other.invalid/"),
        ]);
        let rpc =
            crate::chain_index::rpc::Rpc::at(&config.http, &url).with_cooldowns(&config.cooldowns);
        assert!(rpc.head_block().await.is_err());
        let until = config.cooldowns.until(&url).unwrap();
        let now = Instant::now();
        let budget = Budget::strict(3, 0);
        for (i, p) in config.projections.iter().enumerate() {
            let mut s = slot(p, Some(checkpoint(50)), now);
            fall_back(&mut s, budget, now);
            assert_eq!(defer_for_rpc(&config, i, &mut s), i < 2);
            assert!(s.must_walk_alone());
            assert_eq!(s.begin_attempt(|| panic!("lost carried budget")), budget);
            if i < 2 {
                assert!(s.due >= until && s.due <= until + Duration::from_secs(1));
                assert!(!s.invitable);
            } else {
                assert_eq!(s.due, now);
            }
        }
    }

    /// An endpoint that answers every request with HTTP 503.
    async fn unavailable_endpoint() -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = axum::Router::new().route(
            "/",
            axum::routing::post(|| async { axum::http::StatusCode::SERVICE_UNAVAILABLE }),
        );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        url
    }

    /// Slots that can share fall due together after a hold, whenever each one
    /// met it, and one that a peer could invite early still can be.
    #[tokio::test]
    async fn a_hold_leaves_the_slots_that_can_share_due_together() {
        let url = unavailable_endpoint().await;
        let config = network_config(vec![projection("a", &url), projection("b", &url)]);
        let rpc =
            crate::chain_index::rpc::Rpc::at(&config.http, &url).with_cooldowns(&config.cooldowns);
        assert!(rpc.head_block().await.is_err());
        let until = config.cooldowns.until(&url).unwrap();
        let mut slots: Vec<Slot> = config
            .projections
            .iter()
            .map(|p| slot(p, Some(checkpoint(98)), Instant::now()))
            .collect();
        slots[1].invitable = true;
        assert!(defer_for_rpc(&config, 0, &mut slots[0]));
        tokio::time::sleep(Duration::from_millis(5)).await;
        assert!(defer_for_rpc(&config, 1, &mut slots[1]));
        assert_eq!(slots[0].due, slots[1].due);
        assert!(slots[0].due >= until && slots[0].due <= until + Duration::from_secs(1));
        assert_eq!(companions(&config, &slots, 1, slots[1].due), [0]);
        assert!(!slots[0].invitable && slots[1].invitable);
    }

    /// The first slot sent back after the hold has ended is not due before
    /// its peers have settled too.
    #[tokio::test]
    async fn a_slot_sent_back_after_its_hold_ended_leaves_time_for_its_peers() {
        let url = unavailable_endpoint().await;
        let config = network_config(vec![projection("a", &url), projection("b", &url)]);
        let rpc =
            crate::chain_index::rpc::Rpc::at(&config.http, &url).with_cooldowns(&config.cooldowns);
        let started = Instant::now();
        assert!(rpc.head_block().await.is_err());
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(3)).await;
        assert!(held_until(&config, 0).is_none(), "the hold has ended");
        let now = Instant::now();
        let mut slots: Vec<Slot> = config
            .projections
            .iter()
            .map(|p| slot(p, None, now))
            .collect();
        let at = || Some(checkpoint(98));
        assert!(!retry_after_hold(&config, 0, &mut slots[0], at(), now, now));
        for (i, slot) in slots.iter_mut().enumerate() {
            assert!(retry_after_hold(&config, i, slot, at(), started, now));
            assert!(slot.due > now);
        }
        assert_eq!(companions(&config, &slots, 0, slots[0].due), [1]);
    }

    /// A member out of step keeps the checkpoint it was read at, not the one
    /// it was gathered at, so the next dispatch groups it by where it stands.
    #[tokio::test]
    async fn a_regroup_keeps_where_the_cursor_really_stands() {
        let p = projection("trade-events-index-matic", "http://rpc");
        let now = Instant::now();
        let mut s = slot(&p, Some(checkpoint(98)), now + Duration::from_secs(5));
        s.invitable = true;
        regroup(&mut s, Some(checkpoint(50)), false, now);
        assert_eq!(s.checkpoint, Some(checkpoint(50)));
        assert!(!s.invitable && !s.must_walk_alone() && s.due == now);
        regroup(&mut s, None, true, now);
        assert_eq!(s.checkpoint, None);
        assert!(s.must_walk_alone());
    }

    /// After an attempt alone, a projection walks alone again while it owes a
    /// backfill or still has a whole budget owed after a carried one.
    #[tokio::test]
    async fn an_attempt_alone_decides_whether_the_next_walks_alone() {
        let p = projection("nft-index-matic", "http://rpc");
        let now = Instant::now();
        let mut s = slot(&p, None, now);
        s.after_alone(true);
        assert!(s.must_walk_alone(), "a backfill still owed");
        s.after_alone(false);
        assert!(!s.must_walk_alone(), "the backfill done");
    }

    /// An index whose walks-alone read answers `self.0`, and which is never
    /// walked.
    struct Answers(bool);

    #[async_trait::async_trait]
    impl ChainIndex for Answers {
        fn indexer(&self) -> &'static str {
            chain_walk::INDEXER_MANA
        }
        fn net(&self) -> ChainNet {
            ChainNet::Matic
        }
        fn start_block(&self) -> u64 {
            0
        }
        async fn groups(
            &self,
            _: &PgPool,
            _: u64,
            _: u64,
            _: (u64, i64),
        ) -> anyhow::Result<Vec<chain_walk::LogGroup>> {
            unreachable!("never walked")
        }
        async fn write(
            &self,
            _: &mut sqlx::PgConnection,
            _: &[crate::chain_index::rpc::RpcLog],
            _: &HashMap<i64, i64>,
        ) -> anyhow::Result<usize> {
            unreachable!("never walked")
        }
        async fn rewind(&self, _: &mut sqlx::PgConnection, _: i64) -> anyhow::Result<()> {
            unreachable!("never walked")
        }
        async fn fold(
            &self,
            _: &PgPool,
            _: Option<i64>,
            _: i64,
            _: &chain_walk::Owner,
        ) -> anyhow::Result<bool> {
            unreachable!("never walked")
        }
        async fn walks_alone(&self, _: &PgPool) -> anyhow::Result<bool> {
            Ok(self.0)
        }
    }

    /// A member a shared walk paused at its budget: the hint read in its
    /// own task carries the walk's outcome and checkpoint back as they were,
    /// with the index's answer, which decides whether it walks alone next.
    #[tokio::test]
    async fn a_paused_members_hint_decides_whether_it_walks_alone_next() {
        for answer in [true, false] {
            let mut p = projection("mana-transfers-index-matic", "http://rpc");
            p.make = Arc::new(move || Arc::new(Answers(answer)) as Arc<dyn ChainIndex>);
            let config = Arc::new(network_config(vec![p]));
            let mut s = slot(&config.projections[0], None, Instant::now());
            let (mut tasks, mut running) = (JoinSet::new(), HashMap::new());
            let out = PassOutcome {
                paused: true,
                ..PassOutcome::default()
            };
            dispatch_hint(
                &CancellationToken::new(),
                &config,
                0,
                &mut s,
                out.clone(),
                Some(checkpoint(70)),
                &mut tasks,
                &mut running,
            );
            assert!(s.phase == Phase::Running && running.len() == 1);
            let Done::SharedMember(Attempt::Ran(Ok(o)), at, alone) =
                tasks.join_next().await.unwrap().unwrap()
            else {
                panic!("a paused member's hint must retain shared scheduling");
            };
            assert_eq!((o, at, alone), (out, Some(checkpoint(70)), answer));
            s.after_alone(alone);
            assert_eq!(s.must_walk_alone(), answer);
        }
    }

    /// Two projections paused by their budget at one checkpoint: the second
    /// is left out before its turn, and joins once it is due as well.
    #[tokio::test]
    async fn a_paused_projection_joins_a_shared_walk_once_due() {
        let config = network_config(vec![
            projection("mana-transfers-index-matic", "http://rpc"),
            projection("trade-events-index-matic", "http://rpc"),
        ]);
        let now = Instant::now();
        let mut slots = vec![
            slot(&config.projections[0], Some(checkpoint(98)), now),
            slot(
                &config.projections[1],
                Some(checkpoint(98)),
                now + Duration::from_secs(1),
            ),
        ];
        assert!(
            companions(&config, &slots, 0, now).is_empty(),
            "not due yet, nor invitable"
        );
        slots[1].due = now;
        assert_eq!(companions(&config, &slots, 0, now), vec![1]);
        // One in backoff, at another endpoint, or walking alone next stays out.
        slots[1].acquisition.as_mut().unwrap().failures = 1;
        assert!(companions(&config, &slots, 0, now).is_empty());
        slots[1].acquisition.as_mut().unwrap().failures = 0;
        slots[1].after_alone(true);
        assert!(companions(&config, &slots, 0, now).is_empty());
    }

    #[tokio::test]
    async fn a_solo_walk_names_the_nearest_reason_it_has_no_companion() {
        let mut config = network_config(vec![
            projection("a", "http://rpc"),
            projection("b", "http://rpc"),
            projection("c", "http://rpc"),
        ]);
        let now = Instant::now();
        let mut slots: Vec<Slot> = (0..3)
            .map(|i| slot(&config.projections[i], Some(checkpoint(98)), now))
            .collect();
        let because = |config: &NetworkConfig, slots: &[Slot]| {
            assert!(companions(config, slots, 0, now).is_empty());
            alone_because(config, slots, 0, now)
        };
        slots[2].acquisition.as_mut().unwrap().failures = 1;
        slots[1].acquisition.as_ref().unwrap().lost.cancel();
        assert_eq!(because(&config, &slots), "unavailable");
        slots[2].acquisition.as_mut().unwrap().failures = 0;
        slots[2].checkpoint = Some(checkpoint(97));
        assert_eq!(because(&config, &slots), "elsewhere");
        slots[2].phase = Phase::Running;
        assert_eq!(because(&config, &slots), "elsewhere");
        slots[2].checkpoint = Some(checkpoint(98));
        assert_eq!(because(&config, &slots), "busy");
        slots[2].phase = Phase::Idle;
        slots[2].due = now + Duration::from_secs(1);
        assert_eq!(because(&config, &slots), "not_due");
        for peer in [1, 2] {
            config.projections[peer].url = "http://other".into();
        }
        assert_eq!(because(&config, &slots), "no_peer");
        slots[0].checkpoint = None;
        assert_eq!(because(&config, &slots), "unplaced");
        slots[0].after_alone(true);
        assert_eq!(because(&config, &slots), "alone");
    }

    #[test]
    fn purchase_bursts_never_extend_a_deadline_or_skip_the_gap() {
        let mut t = PurchaseTimer::default();
        let base = Instant::now();
        let at = |seconds| base + Duration::from_secs(seconds);
        for n in 0..6 {
            t.offer(at(n));
            assert_eq!(t.due, Some(at(6)));
        }
        t.fire(at(6));
        assert_eq!(t.due, Some(at(18)));
        t.fire(at(18));
        assert_eq!(t.due, None);
        for n in 19..30 {
            t.offer(at(n));
            assert_eq!(t.due, Some(at(30)));
        }
        t.fire(at(31));
        for n in 32..43 {
            t.offer(at(n));
            assert_eq!(t.due, Some(at(43)));
        }
        t.fire(at(43));
        assert_eq!(t.due, Some(at(55)));
        t.fire(at(55));
        assert_eq!(t.due, None);
    }

    #[tokio::test]
    async fn a_purchase_waits_for_local_peers_that_can_finish_at_its_checkpoint() {
        let mut config = network_config(vec![
            projection("a", "http://rpc"),
            projection("b", "http://rpc"),
        ]);
        let now = Instant::now();
        let due = now + Duration::from_secs(30);
        let mut slots = [
            slot(&config.projections[0], Some(checkpoint(98)), due),
            Slot::new(due),
        ];
        // A standby slot on a split deployment has no local acquisition.
        assert!(early_group_ready(&config, &slots, 0, now));
        slots[1] = slot(&config.projections[1], None, due);
        assert!(!early_group_ready(&config, &slots, 0, now));
        slots[1].phase = Phase::Running;
        for at in [None, Some(checkpoint(97)), Some(checkpoint(98))] {
            slots[1].checkpoint = at;
            assert!(!early_group_ready(&config, &slots, 0, now));
        }
        config.projections[1].url = "http://other".into();
        assert!(early_group_ready(&config, &slots, 0, now));
        config.projections[1].url = "http://rpc".into();

        // Both chances are consumed even with a busy peer. A later
        // signal can invite it once it has completed its fold.
        let mut timer = PurchaseTimer::default();
        timer.offer(now);
        for delay in [6, 18] {
            let fire = now + Duration::from_secs(delay);
            assert_eq!(timer.due, Some(fire));
            timer.fire(fire);
            assert!(!early_group_ready(&config, &slots, 0, fire));
            assert_eq!(slots[0].due, due);
        }
        assert_eq!(timer.due, None);
        slots[1].phase = Phase::Idle;
        assert!(!early_group_ready(&config, &slots, 0, now));
        slots[1].invitable = true;
        assert!(early_group_ready(&config, &slots, 0, now));
        slots[1].acquisition.as_mut().unwrap().failures = 1;
        assert!(!early_group_ready(&config, &slots, 0, now));
        slots[1].checkpoint = Some(checkpoint(97));
        assert!(early_group_ready(&config, &slots, 0, now));
        assert!(companions(&config, &slots, 0, now).is_empty());
    }

    #[tokio::test]
    async fn an_early_invitation_requires_matching_source_history_and_a_live_lease() {
        let mut config = network_config(vec![
            projection("a", "http://rpc"),
            projection("b", "http://other"),
        ]);
        let now = Instant::now();
        let mut slots = vec![
            slot(&config.projections[0], Some(checkpoint(98)), now),
            slot(
                &config.projections[1],
                Some(checkpoint(98)),
                now + Duration::from_secs(1),
            ),
        ];
        slots[1].invitable = true;
        assert!(companions(&config, &slots, 0, now).is_empty());
        config.projections[1].url = "http://rpc".into();
        assert_eq!(companions(&config, &slots, 0, now), [1]);
        slots[1].checkpoint.as_mut().unwrap().full_history = false;
        assert!(companions(&config, &slots, 0, now).is_empty());
        slots[1].checkpoint = Some(checkpoint(98));
        slots[1].acquisition.as_ref().unwrap().lost.cancel();
        assert!(companions(&config, &slots, 0, now).is_empty());
    }

    /// A walk that met a held sales admission fence, alone or as a shared
    /// walk's member, is retried at its next interval: no failure counted,
    /// no backoff, no error recorded on the job. The error is the one a
    /// store-set writer's claim raises against another holder.
    #[tokio::test]
    async fn a_held_admission_fence_is_retried_without_a_failure() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let mut holder = pool.begin().await.unwrap();
        sqlx::query("SELECT shop.claim_store_sale_issue_fence()")
            .execute(&mut *holder)
            .await
            .unwrap();
        let held = || async {
            let e = sqlx::query(
                "INSERT INTO shop.store_sale_line (block_number, bought_log, block_time, ordinal, tx_hash, \
                     contract_address, item_id, beneficiary, price) \
                 VALUES (70, 5, 700, 0, '0x' || lpad('46', 64, '0'), '0x00000000000000000000000000000000000000ab', \
                     1, '0x00000000000000000000000000000000000000b0', 5)",
            )
            .execute(&pool)
            .await
            .unwrap_err();
            anyhow::Error::new(e).context("committing a window")
        };
        let (grouped, alone) = (held().await, held().await);
        holder.commit().await.unwrap();
        assert!(chain_walk::admission_fence_held(&grouped));
        let recorder = dcl_metrics::Registry::new(&[chain_walk::FAMILIES])
            .unwrap()
            .builder(dcl_metrics::PrometheusBuilder::new())
            .unwrap()
            .build_recorder();
        let _recording = dcl_metrics::set_default_local_recorder(&recorder);
        let jobs = Jobs::new();
        let (tx, rx) = tokio::sync::oneshot::channel();
        jobs.spawn("admission-fence-test", move |ctx| async move {
            let config = Arc::new(network_config(vec![projection(
                "sales-index-matic",
                "http://rpc",
            )]));
            let cfgs = vec![config.projections[0].cfg.clone()];
            let interval = cfgs[0].interval;
            let now = Instant::now();
            let mut slots = vec![slot(&config.projections[0], Some(checkpoint(70)), now)];
            let (mut tasks, mut running) = (JoinSet::new(), HashMap::new());
            settle_member(
                &ctx,
                &config,
                &cfgs,
                &mut slots,
                0,
                MemberEnd::Failed {
                    error: grouped,
                    tainted: false,
                },
                now,
                &mut tasks,
                &mut running,
                &None,
                false,
            );
            let member = (
                slots[0].acquisition.as_ref().unwrap().failures,
                slots[0].due <= Instant::now() + interval,
                slots[0].line.clone(),
            );
            settle_one(
                &ctx,
                &config,
                &cfgs,
                &mut slots[0],
                0,
                Done::Attempted(Attempt::Ran(Err(alone)), None, false),
                now,
                &None,
                false,
            )
            .await;
            let single = (
                slots[0].acquisition.as_ref().unwrap().failures,
                slots[0].due <= Instant::now() + interval,
                slots[0].line.clone(),
            );
            let _ = tx.send((member, single));
            Ok(())
        });
        let (member, single) = rx.await.unwrap();
        for (what, (failures, due, line)) in [("shared walk", member), ("alone", single)] {
            assert_eq!(failures, 0, "{what}: no failure counted");
            assert!(due, "{what}: the next pass at the interval, no backoff");
            assert!(line.contains("sales admission fence"), "{what}: {line}");
        }
        let report = jobs.report();
        let job = report
            .iter()
            .find(|j| j.name == "admission-fence-test")
            .unwrap();
        assert_eq!(job.last_error, None, "no error recorded");
        let passes = recorder.handle().render();
        assert!(passes.contains(r#"result="waiting"} 2"#), "{passes}");
    }
}
