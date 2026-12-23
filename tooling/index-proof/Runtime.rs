#[kani::proof]
fn generation() {
    let held: i64 = kani::any();
    let current: Option<i64> = kani::any();
    let fence = Fence { generation: held };
    assert_eq!(fence.accepts(current), current.is_some_and(|v| v == held));
}

#[kani::proof]
fn strict() {
    let limit: usize = kani::any();
    let spent: usize = kani::any();
    let cost: usize = kani::any();
    let estimate: usize = kani::any();
    let mut budget = Budget::strict(limit, spent);
    budget.charge(cost);
    let total = spent as u128 + cost as u128;
    assert_eq!(
        budget.remaining() as u128,
        (limit as u128).saturating_sub(total)
    );
    assert_eq!(
        budget.admits(estimate),
        total + estimate.max(1) as u128 <= limit as u128
    );
}

#[kani::proof]
fn first_paid_read() {
    let limit: usize = kani::any();
    let cost: usize = kani::any();
    let estimate: usize = kani::any();
    let mut budget = Budget::fresh(limit);
    budget.charge(0);
    assert!(budget.admits(estimate));
    budget.charge(cost);
    assert_eq!(
        budget.admits(estimate),
        cost == 0 || cost as u128 + estimate.max(1) as u128 <= limit.max(1) as u128
    );
}
