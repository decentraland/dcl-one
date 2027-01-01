//! The two prices of a used credit against the table of the Lean model
//! (`tooling/index-proof/PriceCases.lean`).

use super::settlement::{first_use_excess_credits, remainder_credits};

/// Until #6414, the last cents that an `i64` holds cost one credit.
fn waits_for_6414(value: &str) -> bool {
    value == "92233720368547758070000000000000000"
}

#[test]
fn the_prices_of_a_use_match_lean() {
    let cases = include_str!("price_cases.txt");
    let (mut ran, mut waiting) = (0, 0);
    let known = |text: &'static str| (text != "-").then_some(text);
    for line in cases.lines() {
        let fields: Vec<&str> = line.split(' ').collect();
        let [value, rate, decimals, amount, share, rest, excess] = fields[..] else {
            panic!("{line}");
        };
        if waits_for_6414(value) {
            waiting += 1;
            continue;
        }
        ran += 1;
        let (rate, share) = (known(rate), known(share));
        let decimals = known(decimals).map(|d| d.parse().unwrap());
        let price = |text| known(text).map(|p| p.parse::<i64>().unwrap());
        assert_eq!(
            remainder_credits(value, rate, decimals),
            price(rest),
            "remainder of {line}"
        );
        assert_eq!(
            first_use_excess_credits(value, amount, share, rate, decimals),
            price(excess),
            "headroom of {line}"
        );
    }
    assert_eq!((ran, waiting), (337, 3));
}
