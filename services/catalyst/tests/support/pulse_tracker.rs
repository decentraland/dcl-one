#![allow(dead_code, reason = "the recovery tests use a subset of these helpers")]
use catalyst::comms::protocol::bus::statistics::Member;
use catalyst::comms::pulse::{
    cluster::feed::ClusterFeedPublisher as _,
    cluster::nats::{NatsClusterFeed, NatsFeedOptions},
    cluster::{ClusterOptions, ClusterTracker},
    decentraland::common::Vector3,
    interest::SPATIAL_GRID_CELL_SIZE,
    realm_grids::RealmSpatialGrids,
    snapshot::{IdentityBoard, PeerSnapshot, SnapshotBoard},
};
use std::collections::BTreeMap;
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
    members: BTreeMap<u32, Member>,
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
            members: BTreeMap::new(),
            listed: Default::default(),
        };
        world.tracker.bind_identity(&mut world.identity);
        world
    }

    pub fn enable_control_positions(&self, audience: &str) {
        self.feed.enable_control_positions(audience).unwrap();
    }

    /// Lists `wallet` as a member of the next member passes without placing a peer for it.
    pub fn list_member(&mut self, wallet: &str) {
        self.listed.insert(wallet.to_ascii_lowercase());
    }

    pub fn unlist_member(&mut self, wallet: &str) {
        self.listed.remove(&wallet.to_ascii_lowercase());
    }

    /// Places a peer in `test-realm` at the centre of parcel (0, 0).
    pub fn place(&mut self, peer: u32, wallet: &str, session: &str) {
        self.place_at(
            peer,
            wallet,
            session,
            Vector3 {
                x: 1.0,
                y: 0.0,
                z: 1.0,
            },
        );
    }

    /// Places a peer in `test-realm` at `position`; the member's parcel follows the position
    /// (16 m parcels, z is the parcel's y).
    pub fn place_at(&mut self, peer: u32, wallet: &str, session: &str, position: Vector3) {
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
        #[allow(clippy::cast_possible_truncation, reason = "test positions are small")]
        let parcel = (
            (position.x / 16.0).floor() as i32,
            (position.z / 16.0).floor() as i32,
        );
        self.members.insert(
            peer,
            Member {
                wallet: wallet.to_ascii_lowercase().into(),
                realm: Some("test-realm".into()),
                position: [position.x.into(), position.y.into(), position.z.into()],
                parcel: Some(parcel),
                updated_ms: 0,
            },
        );
    }

    pub fn remove(&mut self, peer: u32) {
        self.grids.remove(peer);
        self.identity.remove(peer);
        self.board.clear_active(peer);
        self.members.remove(&peer);
    }

    /// A clustering pass and a member pass: what the server runs, on two timers, once each.
    pub fn pass_with_members(&mut self) {
        self.pass();
        self.member_pass();
    }

    /// One member pass, as the server's own timer drives it: the placed peers and the listed
    /// wallets are published as the native members. `pass` is the clustering pass and publishes none.
    pub fn member_pass(&self) {
        let now_ms = catalyst::comms::casts::millis_i64(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap(),
        );
        let listed = self.listed.iter().map(|wallet| Member {
            wallet: wallet.as_str().into(),
            realm: Some("test-realm".into()),
            position: [0.0; 3],
            parcel: None,
            updated_ms: now_ms,
        });
        let members = listed
            .chain(self.members.values().cloned().map(|member| Member {
                updated_ms: now_ms,
                ..member
            }))
            .collect();
        self.feed.publish_members(now_ms, members);
    }

    pub fn pass(&mut self) {
        self.tracker
            .run_pass(&self.grids, &self.board, &self.identity);
    }
}
