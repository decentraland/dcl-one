-- A credit that names a NAME, spent on something other than its route, settles
-- as `spent_elsewhere` (src/credits/settlement.rs): debited as its purchase
-- or remainder, never reported as the NAME it was for. The check is re-created
-- with the wider set, so every settled row still meets it.
ALTER TABLE IF EXISTS credits.usage_settlements DROP CONSTRAINT IF EXISTS usage_settlements_kind_check;
ALTER TABLE IF EXISTS credits.usage_settlements
    ADD CONSTRAINT usage_settlements_kind_check CHECK (kind IN ('purchase', 'remainder', 'name_route_other_credit', 'spent_elsewhere'));
