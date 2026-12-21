//! Coalesced best-effort wake hints for changes that have already committed.
//! Each consumer must also have a recovery path for dropped hints.
use parking_lot::Mutex;
use sqlx::PgPool;
use std::sync::Arc;

const MAX_ACTIVE_SENDS: usize = 4;
static SEND_SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(MAX_ACTIVE_SENDS);
// A task owns its entry. Dropping a runtime must not keep its database pool alive.
static SENDERS: Mutex<Vec<std::sync::Weak<HintSender>>> = Mutex::new(Vec::new());

struct HintSender {
    pool: PgPool,
    topic: &'static str,
    pending: std::sync::atomic::AtomicBool,
}

/// One sender per pool and static topic. Commits during a send request one
/// more pass. Each pass rejoins the semaphore's FIFO queue so a burst on one
/// topic cannot take all the slots or discard another topic's wake.
pub fn hint(pool: &PgPool, topic: &'static str) {
    let mut senders = SENDERS.lock();
    senders.retain(|sender| sender.strong_count() > 0);
    if let Some(sender) = senders
        .iter()
        .filter_map(std::sync::Weak::upgrade)
        .find(|sender| sender.topic == topic && std::ptr::eq(sender.pool.options(), pool.options()))
    {
        sender
            .pending
            .store(true, std::sync::atomic::Ordering::Relaxed);
        return;
    }
    let sender = Arc::new(HintSender {
        pool: pool.clone(),
        topic,
        pending: std::sync::atomic::AtomicBool::new(false),
    });
    senders.push(Arc::downgrade(&sender));
    drop(senders);
    tokio::spawn(sender.run());
}

impl HintSender {
    async fn run(self: Arc<Self>) {
        loop {
            let _slot = SEND_SLOTS.acquire().await.expect("send slots stay open");
            // Commits queued before dispatch are covered by this send.
            self.pending
                .store(false, std::sync::atomic::Ordering::Relaxed);
            crate::notify(&self.pool, self.topic).await;
            // Checking for more work and retiring must be atomic with hint().
            let mut senders = SENDERS.lock();
            if !self.pending.load(std::sync::atomic::Ordering::Relaxed) {
                senders.retain(|sender| !std::ptr::eq(sender.as_ptr(), Arc::as_ptr(&self)));
                return;
            }
        }
    }
}

/// Drain this pool's sends, then read every message through a unique marker.
#[cfg(feature = "test-support")]
pub async fn assert_no_hint(pool: &PgPool, listener: &mut sqlx::postgres::PgListener, topic: &str) {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while SENDERS
            .lock()
            .iter()
            .filter_map(std::sync::Weak::upgrade)
            .any(|sender| std::ptr::eq(sender.pool.options(), pool.options()))
        {
            tokio::task::yield_now().await;
        }
        let marker = uuid::Uuid::new_v4().to_string();
        crate::notify(pool, &marker).await;
        loop {
            let message = listener.recv().await.expect("read hint");
            if message.payload() == marker {
                break;
            }
            assert_ne!(message.payload(), topic);
        }
    })
    .await
    .expect("notification barrier");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn hints_are_bounded_while_the_pool_is_busy() {
        let all = u32::try_from(MAX_ACTIVE_SENDS).unwrap();
        let Some(pool) = catalyst_db::scratch::pool(all).await else {
            return;
        };
        // Saturate the pool under paused time, then release one warmed
        // connection per active send so their deadlines do not stack.
        let mut held = Vec::with_capacity(MAX_ACTIVE_SENDS);
        for _ in 0..MAX_ACTIVE_SENDS {
            held.push(pool.acquire().await.unwrap());
        }
        let listening = catalyst_db::scratch::pool(1).await.unwrap();
        let mut listener = sqlx::postgres::PgListener::connect_with(&listening)
            .await
            .unwrap();
        listener.listen("catalyst_jobs").await.unwrap();
        async fn wait_for_active_sends(count: usize) {
            let free = MAX_ACTIVE_SENDS - count;
            tokio::time::timeout(Duration::from_millis(50), async {
                while SEND_SLOTS.available_permits() != free {
                    tokio::time::sleep(Duration::from_millis(1)).await;
                }
            })
            .await
            .expect("senders should start before the paused send deadline");
        }
        // All pool slots stay occupied until the one-second send times out.
        tokio::time::pause();
        hint(&pool, "cache-test-timeout");
        wait_for_active_sends(1).await;
        tokio::time::advance(Duration::from_millis(1100)).await;
        let slots = tokio::time::timeout(Duration::from_millis(50), SEND_SLOTS.acquire_many(all))
            .await
            .expect("timeout releases the send slot")
            .unwrap();
        assert!(SENDERS.lock().is_empty());

        // Duplicates arriving before dispatch collapse. Once in flight, even
        // a large burst needs only one follow-up, behind the fifth topic.
        for _ in 0..100 {
            hint(&pool, "cache-test-hot");
        }
        assert_eq!(SENDERS.lock().len(), 1);
        drop(slots);
        wait_for_active_sends(1).await;
        for topic in [
            "cache-test-a",
            "cache-test-b",
            "cache-test-c",
            "cache-test-denylist",
        ] {
            hint(&pool, topic);
        }
        assert_eq!(SENDERS.lock().len(), 5);
        wait_for_active_sends(MAX_ACTIVE_SENDS).await;
        for _ in 0..100 {
            hint(&pool, "cache-test-hot");
        }
        tokio::time::resume();
        drop(held);
        tokio::time::timeout(Duration::from_secs(5), async {
            while !SENDERS.lock().is_empty() {
                tokio::task::yield_now().await;
            }
            crate::notify(&pool, "cache-test-barrier").await;
            let mut messages = Vec::new();
            loop {
                let message = listener.recv().await.unwrap();
                match message.payload() {
                    "cache-test-barrier" => break,
                    topic if topic.starts_with("cache-test-") => messages.push(topic.to_owned()),
                    _ => {}
                }
            }
            messages.sort();
            assert_eq!(
                messages,
                [
                    "cache-test-a",
                    "cache-test-b",
                    "cache-test-c",
                    "cache-test-denylist",
                    "cache-test-hot",
                    "cache-test-hot"
                ]
            );
        })
        .await
        .unwrap();
        assert_eq!(SEND_SLOTS.available_permits(), MAX_ACTIVE_SENDS);
    }
}
