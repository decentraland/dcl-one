-- The contracts and topics a market chain index read its history with, under
-- the name `filter_id` gives them (services/catalyst/shop/src/market/chain_walk.rs).
-- The histories that predate the column were read with the filters named here.
-- A later filter does not change these names. A cursor stays NULL, which the
-- index reports, when no chain is bound to it, or when it holds a Sepolia
-- trade history read without the V1 marketplace.
ALTER TABLE shop.chain_cursor ADD COLUMN IF NOT EXISTS filter text;
UPDATE shop.chain_cursor c SET filter = v.filter
  FROM (VALUES
    ('collections', 1, '8149d30efa937a95d7b16e439df00b80105f6d8066c6eae911a49156e6dfa0fc'),
    ('collections', 137, 'd5b46b46bcdb015bb9ff0972016c74b71af3af1c94b309555883a1febfe3f7ce'),
    ('collections', 80002, '5d3708ee80d253184ddf1daba486832a4d807c9bd713d2272447bd3a6e368a83'),
    ('committee', 137, 'f202d7d245056db0b221bf0b76200f3d8f030f39cf24db25198843c9a22ff53d'),
    ('committee', 80002, '05423cf86bab94509d0f6e819cd897315e7fa66be0f60e476680b4d08d433e0b'),
    ('mana_transfers', 1, '077ed59b9281ad578da39069734a6c4ec2c26e7f8f8f2a4f2e7096b1f2f7de87'),
    ('mana_transfers', 137, '02b5fc82c53e5679a3c444b00c7929b43b9cb219401738190023b72fbe464d3d'),
    ('nft', 1, 'fc6f435c4b22b8042fb0ac70e82f4b051e367a59bc57c48362406f5b500f4a98'),
    ('nft', 137, '0cb75cce66d945333abbeae13fc2af0c2ec7f7724ee1081b2273891231851a24'),
    ('nft', 80002, 'eccdfa1a2148035131e8fe2c333c9ef57290eee3f11847108331c6ea55aac8ef'),
    ('nft', 11155111, 'c1f52679942d575291e0c1e8d5211c22b47dfa2bdc8bb7c951ff7ee2284bf40b'),
    ('rentals', 1, '479a25e3047d668d03239983588de9b90d0b315713e45e484e0f39472a38ca01'),
    ('rentals_sepolia', 11155111, '2d2b567624dd305ef578bea52b24c2f69d0e5566a76a84cd63634ef29684b225'),
    ('sales', 1, '6aab980c168c1bb67d4a119231d5ace9c4f07ff7cf71faab8ed867eeb2bbbcce'),
    ('sales', 137, '73dd079a90b6d7a348b75fa6a1684107eccea21ea99d1654bada346565bb65da'),
    ('sales', 80002, '943faa6df02f27a4250ce7321bfee33122a72e785a4d9161f119f5daf9b5edb6'),
    ('sales', 11155111, '36567369121dd7ec122b52bea526863b4f45c6095c22af28706dd2743cab9eae'),
    ('third_party_registry', 137, '48446d428bdedac4edcf0122b390b08b86f3f700bdba4bd8347451c8ed3e09a8'),
    ('third_party_registry', 80002, '055a4c60a2e5507650688b78ac892a04d7794d975c693ab7036a5b493c6a4fcf'),
    ('trade_events', 1, '4b6499cbd14f722108ec656e6e1b4f3a4ac9d247956ad1252ea3406a488a3bb8'),
    ('trade_events', 137, '4ed41b43843ebccb6dacf62fb1d2d3b034ab11385b58cf3d2db60066b3f06c2c'),
    ('trade_events', 80002, '26f9ea03b833b9002978727fd71b8014d4451aceb14be6a3e62a2aa6e9e86491'),
    ('trade_events', 11155111, '37994ce0c4897140ad2b5b41d3d86028aeb0fdac2636a7a31c503d255f8a660f')
  ) AS v (indexer, chain_id, filter)
 WHERE c.indexer = v.indexer AND c.chain_id = v.chain_id AND c.filter IS NULL
   AND (c.sepolia_trade_v1 OR c.indexer <> 'trade_events' OR c.chain_id <> 11155111);
