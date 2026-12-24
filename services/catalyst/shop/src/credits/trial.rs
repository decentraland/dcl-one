//! A closed trial of on-chain credits (`CREDITS_TRIAL_MODE`): new credit authorizations go only
//! to the buyers `CREDITS_TRIAL_BUYERS` names. The buyer is the root signer of the request's
//! auth chain, lowercase, as `signer_from` verified it; never the ephemeral key or an address of
//! the body. An empty list admits no one: a trial is never open by omission. It is opened to every
//! wallet only on purpose (`CREDITS_TRIAL_ALL_BUYERS`), the rest of the trial kept.

use std::collections::BTreeSet;

use super::usage::normalize_address;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TrialBuyers {
    buyers: BTreeSet<String>,
    /// `CREDITS_TRIAL_ALL_BUYERS`: every verified signer is a buyer.
    everyone: bool,
}

impl TrialBuyers {
    /// The comma- or whitespace-separated addresses of `CREDITS_TRIAL_BUYERS` (or its `_FILE`),
    /// deduplicated. One entry that is not an address refuses the start, naming its position
    /// and not its text; none at all is a trial that issues nothing.
    pub fn parse(raw: Option<&str>) -> anyhow::Result<Self> {
        let mut buyers = BTreeSet::new();
        let entries = raw
            .unwrap_or_default()
            .split(|c: char| c == ',' || c.is_whitespace())
            .filter(|entry| !entry.is_empty());
        for (index, entry) in entries.enumerate() {
            let address = normalize_address(entry).ok_or_else(|| {
                anyhow::anyhow!(
                    "CREDITS_TRIAL_BUYERS entry {} is not a 0x-prefixed 20-byte address",
                    index + 1
                )
            })?;
            buyers.insert(address);
        }
        Ok(Self {
            buyers,
            everyone: false,
        })
    }

    /// The same trial open to every wallet (`CREDITS_TRIAL_ALL_BUYERS`).
    pub fn admitting_everyone(self) -> Self {
        Self {
            everyone: true,
            ..self
        }
    }

    /// Whether `signer` (the verified root signer) may get a new credit authorization.
    pub fn admits(&self, signer: &str) -> bool {
        normalize_address(signer)
            .is_some_and(|address| self.everyone || self.buyers.contains(&address))
    }

    /// Whether the trial admits every wallet (`CREDITS_TRIAL_ALL_BUYERS`), whatever its list.
    pub fn admits_everyone(&self) -> bool {
        self.everyone
    }

    /// The listed buyers only: a trial open to every wallet admits more than these (see
    /// [`Self::admits_everyone`]).
    pub fn len(&self) -> usize {
        self.buyers.len()
    }

    /// Whether no buyer is listed. Not "admits no one": a trial open to every wallet may list
    /// none (see [`Self::admits_everyone`]).
    pub fn is_empty(&self) -> bool {
        self.buyers.is_empty()
    }
}

/// A trial open to every buyer (`CREDITS_TRIAL_ALL_BUYERS`) relays for every wallet too
/// (`CREDITS_TRIAL_RELAY_ALL_WALLETS`): otherwise the relay would refuse the purchases of the
/// buyers it doesn't list. Outside a trial both switches are ignored. Names variables only.
pub fn refuse_all_buyers_without_relay(
    trial_mode: bool,
    all_buyers: bool,
    relay_all_wallets: bool,
) -> anyhow::Result<()> {
    if trial_mode && all_buyers && !relay_all_wallets {
        anyhow::bail!(
            "CREDITS_TRIAL_ALL_BUYERS needs CREDITS_TRIAL_RELAY_ALL_WALLETS=true: the relay would refuse the new buyers' purchases"
        );
    }
    Ok(())
}

/// Under a trial the revoker and the relay never sign with one key. The relayer nonce lock
/// (`DirectSigner::with_nonce_lock`) would serialize their sends, but each reads `pending` from
/// its own endpoint (the usage index's RPC and `RPC_ENDPOINT_POLYGON`), which need not agree on a
/// transaction the other just sent, and a revocation stuck at a low fee would hold up every relayed
/// transaction behind its nonce. Compared by the address each key derives (as text when one
/// doesn't parse); never echoed.
pub fn refuse_a_shared_key(revoker: Option<&str>, relayer: Option<&str>) -> anyhow::Result<()> {
    let (Some(revoker), Some(relayer)) = (revoker, relayer) else {
        return Ok(());
    };
    let address = |key: &str| {
        crate::evm::signer::parse_signing_key(key)
            .map(|signer| format!("{:#x}", signer.address()))
            .unwrap_or_else(|_| key.trim().trim_start_matches("0x").to_ascii_lowercase())
    };
    if address(revoker) == address(relayer) {
        anyhow::bail!(
            "CREDITS_TRIAL_MODE needs the revoker and the relay to sign with different keys: CREDITS_REVOKER_KEY_FILE and RELAYER_PRIVATE_KEY_FILE hold the same one"
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "0x00000000000000000000000000000000000000aa";
    const B: &str = "0x00000000000000000000000000000000000000BB";

    #[test]
    fn a_trial_open_to_every_buyer_needs_the_relay_open_to_every_wallet() {
        let why = refuse_all_buyers_without_relay(true, true, false)
            .unwrap_err()
            .to_string();
        assert!(why.contains("CREDITS_TRIAL_RELAY_ALL_WALLETS"), "{why}");
        assert!(refuse_all_buyers_without_relay(true, true, true).is_ok());
        assert!(refuse_all_buyers_without_relay(true, false, false).is_ok());
        assert!(
            refuse_all_buyers_without_relay(true, false, true).is_ok(),
            "a relay open to every wallet needs no trial open to every buyer"
        );
        assert!(
            refuse_all_buyers_without_relay(false, true, false).is_ok(),
            "outside a trial both are ignored"
        );
    }

    #[test]
    fn the_list_is_parsed_deduplicated_and_compared_as_addresses() {
        let trial = TrialBuyers::parse(Some(&format!(
            " {A},{B}\n{} ,",
            A.to_uppercase().replace("0X", "0x")
        )))
        .unwrap();
        assert_eq!(trial.len(), 2);
        assert!(trial.admits(A));
        assert!(trial.admits(&B.to_lowercase()));
        assert!(trial.admits(B));
        assert!(!trial.admits("0x00000000000000000000000000000000000000cc"));
        assert!(!trial.admits("not an address"));
        // Opened to every wallet: any address, still never something that is not one.
        let open = trial.clone().admitting_everyone();
        assert!(open.admits("0x00000000000000000000000000000000000000cc"));
        assert!(!open.admits("not an address"));
        assert!(open.admits_everyone() && !trial.admits_everyone());
        // An open trial may list no one and still admit every wallet: `is_empty` counts the list.
        let unlisted = TrialBuyers::default().admitting_everyone();
        assert!(unlisted.is_empty() && unlisted.admits_everyone() && unlisted.admits(A));
    }

    #[test]
    fn an_empty_or_absent_list_admits_no_one() {
        for raw in [None, Some(""), Some(" , \n")] {
            let trial = TrialBuyers::parse(raw).unwrap();
            assert!(trial.is_empty());
            assert!(!trial.admits(A));
        }
    }

    #[test]
    fn the_revoker_and_the_relay_never_share_a_key() {
        const KEY: &str = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
        const OTHER: &str = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";
        let why = refuse_a_shared_key(Some(KEY), Some(&KEY[2..].to_uppercase()))
            .unwrap_err()
            .to_string();
        assert!(
            why.contains("different keys") && !why.contains(&KEY[2..]),
            "{why}"
        );
        assert!(refuse_a_shared_key(Some(KEY), Some(OTHER)).is_ok());
        assert!(refuse_a_shared_key(Some(KEY), None).is_ok());
        assert!(refuse_a_shared_key(None, Some(KEY)).is_ok());
    }

    #[test]
    fn one_invalid_entry_refuses_the_list_without_echoing_it() {
        let why = TrialBuyers::parse(Some(&format!("{A},0xnot-SECRET")))
            .unwrap_err()
            .to_string();
        assert!(why.contains("entry 2") && !why.contains("SECRET"), "{why}");
    }
}
