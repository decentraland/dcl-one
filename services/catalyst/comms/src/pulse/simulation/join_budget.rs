//! How many players a tick may bring into view while the reliable queues are long.

/// The share of the free room one observer may have queued. The more observers a crowd's join
/// fills queues for, the less each may have, so that together they stay within the room.
const SHARES: usize = 64;
/// The room divided by this is always allowed, so joins go on while many queues are long: about
/// half the room again, when every player has it.
const FLOOR_SHARES: usize = 2 * (crate::pulse::server::DEFAULT_MAX_PEERS + 1);

/// Room for the messages that bring players into view. A player that finds none is brought in on
/// a later tick, once the queues are shorter.
#[derive(Debug, Clone, Copy)]
pub(crate) struct JoinBudget {
    free: usize,
    floor: usize,
}

impl JoinBudget {
    /// Half of `limit` is for joins, less the bytes `queued` for all peers.
    pub(crate) fn new(limit: usize, queued: usize) -> Self {
        let room = limit / 2;
        Self {
            free: room.saturating_sub(queued),
            floor: room / FLOOR_SHARES,
        }
    }

    /// Whether an observer with `queued` bytes waiting may be told of one more player.
    pub(crate) fn admits(&self, queued: usize) -> bool {
        queued <= (self.free / SHARES).max(self.floor)
    }

    pub(crate) fn take(&mut self, bytes: usize) {
        self.free = self.free.saturating_sub(bytes);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMIT: usize = 128 * 1024 * 1024;
    /// More than any one player takes to bring into view.
    const JOIN: usize = 1300;

    /// Fills the queues of `peers` observers in turn, `ticks` times, and none is ever taken from;
    /// returns all of them together.
    fn fill(peers: usize, ticks: usize) -> usize {
        let mut queues = vec![0; peers];
        let mut total = 0;
        for _ in 0..ticks {
            let mut budget = JoinBudget::new(LIMIT, total);
            for queue in &mut queues {
                while budget.admits(*queue) {
                    *queue += JOIN;
                    total += JOIN;
                    budget.take(JOIN);
                }
            }
        }
        total
    }

    #[test]
    fn one_observer_gets_a_large_share_and_a_full_realm_stays_within_the_limit() {
        let alone = fill(1, 1);
        assert!(alone > 1_000_000, "{alone}");
        let players = crate::pulse::server::DEFAULT_MAX_PEERS;
        let floors = players * (LIMIT / 2 / FLOOR_SHARES + JOIN);
        let together = fill(players, 20);
        assert!(together <= LIMIT / 2 + floors, "{together}");
        assert!(together < LIMIT, "{together}");
    }

    #[test]
    fn long_queues_of_others_leave_an_observer_room_to_join() {
        let budget = JoinBudget::new(LIMIT, LIMIT);
        assert!(budget.admits(8_000));
        assert!(!budget.admits(9_000));
    }
}
