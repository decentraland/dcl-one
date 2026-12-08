//! A room's outgoing data packets, published in the order they were queued.

#[cfg(not(target_arch = "wasm32"))]
use std::future::Future;

#[cfg(not(target_arch = "wasm32"))]
use livekit::{DataPacket, Room, RoomResult};
use tokio::sync::mpsc;

#[cfg(target_arch = "wasm32")]
use crate::livekit::web::{DataPacket, Room, RoomResult};
use crate::livekit::LivekitRuntime;

/// Publishes a room's data packets and reports each one's outcome, with its size, in
/// [`Self::try_recv_sent`].
pub(super) struct DataPublisher {
    /// One queue per reliability, each drained by a task that awaits a publish before it submits
    /// the next: the SDK completes concurrent publishes in any order. A lossy packet does not
    /// wait behind a reliable one held back by a full data channel.
    #[cfg(not(target_arch = "wasm32"))]
    lanes: [Option<mpsc::UnboundedSender<(DataPacket, usize)>>; 2],
    sent_sender: mpsc::UnboundedSender<RoomResult<usize>>,
    sent: mpsc::UnboundedReceiver<RoomResult<usize>>,
}

impl Default for DataPublisher {
    fn default() -> Self {
        let (sent_sender, sent) = mpsc::unbounded_channel();
        Self {
            #[cfg(not(target_arch = "wasm32"))]
            lanes: [None, None],
            sent_sender,
            sent,
        }
    }
}

impl DataPublisher {
    pub fn publish(
        &mut self,
        room: &Room,
        runtime: &LivekitRuntime,
        packet: DataPacket,
        size: usize,
    ) {
        #[cfg(not(target_arch = "wasm32"))]
        {
            let lane = self.lanes[usize::from(packet.reliable)].get_or_insert_with(|| {
                let (lane, packets) = mpsc::unbounded_channel();
                let participant = room.local_participant();
                runtime.spawn(publish_in_order(
                    packets,
                    move |packet| {
                        let participant = participant.clone();
                        async move { participant.publish_data(packet).await }
                    },
                    self.sent_sender.clone(),
                ));
                lane
            });
            // the task only ends once this sender is gone
            let _ = lane.send((packet, size));
        }
        // The command reaches the page now, in call order, and the page publishes a room's
        // packets one after another; awaiting each reply here would cost a frame per packet.
        #[cfg(target_arch = "wasm32")]
        {
            let published = room.local_participant().publish_data(packet);
            let sent = self.sent_sender.clone();
            runtime.spawn(async move {
                let _ = sent.send(published.await.map(|()| size));
            });
        }
    }

    pub fn try_recv_sent(&mut self) -> Option<RoomResult<usize>> {
        self.sent.try_recv().ok()
    }
}

/// Publishes each queued packet once the previous one completed, until the queue closes.
#[cfg(not(target_arch = "wasm32"))]
async fn publish_in_order<P, F, E>(
    mut packets: mpsc::UnboundedReceiver<(P, usize)>,
    mut publish: impl FnMut(P) -> F,
    sent: mpsc::UnboundedSender<Result<usize, E>>,
) where
    F: Future<Output = Result<(), E>>,
{
    while let Some((packet, size)) = packets.recv().await {
        let result = publish(packet).await.map(|()| size);
        let _ = sent.send(result);
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::*;

    #[test]
    fn packets_complete_in_the_order_they_were_queued() {
        let runtime = LivekitRuntime::new();
        let (queue, packets) = mpsc::unbounded_channel();
        let (sent_sender, mut sent) = mpsc::unbounded_channel::<Result<usize, ()>>();
        let published = Arc::new(Mutex::new(Vec::new()));
        let record = published.clone();
        runtime.spawn(publish_in_order(
            packets,
            move |packet: usize| {
                let record = record.clone();
                async move {
                    // a publish that suspends, as the SDK's does on its connection and
                    // data-channel handoffs, lets any concurrent one overtake it
                    if packet.is_multiple_of(3) {
                        tokio::task::yield_now().await;
                    }
                    record.lock().unwrap().push(packet);
                    Ok(())
                }
            },
            sent_sender,
        ));

        for packet in 0..50 {
            queue.send((packet, packet * 10)).unwrap();
        }
        drop(queue);

        let sizes = runtime.block_on(async {
            let mut sizes = Vec::new();
            while let Some(size) = sent.recv().await {
                sizes.push(size.unwrap());
            }
            sizes
        });
        let expected: Vec<usize> = (0..50).collect();
        assert_eq!(*published.lock().unwrap(), expected);
        assert_eq!(sizes, expected.iter().map(|p| p * 10).collect::<Vec<_>>());
    }
}
