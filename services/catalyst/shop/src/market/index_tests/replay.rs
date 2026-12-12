//! Run the same canonical history through a fresh and a recovering job.
//! The real job owns the cursor, transactions, rewinds and publication.
//! Each comparison uses a separate scratch database.

use super::*;
use crate::chain_index::{committee_index::members, rpc::RpcLog};
use crate::market::committee_index::{AMOY, CommitteeIndex, MEMBER_SET, POLYGON};

struct Replay<'a> {
    index: &'a dyn ChainIndex,
    pool: &'a PgPool,
    chain: Arc<FakeChain>,
    url: String,
    http: crate::http::Outbound,
    settings: IndexSettings,
    holdings: chain_walk::Holdings,
}

impl<'a> Replay<'a> {
    async fn new(
        pool: &'a PgPool,
        index: &'a dyn ChainIndex,
        through: u64,
        logs: Vec<RpcLog>,
        settings: IndexSettings,
    ) -> Self {
        let lag = index.net().confirmations();
        let chain = FakeChain::new(through + lag, logs, 10_000, 1000);
        chain
            .chain_id
            .store(index.chain_id() as u64, Ordering::SeqCst);
        chain.finalized_lag.store(lag, Ordering::SeqCst);
        let url = serve(chain.clone()).await;
        Self {
            index,
            pool,
            chain,
            url,
            http: crate::http::Outbound::for_tests(),
            settings,
            holdings: Default::default(),
        }
    }

    async fn run(&self) -> anyhow::Result<PassOutcome> {
        let source = chain_walk::RpcSource::new(Rpc::at(&self.http, &self.url));
        chain_walk::job_pass(
            self.pool,
            &source,
            self.index,
            &self.settings,
            &self.holdings,
            None,
            None,
            &|_| {},
        )
        .await
    }

    async fn cursor(&self) -> chain_walk::Cursor {
        chain_walk::cursor(self.pool, self.index.indexer(), self.index.net())
            .await
            .unwrap()
            .unwrap()
    }

    async fn assert_published(&self, block: u64) {
        let c = self.cursor().await;
        assert_eq!(c.chain_id, Some(self.index.chain_id()));
        assert_eq!(c.last_block, block as i64);
        assert_eq!(c.last_block_hash, Some(self.chain.hash_of(block)));
        assert_eq!(c.fold_through, Some(c.last_block));
        assert_eq!(c.folded_block, Some(c.last_block));
        assert!(c.full_history && c.folded_at.is_some());
    }
}

fn member_set(address: &str, member: &str, set: bool, block: u64, index: u64) -> RpcLog {
    let mut data = vec![0; 32];
    data[31] = u8::from(set);
    log_at(
        address,
        vec![MEMBER_SET.into(), topic_addr(member)],
        data,
        block,
        index,
    )
}

type Event = (i64, i32, i64, String, String, bool);

async fn events(pool: &PgPool) -> Vec<Event> {
    sqlx::query_as(
        "SELECT block_number, log_index, block_time, contract_address, member, is_member
         FROM shop.committee_event ORDER BY block_number, log_index",
    )
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn committee_replay(ix: CommitteeIndex, other: i64) {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let id = ix.chain_id();
    let s = ix.start_block();
    let first = ix.contracts[0];
    let last = *ix.contracts.last().unwrap();
    let history = || {
        vec![
            member_set(first, ALICE, true, s + 2, 0),
            member_set(first, BOB, true, s + 4, 0),
            member_set(last, ALICE, false, s + 4, 1),
        ]
    };
    let settings = |budget, window| IndexSettings {
        chain_id_matic: id,
        chain_id_ethereum: if id == 137 { 1 } else { 11_155_111 },
        ..index_settings(budget, window)
    };
    let clean = Replay::new(&db.pool, &ix, s + 7, history(), settings(100, 8)).await;
    assert!(clean.run().await.unwrap().published);
    clean.assert_published(s + 7).await;
    let expected = events(&db.pool).await;
    let row = |block, index, contract: &str, member: &str, set| {
        (
            block as i64,
            index,
            time_of(block),
            contract.to_owned(),
            member.to_owned(),
            set,
        )
    };
    assert_eq!(
        expected,
        [
            row(s + 2, 0, first, ALICE, true),
            row(s + 4, 0, first, BOB, true),
            row(s + 4, 1, last, ALICE, false),
        ]
    );
    assert_eq!(members(&db.pool, id).await.unwrap(), Some(vec![BOB.into()]));
    assert_eq!(members(&db.pool, other).await.unwrap(), None);
    db.drop().await;

    let db = ScratchDb::create().await.unwrap();
    let mut replay = Replay::new(&db.pool, &ix, s + 1, history(), settings(1, 2)).await;
    assert_eq!(members(&db.pool, id).await.unwrap(), None);
    assert!(replay.run().await.unwrap().published);
    assert_eq!(members(&db.pool, id).await.unwrap(), Some(vec![]));

    // A committed grant ahead of the publication stays invisible during a restart.
    *replay.chain.head.lock() += 6;
    let partial = replay.run().await.unwrap();
    assert!(partial.paused && !partial.published);
    assert_eq!(events(&db.pool).await, expected[..1]);
    assert_eq!(members(&db.pool, id).await.unwrap(), Some(vec![]));
    replay.holdings = Default::default();
    replay.chain.chain_id.store(other as u64, Ordering::SeqCst);
    let error = replay.run().await.unwrap_err();
    let wrong = error.downcast_ref::<chain_walk::WrongChain>().unwrap();
    assert_eq!((wrong.served, wrong.expected), (other, id));
    replay.chain.chain_id.store(id as u64, Ordering::SeqCst);

    // A malformed second event cannot leave the first one committed.
    replay.chain.logs.lock()[2]["data"] = json!("0x01");
    assert!(replay.run().await.is_err());
    assert_eq!(replay.cursor().await.last_block, (s + 3) as i64);
    assert_eq!(events(&db.pool).await, expected[..1]);
    assert_eq!(members(&db.pool, id).await.unwrap(), Some(vec![]));

    *replay.chain.logs.lock() = history().iter().map(log_json).collect();
    replay.chain.strip_timestamps.store(true, Ordering::SeqCst);
    assert!(replay.run().await.unwrap().paused);
    assert!(replay.run().await.unwrap().published);
    replay.assert_published(s + 7).await;
    assert_eq!(events(&db.pool).await, expected);
    assert_eq!(members(&db.pool, id).await.unwrap(), Some(vec![BOB.into()]));

    // Replacing the suffix withdraws publication until the new fork is complete.
    replay
        .chain
        .fork(s + 4, 0xab, vec![member_set(last, CARL, true, s + 4, 0)]);
    let rewind = replay.run().await.unwrap();
    assert_eq!(rewind.reorg_rewound_to, Some((s + 3) as i64));
    assert_eq!(events(&db.pool).await, expected[..1]);
    assert_eq!(members(&db.pool, id).await.unwrap(), None);
    assert!(replay.run().await.unwrap().paused);
    assert_eq!(members(&db.pool, id).await.unwrap(), None);
    assert!(replay.run().await.unwrap().published);
    replay.assert_published(s + 7).await;
    assert_eq!(
        members(&db.pool, id).await.unwrap(),
        Some(vec![ALICE.into(), CARL.into()])
    );
    db.drop().await;
}

#[tokio::test]
async fn polygon_committee_replay_matches_a_single_window() {
    committee_replay(POLYGON, AMOY.chain_id()).await;
}

#[tokio::test]
async fn amoy_committee_replay_matches_a_single_window() {
    committee_replay(AMOY, POLYGON.chain_id()).await;
}
