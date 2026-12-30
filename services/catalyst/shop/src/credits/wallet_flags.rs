//! Detect legacy wallet flag producers through the shared listener. Only the
//! audited admin API changes flags. Never read or log notification payloads.

pub const CHANNEL: &str = "credits.wallet_flags";

/// Count each message per replica and warn once per process.
pub fn observe_stray() {
    static WARNED: std::sync::Once = std::sync::Once::new();
    super::metrics::stray_wallet_flag();
    WARNED.call_once(|| {
        tracing::warn!(
            channel = CHANNEL,
            "ignoring retired wallet flag notifications, check for remaining producers"
        );
    });
}
