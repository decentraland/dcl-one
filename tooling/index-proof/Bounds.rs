// Both networks use whole seconds for the upper bound. Compare the
// production millisecond calculation with an independent integer formula.
#[kani::proof]
fn forward() {
    let (at, time, block): (u64, i64, u64) = kani::any();
    let eth: bool = kani::any();
    let net = if eth {
        ChainNet::Ethereum
    } else {
        ChainNet::Matic
    };
    let n = (i128::from(block) - i128::from(at)).max(0);
    assert_eq!(net.max_block_ms(), if eth { 30_000 } else { 6_000 });
    let expected = i128::from(time) + n * if eth { 30 } else { 6 };
    assert_eq!(
        i128::from(time_at_most(net, (at, time), block)),
        expected.min(i128::from(i64::MAX))
    );
}

#[kani::proof]
fn backward() {
    let (at, time, t): (u64, i64, i64) = kani::any();
    let eth: bool = kani::any();
    let net = if eth {
        ChainNet::Ethereum
    } else {
        ChainNet::Matic
    };
    let n = (i128::from(time) - i128::from(t)).max(0);
    assert_eq!(net.min_block_ms(), if eth { 1000 } else { 500 });
    let expected = i128::from(at) - n * if eth { 1 } else { 2 };
    assert_eq!(
        i128::from(block_at_or_before(net, (at, time), t)),
        expected.max(0)
    );
}
