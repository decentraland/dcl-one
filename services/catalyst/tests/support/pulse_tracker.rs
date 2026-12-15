#![allow(dead_code, reason = "the recovery tests use a subset of these helpers")]
use catalyst::comms::protocol::bus::statistics::Member;
use catalyst::comms::pulse::{
    cluster::feed::ClusterFeedPublisher,
    cluster::nats::{NatsClusterFeed, NatsFeedOptions},
    cluster::{ClusterOptions, ClusterTracker},
    decentraland::common::Vector3,
    interest::SPATIAL_GRID_CELL_SIZE,
    realm_grids::RealmSpatialGrids,
    snapshot::{IdentityBoard, PeerSnapshot, SnapshotBoard},
};
use std::sync::Arc;
const CAP: usize = 8;

fn address(number: usize) -> String {
    format!("0x{number:040x}")
}

pub struct World {
    grids: RealmSpatialGrids,
    board: SnapshotBoard,
    identity: IdentityBoard,
    tracker: ClusterTracker,
    feed: Arc<NatsClusterFeed>,
    /// Whether a pass also runs the member pass a real Pulse server runs, so that the
    /// statistics stream carries the placed peers as members.
    population: bool,
    /// Wallets listed as members without a peer in the tracker: a native session whose
    /// placement a test does not simulate.
    listed: std::collections::BTreeSet<String>,
}

impl World {
    pub fn new(url: String) -> Self {
        Self::with_options(NatsFeedOptions {
            url,
            capacity: 1,
            discovery_interval_ms: 0,
            ..Default::default()
        })
    }

    pub fn with_options(options: NatsFeedOptions) -> Self {
        let feed = Arc::new(NatsClusterFeed::spawn(options));
        let mut world = Self {
            grids: RealmSpatialGrids::new(SPATIAL_GRID_CELL_SIZE, CAP),
            board: SnapshotBoard::new(CAP, 4),
            identity: IdentityBoard::new(CAP),
            tracker: ClusterTracker::new(ClusterOptions::default(), CAP, feed.clone()),
            feed,
            population: false,
            listed: Default::default(),
        };
        world.tracker.bind_identity(&mut world.identity);
        world
    }

    pub fn enable_control_positions(&self, audience: &str) {
        self.feed.enable_control_positions(audience).unwrap();
    }

    /// Makes every pass publish the placed peers as the statistics stream's members, as the
    /// member pass of a running Pulse server does. Off by default: only the tests that read
    /// the population need it.
    pub fn publish_population(&mut self) {
        self.population = true;
    }

    /// Lists `wallet` as a member of the next passes without placing a peer for it.
    pub fn list_member(&mut self, wallet: &str) {
        self.listed.insert(wallet.to_ascii_lowercase());
    }

    pub fn unlist_member(&mut self, wallet: &str) {
        self.listed.remove(&wallet.to_ascii_lowercase());
    }

    pub fn place(&mut self, peer: u32, wallet: &str, session: &str) {
        let position = Vector3 {
            x: 1.0,
            y: 0.0,
            z: 1.0,
        };
        self.board.set_active(peer);
        self.board.publish(
            peer,
            PeerSnapshot {
                global_position: position,
                realm: Some("test-realm".into()),
                ..Default::default()
            },
        );
        self.identity
            .set_with_session(peer, wallet.into(), session.into());
        self.grids.set(peer, "test-realm", position);
    }

    pub fn remove(&mut self, peer: u32) {
        self.grids.remove(peer);
        self.identity.remove(peer);
        self.board.clear_active(peer);
    }

    pub fn pass(&mut self) {
        self.tracker
            .run_pass(&self.grids, &self.board, &self.identity);
        if self.population {
            let now_ms = chrono::Utc::now().timestamp_millis();
            self.feed.publish_members(now_ms, self.members(now_ms));
        }
    }

    /// The native members: every placed peer with a wallet, as the member pass of a Pulse
    /// server would list it.
    fn members(&self, now_ms: i64) -> Vec<Member> {
        let listed = self.listed.iter().map(|wallet| Member {
            wallet: wallet.as_str().into(),
            realm: Some("test-realm".into()),
            position: [0.0; 3],
            parcel: None,
            updated_ms: now_ms,
        });
        listed.chain(self.placed(now_ms)).collect()
    }

    fn placed(&self, now_ms: i64) -> impl Iterator<Item = Member> + '_ {
        self.board
            .active_peers()
            .iter()
            .copied()
            .filter_map(move |peer| {
                let wallet = self.identity.wallet_by_peer(peer)?.to_ascii_lowercase();
                let snapshot = self.board.try_read(peer)?;
                let at = &snapshot.global_position;
                Some(Member {
                    wallet: wallet.into(),
                    realm: snapshot.realm.as_deref().map(Into::into),
                    position: [f64::from(at.x), f64::from(at.y), f64::from(at.z)],
                    parcel: Some((0, 0)),
                    updated_ms: now_ms,
                })
            })
    }
}
