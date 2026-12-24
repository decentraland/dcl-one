//! Gatekeeper, recovery, presence, topology and population metric contracts.
use dcl_metrics::{CounterFamily, Descriptor, GaugeFamily, HistogramFamily, Unit};

pub(crate) const CAST_RELAY_TRACK_FAILURES: CounterFamily<1> = CounterFamily::new(
    "dcl_cast_relay_track_failures_total",
    "Cast track failures reported by media relays, by operation.",
    Some(Unit::Count),
    &["operation"],
);
pub(crate) const CAST_RELAYS_ACTIVE: GaugeFamily<0> = GaugeFamily::new(
    "dcl_cast_relays_active",
    "Cast media relay processes running on this node.",
    None,
    &[],
);
pub(crate) const CAST_RELAY_SPAWNS: CounterFamily<0> = CounterFamily::new(
    "dcl_cast_relay_spawns_total",
    "Cast media relay processes successfully spawned.",
    Some(Unit::Count),
    &[],
);
pub(crate) const CAST_RELAY_PROBE_SATURATION: CounterFamily<0> = CounterFamily::new(
    "dcl_cast_relay_probe_saturation_total",
    "Discovery scans deferring audience candidates because all startup probes are assigned.",
    Some(Unit::Count),
    &[],
);
pub(crate) const CAST_RELAY_SATURATION: CounterFamily<0> = CounterFamily::new(
    "dcl_cast_relay_saturation_total",
    "Discovery scans with additional audience candidates and no local relay capacity.",
    Some(Unit::Count),
    &[],
);
pub(crate) const CAST_RELAY_EXITS: CounterFamily<0> = CounterFamily::new(
    "dcl_cast_relay_exits_total",
    "Exits of successfully spawned Cast media relay processes.",
    Some(Unit::Count),
    &[],
);

pub(crate) const AVATAR_ADMISSION_UNAVAILABLE: CounterFamily<1> = CounterFamily::new(
    "comms_avatar_admission_unavailable_total",
    "Pulse avatar admission requests returning HTTP 503, by failed check or overall timeout.",
    Some(Unit::Count),
    &["stage"],
);
pub(crate) const WORK_REJECTED: CounterFamily<1> = CounterFamily::new(
    "comms_cluster_work_rejected_total",
    "Cluster work refused on admission, by queue or ownership limit.",
    Some(Unit::Count),
    &["reason"],
);
pub(crate) const SELECTED_SLOTS: GaugeFamily<0> = GaugeFamily::new(
    "comms_cluster_selected_slots",
    "Slots occupied by selected cluster assignments.",
    None,
    &[],
);
pub(crate) const SELECTED_REFUSED: CounterFamily<0> = CounterFamily::new(
    "comms_cluster_selected_slot_refused_total",
    "Cluster selections refused because their slot could not be acquired.",
    Some(Unit::Count),
    &[],
);
pub(crate) const EVENTS_RECEIVED: CounterFamily<0> = CounterFamily::new(
    "comms_cluster_events_received_total",
    "Cluster events received by the subscriber.",
    Some(Unit::Count),
    &[],
);
pub(crate) const CONNECTS_RECEIVED: CounterFamily<0> = CounterFamily::new(
    "comms_cluster_connects_received_total",
    "Cluster connect events received by the subscriber.",
    Some(Unit::Count),
    &[],
);
pub(crate) const TOKENS_MINTED: CounterFamily<0> = CounterFamily::new(
    "comms_cluster_tokens_minted_total",
    "Access tokens minted for cluster assignments.",
    Some(Unit::Count),
    &[],
);
pub(crate) const PUBLISHED: CounterFamily<0> = CounterFamily::new(
    "comms_cluster_published_total",
    "Assignments accepted by a local socket or committed by the realm lane.",
    Some(Unit::Count),
    &[],
);
pub(crate) const ISLAND_UNDELIVERED: CounterFamily<0> = CounterFamily::new(
    "comms_cluster_island_undelivered_total",
    "Minted island assignments accepted by no local socket.",
    Some(Unit::Count),
    &[],
);
pub(crate) const PUBLISH_FAILED: CounterFamily<0> = CounterFamily::new(
    "comms_cluster_publish_failed_total",
    "Fenced assignments refused by the realm lane.",
    Some(Unit::Count),
    &[],
);
pub(crate) const BANNED_SKIPPED: CounterFamily<0> = CounterFamily::new(
    "comms_cluster_banned_skipped_total",
    "Cluster admissions skipped for banned participants.",
    Some(Unit::Count),
    &[],
);
pub(crate) const ACCESS_CHECK_FAILED: CounterFamily<0> = CounterFamily::new(
    "comms_cluster_access_check_failed_total",
    "Failed access checks during cluster admission.",
    Some(Unit::Count),
    &[],
);
pub(crate) const TAKEOVER_EVICTED: CounterFamily<0> = CounterFamily::new(
    "comms_cluster_takeover_evicted_total",
    "Participants evicted during a cluster takeover.",
    Some(Unit::Count),
    &[],
);
pub(crate) const TAKEOVER_ABSENT: CounterFamily<0> = CounterFamily::new(
    "comms_cluster_takeover_absent_total",
    "Takeovers where the previous participant was absent.",
    Some(Unit::Count),
    &[],
);
pub(crate) const TAKEOVER_FAILED: CounterFamily<0> = CounterFamily::new(
    "comms_cluster_takeover_failed_total",
    "Failed attempts to enforce a cluster takeover.",
    Some(Unit::Count),
    &[],
);
pub(crate) const REANNOUNCE_ATTEMPTED: CounterFamily<0> = CounterFamily::new(
    "comms_cluster_reannounce_attempted_total",
    "Cluster recovery announcements attempted.",
    Some(Unit::Count),
    &[],
);
pub(crate) const REANNOUNCE_SUPPRESSED: CounterFamily<0> = CounterFamily::new(
    "comms_cluster_reannounce_suppressed_total",
    "Cluster recovery announcements suppressed by admission checks.",
    Some(Unit::Count),
    &[],
);
pub(crate) const REANNOUNCE_UNRESOLVED: CounterFamily<0> = CounterFamily::new(
    "comms_cluster_reannounce_unresolved_total",
    "Cluster recovery announcements without a resolved assignment.",
    Some(Unit::Count),
    &[],
);
pub(crate) const REANNOUNCE_CHECK_FAILED: CounterFamily<0> = CounterFamily::new(
    "comms_cluster_reannounce_check_failed_total",
    "Failed eligibility checks during cluster reannouncement.",
    Some(Unit::Count),
    &[],
);
pub(crate) const RECOVERY_STALE: CounterFamily<0> = CounterFamily::new(
    "comms_cluster_recovery_stale_total",
    "Recovery operations discarded after the observed assignment changed.",
    Some(Unit::Count),
    &[],
);
pub(crate) const WORK_EXPIRED: CounterFamily<0> = CounterFamily::new(
    "comms_cluster_work_expired_total",
    "Cluster work items whose deadline elapsed.",
    Some(Unit::Count),
    &[],
);
pub(crate) const WORK_CANCELLED: CounterFamily<0> = CounterFamily::new(
    "comms_cluster_work_cancelled_total",
    "Cluster work items cancelled when their owner retired.",
    Some(Unit::Count),
    &[],
);
pub(crate) const WORK_RUNNING: GaugeFamily<0> = GaugeFamily::new(
    "comms_cluster_work_running",
    "Cluster work items currently running.",
    None,
    &[],
);
pub(crate) const WORK_QUEUED: GaugeFamily<0> = GaugeFamily::new(
    "comms_cluster_work_queued",
    "Cluster work items waiting for execution.",
    None,
    &[],
);
pub(crate) const FEED_OVERSIZED: CounterFamily<0> = CounterFamily::new(
    "comms_cluster_feed_oversized_total",
    "Oversized messages rejected by the cluster feed.",
    Some(Unit::Count),
    &[],
);
pub(crate) const FEED_INVALID_SUBJECT: CounterFamily<0> = CounterFamily::new(
    "comms_cluster_feed_invalid_subject_total",
    "Cluster feed messages rejected for an invalid subject.",
    Some(Unit::Count),
    &[],
);
pub(crate) const STATISTICS_MEMBER_RECORDS_DROPPED: CounterFamily<0> = CounterFamily::new(
    "comms_statistics_member_records_dropped_total",
    "Member records and removals dropped from statistics updates as malformed, repeated or overridden. Counted when an update is accepted, including changes the reader later ignores behind a revision gap.",
    Some(Unit::Count),
    &[],
);
pub(crate) const STATISTICS_UPDATES_REFUSED: CounterFamily<0> = CounterFamily::new(
    "comms_statistics_updates_refused_total",
    "Complete statistics updates refused because they do not decode or are not valid, such as an old producer's heartbeat change in a retired form.",
    Some(Unit::Count),
    &[],
);
pub(crate) const WS_PENDING_EVICTED: CounterFamily<0> = CounterFamily::new(
    "comms_ws_pending_evictions_total",
    "Pending connector handshakes evicted to admit newer sockets.",
    Some(Unit::Count),
    &[],
);
pub(crate) const WS_PENDING_HELD: GaugeFamily<0> = GaugeFamily::new(
    "comms_ws_pending_handshakes",
    "Connector WebSockets currently holding a pending handshake slot.",
    None,
    &[],
);
pub(crate) const WS_UNATTRIBUTED: CounterFamily<0> = CounterFamily::new(
    "comms_ws_unattributed_upgrades_total",
    "Connector upgrades without an attributable client address.",
    Some(Unit::Count),
    &[],
);
pub(crate) const ISLAND_SAFETY_CAPACITY_REFUSED: CounterFamily<0> = CounterFamily::new(
    "comms_island_safety_capacity_refused_total",
    "Island safety operations refused at capacity.",
    Some(Unit::Count),
    &[],
);
pub(crate) const ISLAND_CLEANUP_MAINTENANCE_FAILED: CounterFamily<0> = CounterFamily::new(
    "comms_island_cleanup_maintenance_failed_total",
    "Failed island cleanup maintenance operations.",
    Some(Unit::Count),
    &[],
);
pub(crate) const ISLAND_SUPERSEDED_TAKEOVER_WALLETS: GaugeFamily<0> = GaugeFamily::new(
    "comms_island_superseded_takeover_wallets",
    "Database-wide wallets held by an unfinished island takeover of a replaced Pulse, uncertain removals excluded.",
    Some(Unit::Count),
    &[],
);
pub(crate) const ISLAND_SUPERSEDED_TAKEOVER_OLDEST_AGE_SECONDS: GaugeFamily<0> = GaugeFamily::new(
    "comms_island_superseded_takeover_oldest_age_seconds",
    "Seconds since the oldest of those takeovers was recorded, zero when there are none.",
    Some(Unit::Seconds),
    &[],
);
pub(crate) const ISLAND_UNCERTAIN_CLEANUP_WALLETS: GaugeFamily<0> = GaugeFamily::new(
    "comms_island_uncertain_cleanup_wallets",
    "Database-wide wallets held by an island removal whose outcome is unknown.",
    Some(Unit::Count),
    &[],
);
pub(crate) const ISLAND_UNCERTAIN_CLEANUP_OLDEST_AGE_SECONDS: GaugeFamily<0> = GaugeFamily::new(
    "comms_island_uncertain_cleanup_oldest_age_seconds",
    "Seconds since the oldest of those removals was dispatched, zero when there are none.",
    Some(Unit::Seconds),
    &[],
);
pub(crate) const ISLAND_CLEANUP_SAMPLE_OK: GaugeFamily<0> = GaugeFamily::new(
    "comms_island_cleanup_sample_ok",
    "Whether this replica's latest held-wallet sample succeeded; failed samples retain prior values.",
    None,
    &[],
);
pub(crate) const NATS_CONNECTED: GaugeFamily<0> = GaugeFamily::new(
    "comms_nats_connected",
    "Whether the current NATS connection has completed a broker round trip (1 or 0).",
    None,
    &[],
);
pub(crate) const LIVEKIT_REMOVAL_FAILURES: CounterFamily<0> = CounterFamily::new(
    "comms_livekit_removal_failures_total",
    "Failed LiveKit removal attempts retained for retry.",
    Some(Unit::Count),
    &[],
);
pub(crate) const LIVEKIT_REMOVAL_PENDING: GaugeFamily<0> = GaugeFamily::new(
    "comms_livekit_removal_pending",
    "Outstanding durable LiveKit removal intents.",
    None,
    &[],
);
pub(crate) const LIVEKIT_REMOVAL_OLDEST_SECONDS: GaugeFamily<0> = GaugeFamily::new(
    "comms_livekit_removal_oldest_seconds",
    "Age in seconds of the oldest outstanding LiveKit removal intent.",
    Some(Unit::Seconds),
    &[],
);
pub(crate) const LIVEKIT_REMOVAL_MAX_ATTEMPTS: GaugeFamily<0> = GaugeFamily::new(
    "comms_livekit_removal_max_attempts",
    "Largest attempt count among outstanding LiveKit removal intents.",
    None,
    &[],
);
pub(crate) const COMMUNITY_VOICE_STATUS_READ_FAILURES: CounterFamily<1> = CounterFamily::new(
    "comms_community_voice_status_read_failures_total",
    "Failed reads of community voice status, by route.",
    Some(Unit::Count),
    &["route"],
);
pub(crate) const PRIVATE_MESSAGES_PRIVACY_ROOM_FAILURES: CounterFamily<0> = CounterFamily::new(
    "comms_private_messages_privacy_room_failures_total",
    "Failed updates to participant privacy metadata in the private messaging room.",
    Some(Unit::Count),
    &[],
);
pub(crate) const ROOM_EVENT_PUBLISH_FAILED: CounterFamily<1> = CounterFamily::new(
    "comms_room_event_publish_failed_total",
    "Room event publications to the enabled bus that were unsuccessful or unconfirmed.",
    Some(Unit::Count),
    &["reason"],
);
pub(crate) const PRESENCE_REFUSED_ROOMS: GaugeFamily<0> = GaugeFamily::new(
    "comms_presence_refused_rooms",
    "Rooms excluded from the latest presence recovery observation because this node could not resolve them.",
    None,
    &[],
);
pub(crate) const PRESENCE_RECOVERY_PASSES: CounterFamily<1> = CounterFamily::new(
    "comms_presence_recovery_passes_total",
    "Completed LiveKit presence recovery passes, by result.",
    Some(Unit::Count),
    &["result"],
);
pub(crate) const PRESENCE_REHOMED_ROOMS: CounterFamily<1> = CounterFamily::new(
    "comms_presence_rehomed_rooms_total",
    "Listed LiveKit rooms no node answered for that the gatekeeper asked LiveKit to re-home, by result.",
    Some(Unit::Count),
    &["result"],
);
pub(crate) const POPULATION_STATE: GaugeFamily<1> = GaugeFamily::new(
    "comms_population_state",
    "Currency of the population view: 1 for the state it is in (fresh, stale, unavailable), 0 for the others.",
    None,
    &["state"],
);
pub(crate) const POPULATION_KNOWN: GaugeFamily<0> = GaugeFamily::new(
    "comms_population_known",
    "1 when the population view says who is online (not unavailable, and at least one member pass was taken), 0 when the count is unknown: the public answers then use their unknown form. Unlike comms_population_state it is 0 before Pulse's first member pass.",
    None,
    &[],
);
pub(crate) const POPULATION_AGE_SECONDS: GaugeFamily<0> = GaugeFamily::new(
    "comms_population_age_seconds",
    "Seconds since the population view last applied an update from Pulse; unset before the first.",
    Some(Unit::Seconds),
    &[],
);
pub(crate) const POPULATION_MEMBERS: GaugeFamily<1> = GaugeFamily::new(
    "comms_population_members",
    "Members in the population view by realm class: genesis, world, other (a stated realm that is neither) or none (no realm stated yet). Reads 0 while the view is unavailable; see comms_population_state.",
    None,
    &["realm_class"],
);
pub(crate) const POPULATION_GAPS: CounterFamily<0> = CounterFamily::new(
    "comms_population_gap_total",
    "Revision gaps the population view opened; each leaves it stale until the next snapshot.",
    Some(Unit::Count),
    &[],
);
pub(crate) const POPULATION_REBUILD_SECONDS: HistogramFamily<0> = HistogramFamily::new(
    "comms_population_rebuild_seconds",
    "Time to rebuild the population indexes from a complete snapshot.",
    Some(Unit::Seconds),
    &[],
    &[
        0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 1.0,
    ],
);
pub(crate) const ISLAND_CLEANUP_UNCERTAIN: CounterFamily<0> = CounterFamily::new(
    "comms_island_cleanup_uncertain_total",
    "Island cleanup failures with an uncertain dispatch outcome.",
    Some(Unit::Count),
    &[],
);

pub(crate) const LOGIN_CREDITS_DROPPED: CounterFamily<1> = CounterFamily::new(
    "comms_login_credits_dropped_total",
    "Referral login credits dropped before an attempt, by reason.",
    Some(Unit::Count),
    &["reason"],
);
pub(crate) const LOGIN_CREDITS_REFUSED: CounterFamily<0> = CounterFamily::new(
    "comms_login_credits_refused_total",
    "Referral login credits the referral state refused.",
    Some(Unit::Count),
    &[],
);
pub(crate) const LOGIN_CREDITS_FAILED: CounterFamily<0> = CounterFamily::new(
    "comms_login_credits_failed_total",
    "Referral login credits that failed after every attempt.",
    Some(Unit::Count),
    &[],
);

pub(crate) const WEBHOOK_RESERVED_BYTES: GaugeFamily<0> = GaugeFamily::new(
    "comms_webhook_reserved_bytes",
    "Database-wide logical webhook reservation bytes, excluding PostgreSQL physical storage.",
    Some(Unit::Bytes),
    &[],
);
pub(crate) const WEBHOOK_RECEIPTS: GaugeFamily<0> = GaugeFamily::new(
    "comms_webhook_receipts",
    "Database-wide retained webhook receipts.",
    Some(Unit::Count),
    &[],
);
pub(crate) const WEBHOOK_PENDING_RECEIPTS: GaugeFamily<0> = GaugeFamily::new(
    "comms_webhook_pending_receipts",
    "Database-wide unfinished webhook receipts, including claimed receipts and delayed retries.",
    Some(Unit::Count),
    &[],
);
pub(crate) const WEBHOOK_PARKED_RECEIPTS: GaugeFamily<0> = GaugeFamily::new(
    "comms_webhook_parked_receipts",
    "Database-wide unfinished webhook receipts at or above the recovery limit without a live claim.",
    Some(Unit::Count),
    &[],
);
pub(crate) const WEBHOOK_OLDEST_PENDING_AGE_SECONDS: GaugeFamily<0> = GaugeFamily::new(
    "comms_webhook_oldest_pending_age_seconds",
    "Seconds since the oldest unfinished webhook receipt was created, zero when none are pending.",
    Some(Unit::Seconds),
    &[],
);
pub(crate) const WEBHOOK_BUDGET_SAMPLE_OK: GaugeFamily<0> = GaugeFamily::new(
    "comms_webhook_budget_sample_ok",
    "Whether this replica's latest webhook budget sample succeeded; failed samples retain prior values.",
    None,
    &[],
);
pub(crate) const WEBHOOK_COMPACTED_RECEIPTS: CounterFamily<0> = CounterFamily::new(
    "comms_webhook_compacted_receipts_total",
    "Expired completed receipts released by this replica.",
    Some(Unit::Count),
    &[],
);
pub(crate) const WEBHOOK_COMPACTED_BYTES: CounterFamily<0> = CounterFamily::new(
    "comms_webhook_compacted_bytes_total",
    "Logical reservation bytes released by this replica.",
    Some(Unit::Bytes),
    &[],
);

pub const FAMILIES: &[Descriptor] = &[
    LOGIN_CREDITS_DROPPED.descriptor,
    LOGIN_CREDITS_REFUSED.descriptor,
    LOGIN_CREDITS_FAILED.descriptor,
    WEBHOOK_RESERVED_BYTES.descriptor,
    WEBHOOK_RECEIPTS.descriptor,
    WEBHOOK_PENDING_RECEIPTS.descriptor,
    WEBHOOK_PARKED_RECEIPTS.descriptor,
    WEBHOOK_OLDEST_PENDING_AGE_SECONDS.descriptor,
    WEBHOOK_BUDGET_SAMPLE_OK.descriptor,
    WEBHOOK_COMPACTED_RECEIPTS.descriptor,
    WEBHOOK_COMPACTED_BYTES.descriptor,
    CAST_RELAY_TRACK_FAILURES.descriptor,
    CAST_RELAYS_ACTIVE.descriptor,
    CAST_RELAY_SPAWNS.descriptor,
    CAST_RELAY_EXITS.descriptor,
    CAST_RELAY_PROBE_SATURATION.descriptor,
    CAST_RELAY_SATURATION.descriptor,
    AVATAR_ADMISSION_UNAVAILABLE.descriptor,
    WORK_REJECTED.descriptor,
    SELECTED_SLOTS.descriptor,
    SELECTED_REFUSED.descriptor,
    EVENTS_RECEIVED.descriptor,
    CONNECTS_RECEIVED.descriptor,
    TOKENS_MINTED.descriptor,
    PUBLISHED.descriptor,
    ISLAND_UNDELIVERED.descriptor,
    PUBLISH_FAILED.descriptor,
    BANNED_SKIPPED.descriptor,
    ACCESS_CHECK_FAILED.descriptor,
    TAKEOVER_EVICTED.descriptor,
    TAKEOVER_ABSENT.descriptor,
    TAKEOVER_FAILED.descriptor,
    REANNOUNCE_ATTEMPTED.descriptor,
    REANNOUNCE_SUPPRESSED.descriptor,
    REANNOUNCE_UNRESOLVED.descriptor,
    REANNOUNCE_CHECK_FAILED.descriptor,
    RECOVERY_STALE.descriptor,
    WORK_EXPIRED.descriptor,
    WORK_CANCELLED.descriptor,
    WORK_RUNNING.descriptor,
    WORK_QUEUED.descriptor,
    FEED_OVERSIZED.descriptor,
    FEED_INVALID_SUBJECT.descriptor,
    STATISTICS_MEMBER_RECORDS_DROPPED.descriptor,
    STATISTICS_UPDATES_REFUSED.descriptor,
    WS_PENDING_EVICTED.descriptor,
    WS_PENDING_HELD.descriptor,
    WS_UNATTRIBUTED.descriptor,
    ISLAND_SAFETY_CAPACITY_REFUSED.descriptor,
    ISLAND_CLEANUP_MAINTENANCE_FAILED.descriptor,
    ISLAND_SUPERSEDED_TAKEOVER_WALLETS.descriptor,
    ISLAND_SUPERSEDED_TAKEOVER_OLDEST_AGE_SECONDS.descriptor,
    ISLAND_UNCERTAIN_CLEANUP_WALLETS.descriptor,
    ISLAND_UNCERTAIN_CLEANUP_OLDEST_AGE_SECONDS.descriptor,
    ISLAND_CLEANUP_SAMPLE_OK.descriptor,
    NATS_CONNECTED.descriptor,
    LIVEKIT_REMOVAL_FAILURES.descriptor,
    LIVEKIT_REMOVAL_PENDING.descriptor,
    LIVEKIT_REMOVAL_OLDEST_SECONDS.descriptor,
    LIVEKIT_REMOVAL_MAX_ATTEMPTS.descriptor,
    COMMUNITY_VOICE_STATUS_READ_FAILURES.descriptor,
    PRIVATE_MESSAGES_PRIVACY_ROOM_FAILURES.descriptor,
    ROOM_EVENT_PUBLISH_FAILED.descriptor,
    PRESENCE_REFUSED_ROOMS.descriptor,
    PRESENCE_RECOVERY_PASSES.descriptor,
    PRESENCE_REHOMED_ROOMS.descriptor,
    ISLAND_CLEANUP_UNCERTAIN.descriptor,
    POPULATION_STATE.descriptor,
    POPULATION_KNOWN.descriptor,
    POPULATION_AGE_SECONDS.descriptor,
    POPULATION_MEMBERS.descriptor,
    POPULATION_GAPS.descriptor,
    POPULATION_REBUILD_SECONDS.descriptor,
];
