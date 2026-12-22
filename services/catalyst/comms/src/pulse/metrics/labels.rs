//! Label values shared by Pulse metric families.

use crate::pulse::transport::Transports;

/// The transport a connection arrived on, the `transport` label of the per-transport series.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Transport {
    Enet,
    WebTransport,
}

impl Transport {
    pub const ALL: [Transport; 2] = [Transport::Enet, Transport::WebTransport];

    pub fn label(self) -> &'static str {
        match self {
            Transport::Enet => "enet",
            Transport::WebTransport => "webtransport",
        }
    }

    /// Position in [`Transport::ALL`], for per-transport tallies kept in an array.
    pub fn index(self) -> usize {
        match self {
            Transport::Enet => 0,
            Transport::WebTransport => 1,
        }
    }

    /// The transport a peer id belongs to, from the id alone: WebTransport slots start at the
    /// ENet capacity. For a peer the server has no record of (a refused or never-admitted one).
    pub fn from_peer_id(peer: u32) -> Transport {
        if peer >= crate::pulse::server::ENET_CAPACITY_U32 {
            Transport::WebTransport
        } else {
            Transport::Enet
        }
    }

    /// The transport that owns `peer`.
    pub fn of(transports: &Transports, peer: u32) -> Transport {
        if transports.owns_wt(peer) {
            Transport::WebTransport
        } else {
            Transport::Enet
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transport_labels_and_indices_follow_the_all_order() {
        assert_eq!(
            Transport::ALL.map(Transport::label),
            ["enet", "webtransport"]
        );
        for (position, transport) in Transport::ALL.into_iter().enumerate() {
            assert_eq!(transport.index(), position);
        }
    }
}
