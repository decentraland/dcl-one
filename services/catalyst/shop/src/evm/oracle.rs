use alloy_primitives::{Address, U256, address};
use alloy_sol_types::SolCall;
use alloy_sol_types::sol;

use super::errors::ApiError;

pub const MANA_USD_AGGREGATOR_POLYGON: Address =
    address!("0xA1CbF3Fe43BC3501e3Fc4b573e822c70e76A7512");

sol! {
    function latestRoundData() external view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
    function decimals() external view returns (uint8);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ManaUsdRate {
    pub rate_18: U256,
    pub updated_at_s: i64,
}

fn err(msg: impl Into<String>) -> ApiError {
    ApiError::InvalidTransaction(msg.into())
}

pub fn decode_rate_reading(decimals_ret: &[u8], round_ret: &[u8]) -> Result<ManaUsdRate, ApiError> {
    let feed_decimals = decode_decimals(decimals_ret)?;
    decode_round(feed_decimals, round_ret)
}

fn decode_decimals(decimals_ret: &[u8]) -> Result<u8, ApiError> {
    decimalsCall::abi_decode_returns(decimals_ret)
        .map_err(|e| ApiError::RelayerFailed(format!("could not decode decimals(): {e}")))
}

fn decode_round(feed_decimals: u8, round_ret: &[u8]) -> Result<ManaUsdRate, ApiError> {
    let round = latestRoundDataCall::abi_decode_returns(round_ret)
        .map_err(|e| ApiError::RelayerFailed(format!("could not decode latestRoundData(): {e}")))?;
    normalize_rate(feed_decimals, round.answer, round.updatedAt)
}

pub fn normalize_rate(
    feed_decimals: u8,
    answer: alloy_primitives::I256,
    updated_at: U256,
) -> Result<ManaUsdRate, ApiError> {
    if answer.is_negative() || answer.is_zero() {
        return Err(err(format!(
            "MANA/USD aggregator answer {answer} is not a positive rate; refusing"
        )));
    }
    if feed_decimals > 18 {
        return Err(err(format!(
            "MANA/USD aggregator reports {feed_decimals} decimals (>18); refusing"
        )));
    }
    let scale = U256::from(10u64).pow(U256::from(18 - feed_decimals as u64));
    let rate_18 = answer
        .into_raw()
        .checked_mul(scale)
        .ok_or_else(|| err("MANA/USD rate normalization overflowed; refusing"))?;
    let updated_at_s = u64::try_from(updated_at)
        .ok()
        .and_then(|v| i64::try_from(v).ok())
        .ok_or_else(|| {
            err(format!(
                "MANA/USD aggregator updatedAt {updated_at} is not a sane timestamp; refusing"
            ))
        })?;
    Ok(ManaUsdRate {
        rate_18,
        updated_at_s,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::I256;

    fn word(v: U256) -> [u8; 32] {
        v.to_be_bytes::<32>()
    }

    fn encode_round(
        round_id: u64,
        answer: I256,
        started: u64,
        updated: u64,
        in_round: u64,
    ) -> Vec<u8> {
        let mut out = Vec::with_capacity(5 * 32);
        out.extend_from_slice(&word(U256::from(round_id)));
        out.extend_from_slice(&answer.to_be_bytes::<32>());
        out.extend_from_slice(&word(U256::from(started)));
        out.extend_from_slice(&word(U256::from(updated)));
        out.extend_from_slice(&word(U256::from(in_round)));
        out
    }

    fn encode_decimals(d: u8) -> Vec<u8> {
        word(U256::from(d)).to_vec()
    }

    #[test]
    fn chainlink_8_decimal_answer_normalizes_to_18() {
        let decimals_ret = encode_decimals(8);
        let round_ret = encode_round(1, I256::try_from(25_000_000i64).unwrap(), 1_000, 1_000, 1);
        let got = decode_rate_reading(&decimals_ret, &round_ret).unwrap();
        assert_eq!(got.rate_18, U256::from(250_000_000_000_000_000u64));
        assert_eq!(got.updated_at_s, 1_000);
    }

    #[test]
    fn eighteen_decimal_feed_passes_through_unscaled() {
        let got = normalize_rate(
            18,
            I256::try_from(250_000_000_000_000_000u128).unwrap(),
            U256::from(5u64),
        )
        .unwrap();
        assert_eq!(got.rate_18, U256::from(250_000_000_000_000_000u64));
    }

    #[test]
    fn negative_zero_and_wide_decimals_answers_are_refused() {
        assert!(normalize_rate(8, I256::try_from(-1i64).unwrap(), U256::ZERO).is_err());
        assert!(normalize_rate(8, I256::ZERO, U256::ZERO).is_err());
        assert!(normalize_rate(19, I256::ONE, U256::ZERO).is_err());
    }

    #[test]
    fn absurd_updated_at_is_refused_not_wrapped() {
        assert!(normalize_rate(8, I256::ONE, U256::MAX).is_err());
        assert!(normalize_rate(8, I256::ONE, U256::from(u64::MAX)).is_err());
    }

    #[test]
    fn garbage_abi_bytes_are_refused() {
        assert!(decode_rate_reading(&[0u8; 3], &encode_round(1, I256::ONE, 0, 0, 1)).is_err());
        assert!(decode_rate_reading(&encode_decimals(8), &[0u8; 7]).is_err());
    }
}
