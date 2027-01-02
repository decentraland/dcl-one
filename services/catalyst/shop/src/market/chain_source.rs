//! What a network's chain walks read through: the RPC, and what
//! `CHAIN_LOGS_SOURCE` puts around it. The walks see one
//! [`LogSource`] and never learn which.
//!
//! - `rpc` (default): the RPC alone.
//! - `shadow`: each network also runs a shadow worker
//!   (`chain-logs-shadow-<network>`): the windows its walks accept are
//!   compared with a portal in the background
//!   ([`crate::chain_index::portal::shadow`]). The walks read and commit RPC
//!   data only, as without it.
//! - `portal`: the windows and addresses the portal admits are read from it,
//!   everything else from the RPC ([`crate::chain_index::portal::admit`]).

use std::sync::Arc;
use std::time::Duration;

use super::chain_walk::{ChainNet, LogSource, RpcSource};
use crate::chain_index::portal::admit::{Admission, AdmittedPortal};
use crate::chain_index::portal::shadow::{self, Shadow, Shadowed};
use crate::chain_index::portal::{AddressHistory, PortalReader, Secret};
use crate::jobs::Jobs;

/// What one network puts around its RPC reads. The default is nothing.
#[derive(Clone, Default)]
pub struct ChainSource {
    /// Where accepted windows are compared (`CHAIN_LOGS_SOURCE=shadow`).
    pub shadow: Option<Arc<Shadow>>,
    /// The portal windows are read from where it admits them
    /// (`CHAIN_LOGS_SOURCE=portal`).
    pub portal: Option<Arc<Admission>>,
}

impl ChainSource {
    /// `net`'s source under `settings`, its shadow worker started on `jobs`
    /// in shadow mode.
    pub fn start(jobs: &Jobs, settings: Option<&PortalSettings>, net: ChainNet) -> Self {
        let Some(settings) = settings else {
            return Self::default();
        };
        match settings.mode {
            PortalMode::Shadow => Self {
                shadow: spawn_shadow(jobs, settings, net),
                portal: None,
            },
            PortalMode::Source { deadline } => Self {
                shadow: None,
                portal: build_portal_source(settings, net, deadline),
            },
        }
    }

    /// The source of one walk or close over `rpc`. Each needs its own: what
    /// the portal admits is read once per source.
    pub fn over<'a>(&'a self, rpc: RpcSource<'a>) -> impl LogSource + 'a {
        Shadowed::new(
            AdmittedPortal::new(rpc, self.portal.as_deref()),
            self.shadow.as_deref(),
        )
    }
}

/// How the walks use the portal.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PortalMode {
    /// `CHAIN_LOGS_SOURCE=shadow`: accepted windows are compared with it.
    Shadow,
    /// `CHAIN_LOGS_SOURCE=portal`: windows it admits are read from it
    /// ([`Admission`]), each admission and portal phase within `deadline`.
    Source { deadline: Duration },
}

/// `CHAIN_LOGS_SOURCE=shadow|portal`: the portal and how the walks use it.
/// `None` (`rpc`) reads everything from the RPC.
#[derive(Clone, Debug)]
pub struct PortalSettings {
    pub mode: PortalMode,
    pub origin: String,
    pub dataset_ethereum: String,
    pub dataset_matic: String,
    pub key: Option<Secret>,
    pub max_rps: f64,
    pub history: AddressHistory,
}

impl PortalSettings {
    /// The settings as the environment spells them: `None` for `rpc`; for
    /// `shadow` or `portal`, a portal origin and two known datasets, refused
    /// at startup otherwise.
    #[allow(
        clippy::too_many_arguments,
        reason = "one argument per environment variable it validates"
    )]
    pub fn parse(
        source: &str,
        origin: Option<&str>,
        dataset_ethereum: &str,
        dataset_matic: &str,
        key: Option<String>,
        max_rps: f64,
        assert_full_history: bool,
        deadline_secs: u64,
    ) -> anyhow::Result<Option<Self>> {
        let mode = match source {
            "rpc" => return Ok(None),
            "shadow" => PortalMode::Shadow,
            "portal" => {
                anyhow::ensure!(
                    (1..=600).contains(&deadline_secs),
                    "CHAIN_LOGS_PORTAL_DEADLINE_SECS must be between 1 and 600"
                );
                PortalMode::Source {
                    deadline: Duration::from_secs(deadline_secs),
                }
            }
            other => anyhow::bail!("CHAIN_LOGS_SOURCE={other}: rpc, shadow or portal"),
        };
        let Some(origin) = origin.map(str::trim).filter(|o| !o.is_empty()) else {
            anyhow::bail!("CHAIN_LOGS_SOURCE={source} needs CHAIN_LOGS_PORTAL_URL");
        };
        anyhow::ensure!(
            max_rps.is_finite() && max_rps > 0.0,
            "CHAIN_LOGS_PORTAL_MAX_RPS must be above 0"
        );
        let settings = Self {
            mode,
            origin: origin.to_string(),
            dataset_ethereum: dataset_ethereum.trim().to_string(),
            dataset_matic: dataset_matic.trim().to_string(),
            key: key.and_then(Secret::new),
            max_rps,
            history: if assert_full_history {
                AddressHistory::AssertedByOperator
            } else {
                AddressHistory::Unknown
            },
        };
        for net in ChainNet::ALL {
            let reader = settings.reader(net).map_err(anyhow::Error::msg)?;
            anyhow::ensure!(
                reader.chain() == net.chain_id_u64(),
                "the {} portal dataset {:?} is not {} mainnet",
                net.db_name(),
                reader.dataset(),
                net.db_name()
            );
        }
        Ok(Some(settings))
    }

    /// The reader of `net`'s dataset.
    pub fn reader(&self, net: ChainNet) -> Result<PortalReader, String> {
        let dataset = match net {
            ChainNet::Ethereum => &self.dataset_ethereum,
            ChainNet::Matic => &self.dataset_matic,
        };
        PortalReader::new(&self.origin, dataset, self.key.clone(), self.max_rps)
    }
}

/// `net`'s portal as a source; `None` when its reader cannot be built
/// (startup already checked it).
fn build_portal_source(
    settings: &PortalSettings,
    net: ChainNet,
    deadline: Duration,
) -> Option<Arc<Admission>> {
    let reader = match settings.reader(net) {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(network = net.db_name(), error = %e, "chain logs portal off for this network");
            return None;
        }
    };
    tracing::info!(
        network = net.db_name(),
        dataset = reader.dataset(),
        deadline_secs = deadline.as_secs(),
        "chain logs portal: windows its coverage admits are read from the portal"
    );
    Some(Arc::new(Admission::new(reader, net.db_name(), deadline)))
}

/// `net`'s shadow worker, as a job of its own that ends with the process;
/// `None` when its reader cannot be built (startup already checked it).
fn spawn_shadow(jobs: &Jobs, settings: &PortalSettings, net: ChainNet) -> Option<Arc<Shadow>> {
    let reader = match settings.reader(net) {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(network = net.db_name(), error = %e, "chain logs shadow off for this network");
            return None;
        }
    };
    tracing::info!(
        network = net.db_name(),
        dataset = reader.dataset(),
        address_history = ?settings.history,
        "chain logs shadow: accepted windows are compared with a portal"
    );
    let (handle, worker) = shadow::channel(reader, net.db_name(), settings.history);
    jobs.spawn(
        format!("chain-logs-shadow-{}", net.db_name()),
        move |ctx| async move {
            worker.run(ctx.cancel.cancelled_owned()).await;
            Ok(())
        },
    );
    Some(handle)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(
        source: &str,
        origin: Option<&str>,
        deadline: u64,
    ) -> anyhow::Result<Option<PortalSettings>> {
        PortalSettings::parse(
            source,
            origin,
            "ethereum-mainnet",
            "polygon-mainnet",
            None,
            1.0,
            false,
            deadline,
        )
    }

    #[tokio::test]
    async fn each_mode_puts_only_its_own_layer_around_the_rpc() {
        let jobs = Jobs::new();
        for (mode, shadow, portal) in [
            ("rpc", false, false),
            ("shadow", true, false),
            ("portal", false, true),
        ] {
            let settings = parse(mode, Some("https://portal.example"), 20).unwrap();
            let source = ChainSource::start(&jobs, settings.as_ref(), ChainNet::Matic);
            assert_eq!(
                (source.shadow.is_some(), source.portal.is_some()),
                (shadow, portal),
                "{mode}"
            );
        }
    }

    #[test]
    fn the_portal_settings_are_read_as_the_environment_spells_them() {
        let portal = Some("https://portal.example");
        assert!(
            parse("rpc", portal, 0).unwrap().is_none(),
            "rpc reads nothing"
        );
        assert_eq!(
            parse("portal", portal, 20).unwrap().unwrap().mode,
            PortalMode::Source {
                deadline: Duration::from_secs(20)
            }
        );
        for deadline in [0, 601] {
            assert!(parse("portal", portal, deadline).is_err(), "{deadline}");
        }
        // The deadline is only the portal mode's.
        assert_eq!(
            parse("shadow", portal, 0).unwrap().unwrap().mode,
            PortalMode::Shadow
        );
        assert!(parse("portal", None, 20).is_err(), "portal needs a URL");
        assert!(parse("lake", portal, 20).is_err());
    }
}
