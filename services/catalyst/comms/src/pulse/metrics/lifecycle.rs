//! Connection lifecycle metrics: why the server ended connections, and how many are open.

use dcl_metrics::{Descriptor, Unit, counter, gauge};

use super::labels::Transport;
use crate::pulse::hardening::DisconnectReason;

const DISCONNECTS: &str = "pulse_disconnects_total";
const CONNECTIONS_OPENED: &str = "pulse_connections_opened_total";
const CONNECTIONS_CLOSED: &str = "pulse_connections_closed_total";
const CONNECTIONS: &str = "pulse_connections";

pub const FAMILIES: &[Descriptor] = &[
    Descriptor::counter(
        DISCONNECTS,
        "Connections the server ended or refused, by reason. Counted once per connection, when \
         the server first decides to end it.",
        Some(Unit::Count),
        &["reason"],
    ),
    Descriptor::counter(
        CONNECTIONS_OPENED,
        "Connections admitted, by transport.",
        Some(Unit::Count),
        &["transport"],
    ),
    Descriptor::counter(
        CONNECTIONS_CLOSED,
        "Admitted connections released, by transport.",
        Some(Unit::Count),
        &["transport"],
    ),
    Descriptor::gauge(
        CONNECTIONS,
        "Connections currently admitted, by transport.",
        None,
        &["transport"],
    ),
];

/// Makes every series of this module render at zero from process start.
pub fn register_series() {
    for reason in DisconnectReason::ALL {
        let _ = counter!(DISCONNECTS, "reason" => reason.label());
    }
    for transport in Transport::ALL {
        let _ = counter!(CONNECTIONS_OPENED, "transport" => transport.label());
        let _ = counter!(CONNECTIONS_CLOSED, "transport" => transport.label());
        connections(transport, 0);
    }
}

/// The server ended or refused a connection for `reason`. Rare, so the label lookup per call is
/// fine.
pub fn disconnect(reason: DisconnectReason) {
    counter!(DISCONNECTS, "reason" => reason.label()).increment(1);
}

pub fn connection_opened(transport: Transport) {
    counter!(CONNECTIONS_OPENED, "transport" => transport.label()).increment(1);
}

pub fn connection_closed(transport: Transport) {
    counter!(CONNECTIONS_CLOSED, "transport" => transport.label()).increment(1);
}

pub fn connections(transport: Transport, open: usize) {
    gauge!(CONNECTIONS, "transport" => transport.label()).set(crate::casts::usize_f64(open));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pulse::metrics::render_recorded;

    #[test]
    fn lifecycle_series_render_at_zero_before_any_event() {
        let rendered = render_recorded(register_series);
        for reason in DisconnectReason::ALL {
            let series = format!("pulse_disconnects_total{{reason=\"{}\"}} 0", reason.label());
            assert!(
                rendered.contains(&series),
                "{series} missing in `{rendered}`"
            );
        }
        for transport in Transport::ALL {
            for family in [CONNECTIONS_OPENED, CONNECTIONS_CLOSED, CONNECTIONS] {
                let series = format!("{family}{{transport=\"{}\"}} 0", transport.label());
                assert!(
                    rendered.contains(&series),
                    "{series} missing in `{rendered}`"
                );
            }
        }
    }

    #[test]
    fn disconnect_reason_labels_are_unique_snake_case() {
        let mut labels: Vec<&str> = DisconnectReason::ALL
            .into_iter()
            .map(|r| r.label())
            .collect();
        assert_eq!(labels.len(), 20);
        assert!(
            labels
                .iter()
                .all(|l| !l.is_empty() && l.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))
        );
        labels.sort_unstable();
        labels.dedup();
        assert_eq!(labels.len(), 20);
    }
}
