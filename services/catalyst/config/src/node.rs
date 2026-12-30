//! The process-level settings and the local-authority write switches.

use clap::Args;

use crate::storage::StorageConfig;

/// Capabilities an operator can require on every fleet contender.
#[derive(Clone, Copy, Debug, PartialEq, Eq, clap::ValueEnum)]
pub enum FleetRequirement {
    WorldNames,
    WorldEns,
    NotificationMail,
    PurchaseReceipts,
    CreditsAlerts,
    ShopActivity,
    CreditsRevocation,
    CreditsUsageFold,
    CreditsUsageCollect,
}

/// The process count and standby role also govern blob-store safety in
/// maintenance commands that do not otherwise need a node configuration.
#[derive(Args, Clone, Copy, Debug)]
pub struct FleetTopology {
    /// Let this API replica (FLEET_JOBS_ENABLED=false) contend for eligible
    /// fleet-wide job leases, so those jobs can resume here when the primary
    /// stops. Connector candidacy is separate.
    /// Needs job leases and NATS, and the settings,
    /// keys and storage mounts of the primary: a job that takes its lease
    /// here runs with this process's configuration.
    #[arg(long = "fleet-jobs-standby", env = "FLEET_JOBS_STANDBY", default_value_t = false, action = clap::ArgAction::Set)]
    pub jobs_standby: bool,

    /// How many API processes (`catalyst serve`, the primary included) the
    /// node runs behind its gateway. The limits on one identity that stay in
    /// process memory are divided by it, rounded up and never below 1, so the
    /// node's total is about the configured value: charge lookups per wallet,
    /// and uploads and upload bytes in flight per client address. The byte
    /// share is never below one maximum-size upload, so the default byte
    /// budgets are not divided and the node's total for them is this count
    /// times the budget. The gateway does not pin a client to a process, so a
    /// divided limit is a ceiling, and a process that is down takes its share
    /// with it. Every process of the node sets the same value; change it
    /// together with the process count.
    #[arg(
        long = "fleet-api-processes",
        env = "FLEET_API_PROCESSES",
        default_value_t = 1,
        value_parser = clap::value_parser!(u32).range(1..=1024)
    )]
    pub api_processes: u32,

    /// Additional serve processes that can overlap during replacement.
    /// Used for the peak connection budget without changing per-client quotas.
    #[arg(long = "fleet-api-surge", env = "FLEET_API_SURGE", default_value_t = 0,
        value_parser = clap::value_parser!(u32).range(0..=1024))]
    pub api_surge: u32,

    /// Peak number of serve processes running or standing by for general
    /// fleet jobs, including replacements. Leave unset when unknown.
    #[arg(long = "fleet-jobs-processes", env = "FLEET_JOBS_PROCESSES", value_parser = clap::value_parser!(u32).range(0..=2048))]
    pub jobs_processes: Option<u32>,

    /// Peak number of serve processes with a sync pool, including replacements.
    /// Set for mixed roles. By default assume peers have this process's settings.
    #[arg(long = "fleet-sync-processes", env = "FLEET_SYNC_PROCESSES", value_parser = clap::value_parser!(u32).range(0..=2048))]
    pub sync_processes: Option<u32>,
}

impl FleetTopology {
    pub fn is_multi_instance(&self) -> bool {
        self.jobs_standby || self.api_processes > 1 || self.api_surge > 0
    }
}

/// The process: its database pool, HTTP listener and public URLs, and which jobs it runs.
#[derive(Args, Clone)]
pub struct NodeConfig {
    /// Time to continue accepting traffic after withdrawing readiness on shutdown.
    #[arg(long, env = "SERVE_DRAIN_DELAY_MS", default_value_t = 0,
        value_parser = clap::value_parser!(u64).range(0..=300_000))]
    pub serve_drain_delay_ms: u64,

    /// mirror, island or journey: the defaults of every sync, mirror, index,
    /// upstream, cache and write variable this one name expands into before
    /// the arguments are parsed (`catalyst posture show <name>`; a variable
    /// set in the environment wins). Unset: every upstream and write is off.
    /// Read from the environment alone.
    #[arg(long, env = "NODE_POSTURE")]
    pub node_posture: Option<String>,

    /// Postgres DSN of the `catalyst` database, e.g.
    /// postgres:///catalyst?host=/run/postgresql&user=catalyst (peer auth: no
    /// password; one that carries one is still never printed by --help)
    #[arg(long, env = "DATABASE_URL", hide_env_values = true)]
    pub database_url: String,

    /// The ONE pool: the old content pool (20) plus the old sync pool (40)
    /// served the same database from one process, so 60 is their sum. Every
    /// `serve` and `index` process opens its own, so the server must admit
    /// their sum (`infra/containers/README.md`, "PostgreSQL connections").
    #[arg(long, env = "PG_POOL_SIZE", default_value_t = 60)]
    pub pg_pool_size: u32,

    /// The sync worker's own pool, apart from PG_POOL_SIZE so a bootstrap can never take the
    /// request handlers' connections. 0 derives a third of PG_POOL_SIZE (2..=16); any value is
    /// capped below PG_POOL_SIZE.
    #[arg(long, env = "SYNC_PG_POOL_SIZE", default_value_t = 0)]
    pub sync_pg_pool_size: u32,

    #[arg(long, env = "HTTP_SERVER_HOST", default_value = "127.0.0.1")]
    pub http_server_host: String,

    /// Registered in ports.toml as the catalyst-v2 dev HTTP port.
    #[arg(long, env = "HTTP_SERVER_PORT", default_value_t = 5210)]
    pub http_server_port: u16,

    /// Direct backend proxies allowed to supply a single, overwritten X-Real-IP
    /// for the limits per client address, and the `x-original-path` signed
    /// requests are verified against. A loopback peer needs no entry for
    /// `x-original-path` and for the limits that read the request's headers
    /// (Builder, World uploads and others). It needs one for those that read the
    /// socket peer (referral quotas, `/contents`, deployments, sign-ins, the
    /// budget of contract-wallet signature checks and others): with an empty list
    /// they trust no peer. Behind any other unlisted proxy, signed requests on
    /// paths it rewrote are refused. These are the backend proxy networks, not
    /// the proxy's own upstream CDN networks.
    #[arg(long, env = "HTTP_TRUSTED_PROXY_CIDRS", value_delimiter = ',')]
    pub http_trusted_proxy_cidrs: Vec<ipnet::IpNet>,

    /// Third-party hosts the scene proxy forwards to (`scene_proxy` in the root crate).
    #[arg(long, env = "SCENE_PROXY_HOSTS", value_delimiter = ',')]
    pub scene_proxy_hosts: Vec<String>,

    /// Operator-local Prometheus scrape listener, separate from the application API.
    #[arg(long, env = "SERVE_METRICS_BIND", default_value = "127.0.0.1:5006")]
    pub serve_metrics_bind: String,

    /// Operator-local scrape listener used by the standalone index process.
    #[arg(long, env = "INDEX_METRICS_BIND", default_value = "127.0.0.1:5008")]
    pub index_metrics_bind: String,

    /// The standalone profile-images process's listener: `/metrics` and its
    /// health check, `/health` (also `/health/live`, `/health/ready`). Loopback by
    /// default; it also accepts another address, for a cluster that probes or
    /// scrapes the worker from outside its pod and restricts access to it.
    #[arg(
        long,
        env = "PROFILE_IMAGES_METRICS_BIND",
        default_value = "127.0.0.1:5009"
    )]
    pub profile_images_metrics_bind: String,

    #[command(flatten)]
    pub storage: StorageConfig,

    /// Require Linux Landlock and separate block work volumes for enabled generators.
    #[arg(long, env = "GENERATOR_CONFINEMENT", default_value = "off", value_parser = ["off", "strict"])]
    pub generator_confinement: String,

    #[arg(long, env = "RUST_LOG", default_value = "info")]
    pub rust_log: String,

    /// Base URL clients reach this node at; content/lambdas URLs derive from
    /// it unless given. Defaults to http://<bind address>.
    #[arg(long, env = "PUBLIC_URL")]
    pub public_url: Option<String>,

    /// The gateway's base domain, as the gateway is given it. With a public
    /// `PUBLIC_URL`, scene requests signed for this host or a subdomain of it
    /// are accepted beside those signed for the `PUBLIC_URL` host.
    #[arg(long, env = "GATEWAY_DOMAIN")]
    pub gateway_domain: Option<String>,

    /// The gateway's extra apex hosts, as the gateway is given them (words
    /// separated by spaces or commas). With a public `PUBLIC_URL`, scene
    /// requests signed for one of these hosts are accepted too.
    #[arg(long, env = "GATEWAY_HOST_ALIASES")]
    pub gateway_host_aliases: Option<String>,

    #[arg(long, env = "CONTENT_URL")]
    pub content_url: Option<String>,

    #[arg(long, env = "LAMBDAS_URL")]
    pub lambdas_url: Option<String>,

    #[arg(long, env = "REALM_NAME")]
    pub realm_name: Option<String>,

    #[arg(long, env = "ETH_NETWORK", default_value = "mainnet")]
    pub eth_network: String,

    #[arg(long, env = "ENTITIES_CACHE_CONTROL_MAX_AGE", default_value_t = 10)]
    pub entities_cache_control_max_age: u64,

    /// nginx `X-Accel-Redirect` prefix for GET /contents (production sets
    /// /__protected_storage); unset streams the blob from this process.
    #[arg(long, env = "STORAGE_X_ACCEL_BASE")]
    pub storage_x_accel_base: Option<String>,

    /// The satellite view advertised by /about. Empty omits the view.
    /// The local `/satellite/{z}/{x}/{y}` PNG pyramid uses a different tile scheme.
    #[arg(long, env = "MAP_SATELLITE_BASE_URL", default_value = "")]
    pub map_satellite_base_url: String,

    /// Magic application audience for account deletion.
    #[arg(long, env = "MAGIC_CLIENT_ID")]
    pub magic_client_id: Option<String>,

    /// Magic admin credential for account deletion, or MAGIC_SECRET_KEY_FILE.
    #[arg(long, env = "MAGIC_SECRET_KEY", hide_env_values = true)]
    pub magic_secret_key: Option<String>,

    /// Exact browser origins authorized to request Magic account deletion. Empty refuses all origins.
    #[arg(long, env = "ACCOUNT_DELETION_ALLOWED_ORIGINS", value_delimiter = ';')]
    pub account_deletion_allowed_origins: Vec<String>,

    /// Hourly Magic deletion attempt limit (wallet).
    #[arg(long, env = "ACCOUNT_DELETION_WALLET_LIMIT", default_value_t = 3)]
    pub account_deletion_wallet_limit: u32,

    /// Hourly Magic deletion attempt limit (network).
    #[arg(long, env = "ACCOUNT_DELETION_NETWORK_LIMIT", default_value_t = 20)]
    pub account_deletion_network_limit: u32,

    /// Hourly Magic deletion attempt limit (global).
    #[arg(long, env = "ACCOUNT_DELETION_GLOBAL_LIMIT", default_value_t = 120)]
    pub account_deletion_global_limit: u32,

    /// The map service `/lambdas/users/{address}/lands` points its parcel and
    /// estate images at (`<base>/v1/parcels/{x}/{y}/map.png`); empty is this
    /// node's own `<PUBLIC_URL>/api`.
    #[arg(long, env = "LAND_IMAGE_BASE_URL", default_value = "")]
    pub land_image_base_url: String,

    /// The minimap image /about advertises; empty is this node's own
    /// `<PUBLIC_URL>/api/v1/minimap.png`.
    #[arg(long, env = "MAP_PARCEL_VIEW_URL", default_value = "")]
    pub map_parcel_view_url: String,

    #[arg(long, env = "DEPLOYMENTS_QUERY_TIMEOUT_SECS", default_value_t = 10)]
    pub deployments_query_timeout_secs: u64,

    /// Whole-request timeout; 0 disables it.
    #[arg(long, env = "REQUEST_TIMEOUT_SECS", default_value_t = 60)]
    pub request_timeout_secs: u64,

    /// Overrides the build-time CATALYST_COMMIT_HASH in /about and /status.
    #[arg(long, env = "COMMIT_HASH")]
    pub commit_hash: Option<String>,

    /// lamb2's overload check: /about answers `acceptingUsers: false` while the
    /// host's one-minute load average per CPU or its used memory is above
    /// 90%. Off by default under every posture: the figures are host-wide,
    /// and a node shares its host with sync, Postgres and builds.
    #[arg(long, env = "ABOUT_RESOURCE_CHECK", default_value_t = false, action = clap::ArgAction::Set)]
    pub about_resource_check: bool,

    /// Development only. Report `Syncing` (healthy, accepting users) although no
    /// sync worker is attached, so the content read contracts can be replayed
    /// against whatever the database holds. Without it a node without a worker
    /// stays `Bootstrapping` and answers /about with 503. Deploys keep the
    /// bootstrapping 503 while SYNC_SOURCE names a peer; an empty SYNC_SOURCE
    /// (no sync at all) makes the node its own authority.
    #[arg(long, env = "SERVE_UNSYNCED", default_value_t = false)]
    pub serve_unsynced: bool,

    /// Development only, with SERVE_UNSYNCED while SYNC_SOURCE names a peer:
    /// the entity types (comma-separated, e.g. `profile`) this unsynced copy
    /// still takes signed deploys of. Each passes the full validation, and its
    /// timestamp is recent, so it supersedes the peer's older entity.
    #[arg(long, env = "SERVE_UNSYNCED_DEPLOY_TYPES", default_value = "")]
    pub serve_unsynced_deploy_types: String,

    /// Attach the peer sync worker: bootstrap from `SYNC_SOURCE`'s snapshots
    /// and pointer changes, then follow it. The worker owns the
    /// Bootstrapping -> Syncing transition /about reports.
    #[arg(long, env = "SYNC_ENABLED", default_value_t = false)]
    pub sync_enabled: bool,

    /// Run the fleet-wide jobs in this process: sync, the upstream mirrors,
    /// the chain indexers, the prunes, everything that changes the shared
    /// database, the storage tree or an upstream. Cast presentation hosting
    /// and connector candidacy default to this setting.
    #[arg(long, env = "FLEET_JOBS_ENABLED", default_value_t = true, action = clap::ArgAction::Set)]
    pub fleet_jobs_enabled: bool,

    #[command(flatten)]
    pub fleet: FleetTopology,
    /// Comma-separated capabilities required on each serve that runs fleet jobs.
    /// Use the same list on primary and standby. Leased standbys and nodes
    /// with multiple API processes must declare a single world source or a
    /// read-only usage index. Explicit requirements apply on every contender.
    #[arg(long, env = "FLEET_JOBS_REQUIRE", value_delimiter = ',')]
    pub fleet_jobs_require: Vec<FleetRequirement>,

    /// Mount the Cast routes on exactly one process. Defaults to FLEET_JOBS_ENABLED.
    /// Point GATEWAY_PRIMARY_UPSTREAMS at that process for the life of its sessions.
    #[arg(long, env = "CAST_PRESENTER_ENABLED", action = clap::ArgAction::Set)]
    pub cast_presenter_enabled: Option<bool>,
    /// Override connector candidacy independently of fleet work. Defaults to
    /// FLEET_JOBS_ENABLED. API candidates require CONNECTOR_ROLE_LEASED.
    #[arg(long, env = "CONNECTOR_ENABLED", action = clap::ArgAction::Set)]
    pub connector_enabled: Option<bool>,
    /// Opt an API replica with CONNECTOR_ENABLED into connector takeover.
    /// Requires NATS. Every candidate, including the default fleet primary,
    /// must hold the comms-connector-primary lease to admit sockets. Losing
    /// the lease closes existing sockets with 1012 and refuses new upgrades.
    #[arg(long, env = "CONNECTOR_ROLE_LEASED", default_value_t = false, action = clap::ArgAction::Set)]
    pub connector_role_leased: bool,
    /// Opaque rollout identity shared by connector candidates of one revision.
    /// During a planned handoff, briefly prefer a different cohort. Blank disables it.
    #[arg(long, env = "CONNECTOR_ROLLOUT_COHORT")]
    pub connector_rollout_cohort: Option<String>,

    /// Allow this serve to take the durable Comms cleanup leases even when
    /// FLEET_JOBS_ENABLED=false. Enable job leases on the primary and standby.
    /// Match their database, lease namespace, NATS broker, LiveKit deployment
    /// and voice expiry settings.
    #[arg(long, env = "COMMS_CLEANUP_STANDBY", default_value_t = false, action = clap::ArgAction::Set)]
    pub comms_cleanup_standby: bool,

    /// Hold a Postgres session advisory lock per fleet-wide job, so several
    /// processes on one database run each of them in one process at a time
    /// (`jobs::Leases`). The locks belong to one backend: `DATABASE_URL` must
    /// be a direct connection or a pooler in session mode, never transaction
    /// mode. Off, jobs run unconditionally in a single process. This
    /// setting requires CONNECTOR_ENABLED=false on serve.
    #[arg(long, env = "JOB_LEASES_ENABLED", default_value_t = true, action = clap::ArgAction::Set)]
    pub job_leases_enabled: bool,

    /// Prefix of the lease lock names. Two fleets sharing one Postgres
    /// cluster must not share it.
    #[arg(long, env = "JOB_LEASE_NAMESPACE", default_value = "catalyst")]
    pub job_lease_namespace: String,

    /// How often the lease session is checked, in milliseconds (at least
    /// 3000). A check that fails or takes longer loses every lease on that
    /// session, so this bounds how long a process that lost it keeps believing
    /// it holds a lease. The connector role has a session of its own, checked
    /// at the same pace. `catalyst pulse` reads the same variable
    /// for its generation lease.
    #[arg(long, env = "JOB_LEASE_KEEPALIVE_MS", default_value_t = 5000)]
    pub job_lease_keepalive_ms: u64,

    /// How often a standby job asks for its lease again, in milliseconds (at
    /// least `JOB_LEASE_KEEPALIVE_MS`), plus up to a quarter of jitter: the
    /// longest a fleet-wide job waits for a new runner after its holder ends.
    #[arg(long, env = "JOB_LEASE_POLL_MS", default_value_t = 15000)]
    pub job_lease_poll_ms: u64,

    /// Run every periodic job's first pass at startup, without jitter or a
    /// first interval. For tests that must see each job's first pass (and
    /// what it sends) within seconds; a fleet keeps the spread.
    #[arg(long, env = "JOBS_FIRST_PASS_NOW", default_value_t = false, action = clap::ArgAction::Set)]
    pub jobs_first_pass_now: bool,
}

/// The connections a `serve` or `index` process opens beside its pools: the
/// job lease session, the credits balance listener (two while a stalled one
/// closes) and the lock session of one index build.
pub const PG_CONNECTIONS_BESIDE_POOLS: u32 = 4;

/// Budget for one shared LISTEN session and the connector's lease session per
/// serve process. This is an upper bound. Every process opens the first, API-only
/// replicas included, to observe wallet flag notifications, and only a connector
/// candidate the second.
const SERVE_CONNECTIONS_BESIDE_POOLS: u32 = PG_CONNECTIONS_BESIDE_POOLS + 2;

impl NodeConfig {
    /// Whether this process contends for the fleet-wide jobs: the primary, and
    /// an API replica that stands by for them.
    pub fn runs_fleet_jobs(&self) -> bool {
        self.fleet_jobs_enabled || self.fleet.jobs_standby
    }

    /// Check the constructed provider before registering its job. API-only
    /// replicas never hold these leases and need no provider credentials.
    pub fn check_fleet_requirement(
        &self,
        capability: FleetRequirement,
        ready: bool,
    ) -> anyhow::Result<()> {
        if self.runs_fleet_jobs() && !ready && self.fleet_jobs_require.contains(&capability) {
            anyhow::bail!(
                "FLEET_JOBS_REQUIRE requires {} on every fleet job contender",
                clap::ValueEnum::to_possible_value(&capability)
                    .expect("every fleet requirement is a CLI value")
                    .get_name()
            );
        }
        Ok(())
    }

    // A lone primary keeps its configured providers regardless of posture.
    // Explicit capabilities are always checked separately, including during
    // a rolling replacement where both processes may report a count of one.
    fn requires_explicit_modes(&self) -> bool {
        self.runs_fleet_jobs() && self.job_leases_enabled && self.fleet.is_multi_instance()
    }

    pub fn check_world_owner_sources(&self, names: bool, ens: bool) -> anyhow::Result<()> {
        use FleetRequirement::{WorldEns, WorldNames};
        self.check_fleet_requirement(WorldNames, names)?;
        self.check_fleet_requirement(WorldEns, ens)?;
        if self.requires_explicit_modes()
            && names != ens
            && !self.fleet_jobs_require.contains(&WorldNames)
            && !self.fleet_jobs_require.contains(&WorldEns)
        {
            anyhow::bail!(
                "partial world owner reconciliation requires an explicit world-names or world-ens in FLEET_JOBS_REQUIRE on every contender"
            );
        }
        Ok(())
    }

    pub fn check_usage_mode(&self, configured: bool, writer: bool) -> anyhow::Result<()> {
        use FleetRequirement::{CreditsUsageCollect, CreditsUsageFold};
        self.check_fleet_requirement(CreditsUsageFold, configured && writer)?;
        self.check_fleet_requirement(CreditsUsageCollect, configured && !writer)?;
        if self.requires_explicit_modes()
            && configured
            && !writer
            && !self.fleet_jobs_require.contains(&CreditsUsageCollect)
        {
            anyhow::bail!(
                "a collection-only Credits fleet requires credits-usage-collect in FLEET_JOBS_REQUIRE on every contender"
            );
        }
        Ok(())
    }

    /// Whether this process competes for the connector lease.
    pub fn connector_primary(&self) -> bool {
        self.connector_enabled.unwrap_or(self.fleet_jobs_enabled)
    }

    /// Cast sessions and their slide pictures live on a single configured host.
    pub fn hosts_cast(&self) -> bool {
        self.cast_presenter_enabled
            .unwrap_or(self.fleet_jobs_enabled)
    }

    /// Whether this `serve` opens the sync pool: only a process that can hold
    /// the `sync` lease runs the worker, so a plain API replica never uses one.
    pub fn opens_sync_pool(&self) -> bool {
        self.sync_enabled && self.runs_fleet_jobs()
    }

    fn serve_connection_budget(&self, apis: u32, sync_pools: u32) -> u64 {
        let base = u64::from(self.pg_pool_size) + u64::from(SERVE_CONNECTIONS_BESIDE_POOLS);
        u64::from(apis) * base + u64::from(sync_pools) * u64::from(self.sync_pool_size())
    }

    /// The most PostgreSQL connections this `serve` holds at once.
    pub fn serve_pg_connections(&self) -> u64 {
        self.serve_connection_budget(1, u32::from(self.opens_sync_pool()))
    }

    /// The most PostgreSQL connections a `catalyst index` holds at once.
    pub fn index_pg_connections(&self) -> u32 {
        self.pg_pool_size + PG_CONNECTIONS_BESIDE_POOLS
    }

    pub fn peak_api_processes(&self) -> u32 {
        self.fleet.api_processes + self.fleet.api_surge
    }

    /// Validate declared peak counts independently of the steady-state
    /// request limits. A lone unleased worker can serve multiple API peers.
    pub(crate) fn validate_fleet_counts(&self) -> anyhow::Result<()> {
        let peak = self.peak_api_processes();
        if let Some(jobs) = self.fleet.jobs_processes {
            anyhow::ensure!(
                jobs >= u32::from(self.runs_fleet_jobs())
                    && jobs <= peak - u32::from(!self.runs_fleet_jobs()),
                "FLEET_JOBS_PROCESSES must fit the peak API count and include this process's role"
            );
        }
        if let Some(sync) = self.fleet.sync_processes {
            anyhow::ensure!(
                sync >= u32::from(self.opens_sync_pool())
                    && sync <= peak - u32::from(!self.opens_sync_pool())
                    && sync
                        <= self.fleet.jobs_processes.unwrap_or(peak)
                            - u32::from(self.runs_fleet_jobs() && !self.opens_sync_pool()),
                "FLEET_SYNC_PROCESSES cannot exceed FLEET_JOBS_PROCESSES or the peak API count and must include this process's role"
            );
        }
        if peak > 1 && self.runs_fleet_jobs() && !self.job_leases_enabled {
            anyhow::ensure!(
                self.fleet.jobs_processes == Some(1),
                "fleet workers require JOB_LEASES_ENABLED=true unless FLEET_JOBS_PROCESSES=1 explicitly declares a single worker"
            );
        }
        Ok(())
    }

    /// Use the local pool sizes across the fleet. The explicit sync count
    /// lets a plain API account for peers that also run sync.
    pub fn peak_serve_pg_connections(&self) -> u64 {
        let peak = self.peak_api_processes();
        let sync = self.fleet.sync_processes.unwrap_or_else(|| {
            if self.sync_enabled {
                self.fleet
                    .jobs_processes
                    .unwrap_or(if self.runs_fleet_jobs() { peak } else { 0 })
            } else {
                0
            }
        });
        self.serve_connection_budget(peak, sync)
    }

    pub fn pg_budget_warning(&self, admitted: u32) -> Option<String> {
        let needed = self.peak_serve_pg_connections();
        (needed > u64::from(admitted)).then(|| {
            format!(
                "the node's API processes can open {needed} PostgreSQL connections \
                 ({} here, {} processes at peak including {} extra) and the server admits \
                 {admitted}. Lower PG_POOL_SIZE or raise max_connections. Allow room for \
                 the index, Pulse and the message router too",
                self.serve_pg_connections(),
                self.peak_api_processes(),
                self.fleet.api_surge
            )
        })
    }

    pub fn sync_pool_size(&self) -> u32 {
        let cap = self.pg_pool_size.saturating_sub(1).max(1);
        match self.sync_pg_pool_size {
            0 => (self.pg_pool_size / 3).clamp(2, 16).min(cap),
            n => n.min(cap),
        }
    }

    pub fn bind_addr(&self) -> String {
        format!("{}:{}", self.http_server_host, self.http_server_port)
    }

    /// `PUBLIC_URL` without its trailing slash, else `http://<bind address>`.
    pub fn own_url(&self) -> String {
        self.public_url
            .as_deref()
            .map(str::trim)
            .filter(|u| !u.is_empty())
            .map(|u| u.trim_end_matches('/').to_string())
            .unwrap_or_else(|| format!("http://{}", self.bind_addr()))
    }

    pub fn init_tracing(&self) {
        tracing_subscriber::fmt()
            .with_env_filter(tracing_subscriber::EnvFilter::new(&self.rust_log))
            .with_target(false)
            .init();
    }
}

/// Local write switches for social, content and market data.
#[derive(Args, Clone)]
pub struct WritesConfig {
    // social: the first slice where this node is the authority for user
    // writes (communities, friendships, blocks, settings, moderation,
    // notifications, badges). Off by default: every mutating request to a
    // social route answers 503 until it is turned on; back up first
    // (DATABASE.md, "Bootstrap, schema versions and local writes").
    #[arg(long, env = "SOCIAL_WRITES_ENABLED", default_value_t = false, action = clap::ArgAction::Set)]
    pub social_writes_enabled: bool,

    // content writes (src/content/writes.rs): the content server's local
    // write path, POST /entities and DELETE /scenes/{coord}. Off by default:
    // both answer 503 until it is turned on; back up first (DATABASE.md,
    // "Bootstrap, schema versions and local writes"); the social switch's twin.
    #[arg(long, env = "CONTENT_WRITES_ENABLED", default_value_t = false, action = clap::ArgAction::Set)]
    pub content_writes_enabled: bool,

    /// The old content server's `READ_ONLY`: `true` turns the content write
    /// path off as `CONTENT_WRITES_ENABLED=false` does, whatever that says
    /// (the refusal wins), and `POST /entities` and `DELETE /scenes/{coord}`
    /// answer the router's not-found, as the old server, which did not
    /// register the route. The console's read-only toggle cannot lift it.
    #[arg(long, env = "READ_ONLY", default_value_t = false, action = clap::ArgAction::Set)]
    pub read_only: bool,

    /// Bearer for historical content forwarding records.
    #[arg(long, env = "CATALYRST_CONTENT_ADMIN_TOKEN", hide_env_values = true)]
    pub catalyrst_content_admin_token: Option<String>,

    /// The data plane's write switch, the one list of what it gates. Off by
    /// default: each write route below answers 503 with `Retry-After` and
    /// each job below does not run, while the reads keep answering. Places:
    /// favorites, likes, the place-vote-power job and reports. Events:
    /// creating, editing and deleting events, RSVPs, poster uploads, event
    /// profile settings and subscriptions. Marketplace: signed trades, local
    /// lists and picks, cancellations, federated bids, orders and trades,
    /// moderation and disputes, coupons and the coupon-sync job, campaign
    /// images. Shop: MANA
    /// actions and executions, NAME custody, outfits and notify
    /// subscriptions. Also the economy relay's transactions
    /// (OPS_WRITES_ENABLED decides them in trial mode), the price override
    /// console, rentals, and the presence archive unless
    /// PRESENCE_COLLECTOR_ENABLED is set. Open while off: the MANA quote,
    /// `POST /v1/payments/verify`, the relayer controls, the Wert and Transak
    /// on-ramp routes, the historical holdings reads and the profile faces
    /// read.
    #[arg(long, env = "DATA_WRITES_ENABLED", default_value_t = false, action = clap::ArgAction::Set)]
    pub data_writes_enabled: bool,
}

impl WritesConfig {
    /// Whether the content write path is on: `CONTENT_WRITES_ENABLED` and
    /// not `READ_ONLY`.
    pub fn content_writes(&self) -> bool {
        self.content_writes_enabled && !self.read_only
    }
}

#[cfg(test)]
mod tests {
    use crate::config::Config;

    fn parse(args: &[&str]) -> Result<Config, clap::Error> {
        Config::parse_for_tests(args)
    }

    #[test]
    fn withdrawal_is_opt_in_and_bounded() {
        let delay = |value: &str| {
            parse(&[
                "x",
                "--database-url",
                "postgres:///catalyst",
                "--serve-drain-delay-ms",
                value,
            ])
        };
        assert_eq!(delay("300000").unwrap().node.serve_drain_delay_ms, 300000);
        for invalid in ["300001", "-1", "10s", ""] {
            assert!(delay(invalid).is_err());
        }
    }

    #[test]
    fn fleet_requirements_apply_to_primaries_and_standbys_only() {
        use super::FleetRequirement::*;
        let node = |list: &str| {
            parse(&[
                "x",
                "--database-url",
                "postgres:///catalyst",
                "--fleet-jobs-require",
                list,
            ])
        };
        assert!(node("missing-capability").is_err());
        let mut cfg = node("credits-usage-fold,notification-mail").unwrap().node;
        for (primary, standby) in [(true, false), (false, true), (false, false)] {
            cfg.fleet_jobs_enabled = primary;
            cfg.fleet.jobs_standby = standby;
            for requirement in [CreditsUsageFold, NotificationMail] {
                assert_eq!(
                    cfg.check_fleet_requirement(requirement, false).is_err(),
                    primary || standby
                );
                cfg.check_fleet_requirement(requirement, true).unwrap();
            }
            cfg.check_fleet_requirement(CreditsRevocation, false)
                .unwrap();
        }
    }

    #[test]
    fn fleet_requirements_disambiguate_partial_lease_holders() {
        use super::FleetRequirement::*;
        let mut cfg = parse(&["x", "--database-url", "postgres:///catalyst"])
            .unwrap()
            .node;
        cfg.fleet_jobs_require.clear();
        cfg.node_posture = None;
        cfg.job_leases_enabled = false;
        cfg.fleet_jobs_enabled = true;
        cfg.fleet.jobs_standby = false;
        cfg.check_usage_mode(true, false).unwrap();
        cfg.check_world_owner_sources(true, false).unwrap();
        cfg.job_leases_enabled = true;
        for (standby, processes) in [(false, 1), (false, 2), (true, 1)] {
            cfg.fleet_jobs_enabled = !standby;
            cfg.fleet.jobs_standby = standby;
            cfg.fleet.api_processes = processes;
            cfg.fleet_jobs_require.clear();
            let needs_mode = standby || processes > 1;
            assert_eq!(
                cfg.check_world_owner_sources(false, true).is_err(),
                needs_mode
            );
            assert_eq!(
                cfg.check_world_owner_sources(true, false).is_err(),
                needs_mode
            );
            cfg.check_world_owner_sources(true, true).unwrap();
            cfg.check_world_owner_sources(false, false).unwrap();
            assert_eq!(cfg.check_usage_mode(true, false).is_err(), needs_mode);
            cfg.check_usage_mode(true, true).unwrap();
            cfg.fleet_jobs_require = vec![NotificationMail];
            assert!(
                cfg.check_fleet_requirement(NotificationMail, false)
                    .is_err()
            );
            assert_eq!(
                cfg.check_world_owner_sources(true, false).is_err(),
                needs_mode
            );
            assert_eq!(cfg.check_usage_mode(true, false).is_err(), needs_mode);
            cfg.check_usage_mode(false, false).unwrap();
            cfg.fleet_jobs_require = vec![WorldNames, CreditsUsageCollect];
            cfg.check_world_owner_sources(true, false).unwrap();
            assert!(cfg.check_world_owner_sources(false, true).is_err());
            cfg.check_usage_mode(true, false).unwrap();
            assert!(cfg.check_usage_mode(true, true).is_err());
            cfg.fleet_jobs_require = vec![WorldNames, WorldEns, CreditsUsageFold];
            assert!(cfg.check_world_owner_sources(true, false).is_err());
            assert!(cfg.check_usage_mode(true, false).is_err());
        }
        cfg.fleet.jobs_standby = false;
        cfg.check_world_owner_sources(true, false).unwrap();
        cfg.check_usage_mode(true, false).unwrap();
        cfg.check_world_owner_sources(false, false).unwrap();
        cfg.check_usage_mode(false, false).unwrap();
    }

    #[test]
    fn the_api_process_count_defaults_to_one_and_is_bounded() {
        let with = |count: &str| {
            parse(&[
                "x",
                "--database-url",
                "postgres:///catalyst",
                "--fleet-api-processes",
                count,
            ])
        };
        let cli = parse(&["x", "--database-url", "postgres:///catalyst"]).unwrap();
        assert_eq!(cli.node.fleet.api_processes, 1);
        assert_eq!(with("3").unwrap().node.fleet.api_processes, 3);
        assert_eq!(with("1024").unwrap().node.fleet.api_processes, 1024);
        for refused in ["0", "1025", "-1", "two"] {
            assert!(with(refused).is_err(), "{refused} is refused");
        }
    }

    #[test]
    fn defaults_and_flags() {
        let cli = parse(&["x", "--database-url", "postgres:///catalyst"]).unwrap();
        assert_eq!(cli.node.http_server_port, 5210);
        assert_eq!(cli.node.bind_addr(), "127.0.0.1:5210");
        assert_eq!(cli.node.serve_metrics_bind, "127.0.0.1:5006");
        assert_eq!(
            cli.node.storage.storage_root_folder,
            "/var/lib/catalyst/content"
        );
        assert_eq!(cli.node.rust_log, "info");
        assert_eq!(cli.node.pg_pool_size, 60);
        assert_eq!(cli.node.sync_pool_size(), 16);
        for (pg, sync, want) in [(24, 0, 8), (3, 0, 2), (2, 0, 1), (24, 30, 23), (24, 4, 4)] {
            let c = super::NodeConfig {
                pg_pool_size: pg,
                sync_pg_pool_size: sync,
                ..cli.node.clone()
            };
            assert_eq!(
                c.sync_pool_size(),
                want,
                "PG_POOL_SIZE={pg} SYNC_PG_POOL_SIZE={sync}"
            );
        }
        // The primary adds its sync pool; a replica, which never holds the
        // sync lease, does not.
        let primary = super::NodeConfig {
            sync_enabled: true,
            ..cli.node.clone()
        };
        let replica = super::NodeConfig {
            fleet_jobs_enabled: false,
            fleet: super::FleetTopology {
                api_processes: 4,
                ..primary.fleet
            },
            ..primary.clone()
        };
        assert_eq!(cli.node.serve_pg_connections(), 66);
        assert_eq!(primary.serve_pg_connections(), 82);
        assert!(!replica.opens_sync_pool());
        assert_eq!(replica.serve_pg_connections(), 66);
        // A fleet-jobs standby can hold the sync lease, so it opens the pool,
        // but it is never the connector primary.
        let standby = super::NodeConfig {
            fleet: super::FleetTopology {
                jobs_standby: true,
                ..replica.fleet
            },
            ..replica.clone()
        };
        assert!(standby.runs_fleet_jobs() && !standby.connector_primary());
        assert!(!replica.runs_fleet_jobs() && !replica.connector_primary());
        assert!(primary.runs_fleet_jobs() && primary.connector_primary());
        assert_eq!(standby.serve_pg_connections(), 82);
        assert!(primary.hosts_cast());
        assert!(!standby.hosts_cast() && !replica.hosts_cast());
        let presenter = super::NodeConfig {
            cast_presenter_enabled: Some(true),
            ..replica.clone()
        };
        assert!(
            presenter.hosts_cast()
                && !presenter.runs_fleet_jobs()
                && !presenter.connector_primary()
        );
        let jobs = super::NodeConfig {
            cast_presenter_enabled: Some(false),
            ..primary.clone()
        };
        assert!(!jobs.hosts_cast() && jobs.runs_fleet_jobs());
        assert_eq!(replica.index_pg_connections(), 64);
        // Unknown roles default to identical peers. Declare a single sync
        // pool for a primary and three API-only replicas.
        let mut primary = primary;
        primary.fleet.api_processes = 4;
        assert_eq!(primary.peak_serve_pg_connections(), 328);
        assert!(primary.pg_budget_warning(280).is_some());
        primary.fleet.sync_processes = Some(1);
        assert_eq!(primary.peak_serve_pg_connections(), 280);
        assert_eq!(primary.pg_budget_warning(280), None);
        let warning = primary.pg_budget_warning(97).unwrap();
        assert!(warning.contains("can open 280") && warning.contains("admits 97"));
        assert_eq!(cli.node.pg_budget_warning(97), None);
        assert_eq!(cli.node.job_lease_namespace, "catalyst");
        assert_eq!(cli.node.job_lease_keepalive_ms, 5000);
        assert_eq!(cli.node.job_lease_poll_ms, 15000);
        assert_eq!(cli.node.serve_drain_delay_ms, 0);
        assert_eq!(cli.node.eth_network, "mainnet");
        assert_eq!(cli.node.request_timeout_secs, 60);
        assert!(cli.node.public_url.is_none());
        assert!(
            !cli.node.serve_unsynced,
            "readiness is never advertised by default"
        );

        let cli = parse(&[
            "x",
            "--database-url",
            "postgres:///catalyst",
            "--http-server-port",
            "1",
            "--http-server-host",
            "0.0.0.0",
        ])
        .unwrap();
        assert_eq!(cli.node.bind_addr(), "0.0.0.0:1");

        let cli = parse(&[
            "x",
            "--database-url",
            "postgres:///catalyst",
            "--serve-unsynced",
        ])
        .unwrap();
        assert!(cli.node.serve_unsynced);
    }

    #[test]
    fn trusted_backend_proxy_networks_are_explicit_and_validated() {
        let defaults = parse(&["x", "--database-url", "postgres:///catalyst"]).unwrap();
        assert!(defaults.node.http_trusted_proxy_cidrs.is_empty());
        let config = parse(&[
            "x",
            "--database-url",
            "postgres:///catalyst",
            "--http-trusted-proxy-cidrs",
            "192.0.2.0/24,2001:db8::/32",
        ])
        .unwrap();
        assert_eq!(config.node.http_trusted_proxy_cidrs.len(), 2);
        assert!(
            config.node.http_trusted_proxy_cidrs[0]
                .contains(&"192.0.2.8".parse::<std::net::IpAddr>().unwrap())
        );
        assert!(
            parse(&[
                "x",
                "--database-url",
                "postgres:///catalyst",
                "--http-trusted-proxy-cidrs",
                "192.0.2.1/33"
            ])
            .is_err()
        );
        assert!(
            parse(&[
                "x",
                "--database-url",
                "postgres:///catalyst",
                "--http-trusted-proxy-cidrs",
                "invalid"
            ])
            .is_err()
        );
    }

    #[test]
    fn social_defaults_are_the_old_binaries_values_and_writes_are_off() {
        let cli = parse(&["x", "--database-url", "postgres:///catalyst"]).unwrap();
        let c = cli;
        assert!(!c.writes.social_writes_enabled, "social writes are opt-in");
        assert!(!c.writes.content_writes_enabled, "local deploys are opt-in");
        assert!(!c.writes.read_only && !c.writes.content_writes());
        assert!(c.writes.catalyrst_content_admin_token.is_none());
        assert!(
            !c.writes.data_writes_enabled,
            "data-plane writes are opt-in, the social switch's twin"
        );
    }

    #[test]
    fn read_only_turns_content_writes_off_whatever_the_switch_says() {
        let writes = |extra: &[&str]| {
            let args = [&["x", "--database-url", "postgres:///catalyst"][..], extra].concat();
            parse(&args).unwrap().writes.content_writes()
        };
        assert!(writes(&["--content-writes-enabled", "true"]));
        assert!(!writes(&[
            "--content-writes-enabled",
            "true",
            "--read-only",
            "true"
        ]));
        assert!(!writes(&[
            "--content-writes-enabled",
            "false",
            "--read-only",
            "false"
        ]));
        assert!(!writes(&["--read-only", "true"]));
        assert!(
            parse(&[
                "x",
                "--database-url",
                "postgres:///catalyst",
                "--read-only",
                "yes"
            ])
            .is_err(),
            "only true or false"
        );
    }

    /// Refusals name `DATA_WRITES_ENABLED` in `--help` as the list of what
    /// the switch gates, so the list has to be there.
    #[test]
    fn help_lists_what_data_writes_gate() {
        let help = match parse(&["x", "--help"]) {
            Err(e) => e.to_string(),
            Ok(_) => panic!("--help must not parse"),
        };
        let help = help.split_whitespace().collect::<Vec<_>>().join(" ");
        let start = help
            .find("--data-writes-enabled")
            .expect("--data-writes-enabled in --help");
        let rest = &help[start + 2..];
        let entry = &rest[..rest.find(" --").unwrap_or(rest.len())];
        for gated in [
            "Places: favorites",
            "RSVPs",
            "signed trades",
            "rentals",
            "Open while off",
        ] {
            assert!(entry.contains(gated), "--help lacks {gated:?}: {entry}");
        }
    }
}
