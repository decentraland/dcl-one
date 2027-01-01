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

    /// Counts a message of `bytes` from now on.
    pub(crate) fn charge(self: Arc<Self>, bytes: usize) -> Charge {
        let bytes = bytes + self.overhead;
        self.bytes.fetch_add(bytes, Ordering::Relaxed);
        self.total.fetch_add(bytes, Ordering::Relaxed);
        Charge { queue: self, bytes }
    }
}

/// What one message counts in its peer's queue, until this is dropped.
pub(crate) struct Charge {
    queue: Arc<PeerQueue>,
    bytes: usize,
}

impl Drop for Charge {
    fn drop(&mut self) {
        self.queue.bytes.fetch_sub(self.bytes, Ordering::Relaxed);
        self.queue.total.fetch_sub(self.bytes, Ordering::Relaxed);
    }
}

/// A message counted in its peer's queue until the transport drops it: delivered, or given up.
pub(crate) struct Queued<M: AsRef<[u8]>> {
    message: M,
    _charge: Charge,
}

impl<M: AsRef<[u8]>> Queued<M> {
    pub(crate) fn new(message: M, queue: Arc<PeerQueue>) -> Self {
        let charge = queue.charge(message.as_ref().len());
        Self::charged(message, charge)
    }

    /// `message`, which `charge` already counts.
    pub(crate) fn charged(message: M, charge: Charge) -> Self {
        Self {
            message,
            _charge: charge,
        }
    }
}

impl<M: AsRef<[u8]>> AsRef<[u8]> for Queued<M> {
    fn as_ref(&self) -> &[u8] {
        self.message.as_ref()
    }
}
