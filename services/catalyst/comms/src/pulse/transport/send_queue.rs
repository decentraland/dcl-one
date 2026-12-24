//! What reliable messages take in memory while their peers have not taken them yet.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

/// The bytes queued for one peer, which also count in the total of its transport.
pub(crate) struct PeerQueue {
    bytes: AtomicUsize,
    total: Arc<AtomicUsize>,
    /// What the transport allocates for a message besides the message itself.
    overhead: usize,
}

impl PeerQueue {
    pub(crate) fn new(total: Arc<AtomicUsize>, overhead: usize) -> Arc<Self> {
        Arc::new(Self {
            bytes: AtomicUsize::new(0),
            total,
            overhead,
        })
    }

    pub(crate) fn bytes(&self) -> usize {
        self.bytes.load(Ordering::Relaxed)
    }
}

/// A message counted in its peer's queue until the transport drops it: delivered, or given up.
pub(crate) struct Queued<M: AsRef<[u8]>> {
    message: M,
    queue: Arc<PeerQueue>,
}

impl<M: AsRef<[u8]>> Queued<M> {
    pub(crate) fn new(message: M, queue: Arc<PeerQueue>) -> Self {
        let queued = Self { message, queue };
        let cost = queued.cost();
        queued.queue.bytes.fetch_add(cost, Ordering::Relaxed);
        queued.queue.total.fetch_add(cost, Ordering::Relaxed);
        queued
    }

    fn cost(&self) -> usize {
        self.as_ref().len() + self.queue.overhead
    }
}

impl<M: AsRef<[u8]>> AsRef<[u8]> for Queued<M> {
    fn as_ref(&self) -> &[u8] {
        self.message.as_ref()
    }
}

impl<M: AsRef<[u8]>> Drop for Queued<M> {
    fn drop(&mut self) {
        let cost = self.cost();
        self.queue.bytes.fetch_sub(cost, Ordering::Relaxed);
        self.queue.total.fetch_sub(cost, Ordering::Relaxed);
    }
}
