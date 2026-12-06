-- Account on-sale pages rank source rows by mint time within each seller.
-- A generation can be built while readers continue to use the previous one.
-- The variant selects the admitted trade/ownership sources on the reader's
-- snapshot. Periods belonging to a token in the same variant are disjoint.
CREATE TABLE shop.account_listing_member (
    generation bigint NOT NULL,
    seller text NOT NULL,
    chain_id bigint NOT NULL,
    source_kind text COLLATE "C" NOT NULL,
    variant smallint NOT NULL,
    shard smallint NOT NULL CHECK (shard BETWEEN 0 AND 3),
    contract_address text NOT NULL,
    token_id numeric(78,0) NOT NULL,
    minted_at bigint NOT NULL,
    starts_at timestamp NOT NULL,
    ends_at timestamp NOT NULL CHECK (ends_at > starts_at),
    legacy_sold_at bigint,
    PRIMARY KEY (generation,seller,chain_id,source_kind,variant,shard,contract_address,token_id,starts_at)
);

CREATE TABLE shop.account_listing_head (
    generation bigint NOT NULL,
    seller text NOT NULL,
    chain_id bigint NOT NULL,
    source_kind text COLLATE "C" NOT NULL,
    variant smallint NOT NULL,
    shard smallint NOT NULL CHECK (shard BETWEEN 0 AND 3),
    starts_at timestamp NOT NULL,
    members bigint NOT NULL CHECK (members >= 0),
    first_keys jsonb NOT NULL,
    PRIMARY KEY (generation,seller,chain_id,source_kind,variant,shard,starts_at)
);

-- Sweep a changed shard in boundary order. The working index holds exactly
-- the live tokens at a boundary; its first 24 keys and the uncapped count
-- are sufficient to merge an Account page. Expiries precede activations at
-- the same instant, including a change to the mint time of the same token.
CREATE FUNCTION shop.account_listing_rank(
    gen bigint, holder text, chain bigint, kind text, admitted smallint, bucket smallint
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
    edge record;
    previous_at timestamp;
    balance bigint := 0;
BEGIN
    IF to_regclass('pg_temp.account_listing_rank_live') IS NULL THEN
        CREATE TEMP TABLE account_listing_rank_live (
        contract_address text NOT NULL, token_id numeric NOT NULL, minted_at bigint NOT NULL, legacy_sold_at bigint,
        PRIMARY KEY (contract_address, token_id)
    ) ON COMMIT DROP;
        CREATE INDEX account_listing_rank_live_order ON pg_temp.account_listing_rank_live
        (minted_at DESC,contract_address,token_id);
    ELSE
        DELETE FROM pg_temp.account_listing_rank_live;
    END IF;
    -- Edges that disappeared must also disappear from predecessor lookups.
    WITH edges AS MATERIALIZED (
        SELECT DISTINCT t.at
        FROM shop.account_listing_member m
        CROSS JOIN LATERAL (VALUES (m.starts_at),(m.ends_at)) t(at)
        WHERE (m.generation,m.seller,m.chain_id,m.source_kind,m.variant,m.shard)
            = (gen,holder,chain,kind,admitted,bucket)
    )
    DELETE FROM shop.account_listing_head h
    WHERE (h.generation,h.seller,h.chain_id,h.source_kind,h.variant,h.shard)
        = (gen,holder,chain,kind,admitted,bucket)
      AND NOT EXISTS (SELECT FROM edges e WHERE e.at = h.starts_at);

    FOR edge IN
        SELECT e.at,e.delta,m.contract_address,m.token_id,m.minted_at,m.legacy_sold_at
        FROM shop.account_listing_member m
        CROSS JOIN LATERAL (VALUES (m.starts_at,1),(m.ends_at,-1)) e(at,delta)
        WHERE (m.generation,m.seller,m.chain_id,m.source_kind,m.variant,m.shard)
            = (gen,holder,chain,kind,admitted,bucket)
          AND e.at < 'infinity'::timestamp
        UNION ALL SELECT 'infinity'::timestamp,0,NULL,NULL,NULL,NULL
        ORDER BY 1,2,3,4
    LOOP
        IF previous_at IS NOT NULL AND previous_at <> edge.at THEN
            INSERT INTO shop.account_listing_head AS h
            SELECT gen,holder,chain,kind,admitted,bucket,previous_at,balance,
                   coalesce(jsonb_agg(jsonb_build_array(k.minted_at,k.contract_address,k.token_id::text,k.legacy_sold_at)
                       ORDER BY k.minted_at DESC,k.contract_address,k.token_id),'[]'::jsonb)
            FROM (SELECT * FROM pg_temp.account_listing_rank_live
                  ORDER BY minted_at DESC,contract_address,token_id LIMIT 24) k
            ON CONFLICT (generation,seller,chain_id,source_kind,variant,shard,starts_at)
            DO UPDATE SET members=excluded.members,first_keys=excluded.first_keys
            WHERE (h.members,h.first_keys) IS DISTINCT FROM (excluded.members,excluded.first_keys);
        END IF;
        IF edge.delta = 1 THEN
            INSERT INTO pg_temp.account_listing_rank_live VALUES (edge.contract_address,edge.token_id,edge.minted_at,edge.legacy_sold_at);
        ELSIF edge.delta = -1 THEN
            DELETE FROM pg_temp.account_listing_rank_live
            WHERE contract_address=edge.contract_address AND token_id=edge.token_id;
        END IF;
        balance := balance + edge.delta;
        previous_at := edge.at;
    END LOOP;
END
$$;

-- Deployment constants and the local mirror age are pinned to a publication.
-- An absent mirror age admits every mirrored copy (the mirror pass gates reads).
CREATE TABLE shop.account_listing_generation (
    generation bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    registrar text NOT NULL,
    land_registry text NOT NULL,
    estate_registry text NOT NULL,
    rentals_venue text NOT NULL,
    mirror_age interval CHECK (mirror_age >= interval '0'),
    baseline_complete boolean NOT NULL DEFAULT false,
    copied_tokens bigint NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);
CREATE TABLE shop.account_listing_venue (
    generation bigint NOT NULL REFERENCES shop.account_listing_generation ON DELETE CASCADE,
    chain_id bigint NOT NULL,
    address text NOT NULL,
    requires_digest boolean NOT NULL,
    PRIMARY KEY (generation,chain_id,address)
);

CREATE TABLE shop.account_listing_state (
    singleton boolean PRIMARY KEY CHECK (singleton),
    active_generation bigint REFERENCES shop.account_listing_generation,
    building_generation bigint REFERENCES shop.account_listing_generation,
    serving boolean NOT NULL DEFAULT false,
    version bigint NOT NULL DEFAULT 0,
    CHECK (NOT serving OR active_generation IS NOT NULL)
);

-- A writer with an older repeatable-read snapshot must see a row to lock
-- or be aborted when capture is first enabled.
INSERT INTO shop.account_listing_state (singleton) VALUES (true) ON CONFLICT DO NOTHING;

-- OPEN v3 winners. Membership combines these spans with legacy eligibility;
-- wire enrichment reads them at the original request timestamp, which can
-- differ from the millisecond clock used to select the page.
CREATE TABLE shop.account_listing_winner (
    generation bigint NOT NULL,
    network text NOT NULL,
    contract_address text NOT NULL,
    token_id numeric(78,0) NOT NULL,
    signer text NOT NULL,
    starts_at timestamp NOT NULL,
    ends_at timestamp NOT NULL CHECK (ends_at > starts_at),
    trade_id uuid NOT NULL,
    marketplace_address text NOT NULL,
    price numeric(78,0) NOT NULL,
    payee text,
    created_at timestamp NOT NULL,
    expires_at timestamp NOT NULL,
    PRIMARY KEY (generation,network,contract_address,token_id,signer,starts_at)
);

CREATE FUNCTION shop.account_listing_expiry(ms bigint) RETURNS timestamp
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
BEGIN
    RETURN timestamp 'epoch' + (ms / 86400000)::integer * interval '1 day'
        + (ms % 86400000)::integer * interval '1 millisecond';
EXCEPTION WHEN datetime_field_overflow OR numeric_value_out_of_range THEN
    RETURN CASE WHEN ms < 0 THEN '-infinity'::timestamp ELSE 'infinity'::timestamp END;
END
$$;

-- Trade activation and expiry columns use timestamp(3). Their boundaries
-- already fall on whole milliseconds for both clocks. The inclusive mirror
-- cutoff uses the original request timestamp and can fall between them.
-- Evaluate the structural listing rules for one token. Freshness of the
-- trade and ownership cursors selects a variant on the reader's snapshot.
-- Verify all three kinds of tail event even when the tail is empty.
CREATE FUNCTION shop.account_listing_offers(gen bigint, net text, addr text, tok numeric)
RETURNS TABLE (signer text,starts_at timestamp,ends_at timestamp,trade_id uuid,
               marketplace_address text,price numeric,payee text,created_at timestamp,expires_at timestamp)
LANGUAGE sql STABLE AS $$
    SELECT t.signer::text,t.effective_since,
           least(t.expires_at, CASE WHEN t.mirrored_from IS NOT NULL AND g.mirror_age IS NOT NULL
                                    THEN t.mirrored_at + g.mirror_age + interval '1 microsecond' END),
           t.id,t.contract::text,p.amount,recv.beneficiary::text,t.created_at,t.expires_at
    FROM shop.account_listing_generation g
    JOIN shop.trade_assets sent ON sent.contract_address=addr AND sent.direction='sent' AND sent.asset_type=3
    JOIN shop.trade_assets_erc721 nft ON nft.asset_id=sent.id AND nft.token_id=tok::text
    JOIN shop.trades t ON t.id=sent.trade_id AND lower(t.network)=net AND t.type='public_nft_order'
    JOIN shop.account_listing_venue v ON v.generation=g.generation AND v.chain_id=t.chain_id AND v.address=lower(t.contract)
    JOIN shop.chain_cursor tc ON tc.indexer='trade_events' AND tc.network=net AND tc.chain_id=t.chain_id
    JOIN shop.trade_chain_state st ON st.trade_id=t.id AND st.network=net
    JOIN shop.trade_assets recv ON recv.trade_id=t.id AND recv.direction='received' AND recv.asset_type IN (1,2)
    JOIN shop.trade_assets_erc20 p ON p.asset_id=recv.id
    WHERE g.generation=gen AND net IN ('matic','ethereum') AND t.chain_id=CASE net WHEN 'ethereum' THEN 1 ELSE 137 END
      AND (t.mirrored_from IS NULL OR g.mirror_age IS NULL OR t.mirrored_at IS NOT NULL)
      AND tok >= 0 AND NOT EXISTS (SELECT FROM shop.trade_assets a WHERE a.trade_id=t.id
                                    AND a.direction='sent' AND a.id<>sent.id)
      AND NOT EXISTS (SELECT FROM shop.trade_assets_item i WHERE i.asset_id=sent.id
                       AND i.item_id !~ '^(0|[1-9][0-9]{0,77})$')
      AND st.status='open' AND st.digest_failed_at IS NULL AND (NOT v.requires_digest OR st.digest IS NOT NULL)
      AND st.folded_block BETWEEN 0 AND tc.folded_block
      AND NOT EXISTS (SELECT FROM shop.trade_cancellations c WHERE c.target_hashed_signature=t.hashed_signature)
      AND NOT EXISTS (SELECT FROM shop.trade_event e WHERE e.network=net AND e.marketplace_address=v.address
          AND e.block_number>tc.folded_block AND e.hashed_signature IN (t.hashed_signature,st.digest)
          AND ((e.kind='traded' AND e.signer=t.signer) OR (e.kind='signature_cancelled' AND e.caller=t.signer)))
      AND NOT EXISTS (SELECT FROM shop.trade_event e WHERE e.network=net AND e.marketplace_address=v.address
          AND e.block_number>tc.folded_block AND e.kind='signer_index_increased' AND e.new_index IS NOT NULL AND e.caller=t.signer)
      AND NOT EXISTS (SELECT FROM shop.trade_event e WHERE e.network=net AND e.marketplace_address=v.address
          AND e.block_number>tc.folded_block AND e.kind='contract_index_increased' AND e.new_index IS NOT NULL)
      AND CASE WHEN net='ethereum' AND addr IN (g.land_registry,g.estate_registry) THEN
          EXISTS (SELECT FROM land_authz.index_cursor c JOIN land_authz.token_right n
                    ON n.token_address=addr AND n.token_id=tok AND n.owner=lower(t.signer)
                  WHERE c.network='ethereum-mainnet' AND c.land_registry=g.land_registry AND c.estate_registry=g.estate_registry
                    AND n.updated_block<=c.folded_block AND NOT EXISTS (SELECT FROM land_authz.authz_event e
                        WHERE e.token_address=addr AND e.token_id=tok AND e.kind='transfer' AND e.block_number>c.folded_block))
      ELSE
          -- Testnet LAND registries are reserved by the common listing
          -- predicate, and cannot be backed by the mainnet LAND fold.
          (net<>'ethereum' OR addr NOT IN ('0x42f4ba48791e2de32f5fbf553441c2672864bb33','0x369a7fbe718c870c79f99fb423882e8dd8b20486'))
          AND EXISTS (SELECT FROM shop.chain_cursor c JOIN shop.nft n
                      ON n.network=c.network AND n.contract_address=addr AND n.token_id=tok AND n.owner=lower(t.signer)
                      WHERE c.indexer='nft' AND c.network=net AND n.transferred_block<=c.folded_block
                        AND NOT EXISTS (SELECT FROM shop.nft_event e WHERE e.network=net AND e.contract_address=addr
                                        AND e.token_id=tok AND e.kind='transfer' AND e.block_number>c.folded_block)
                        AND NOT EXISTS (SELECT FROM shop.nft_contract w WHERE w.network=net AND w.contract_address=addr
                           AND (w.refold_owed OR (w.backfill_from_block IS NOT NULL AND
                               coalesce(w.backfilled_to_block,w.backfill_from_block-1)<w.walked_from_block-1))))
      END
$$;

CREATE FUNCTION shop.account_listing_refresh_winners(gen bigint, net text, addr text, tok numeric)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM shop.account_listing_winner w WHERE
        (w.generation,w.network,w.contract_address,w.token_id)=(gen,net,addr,tok);
    INSERT INTO shop.account_listing_winner
    WITH offers AS MATERIALIZED (
        SELECT * FROM shop.account_listing_offers(gen,net,addr,tok) WHERE ends_at>starts_at
    ), edges AS (
        SELECT signer,starts_at AS at FROM offers UNION SELECT signer,ends_at FROM offers
    ), spans AS (
        SELECT signer,at,lead(at) OVER (PARTITION BY signer ORDER BY at) AS until FROM edges
    )
    SELECT gen,net,addr,tok,s.signer,s.at,s.until,w.trade_id,w.marketplace_address,w.price,w.payee,w.created_at,w.expires_at
    FROM spans s CROSS JOIN LATERAL (
        SELECT o.* FROM offers o WHERE o.signer=s.signer AND o.starts_at<=s.at AND o.ends_at>s.at
        ORDER BY o.created_at DESC,o.trade_id::text,o.price,o.payee LIMIT 1
    ) w WHERE s.until IS NOT NULL;
END
$$;

-- An arrival contributes to the global custody lag check even when its
-- parcel has never been rented and has no listing. lessor is present only
-- for a currently attributable, folded rental.
CREATE TABLE shop.account_listing_custody (
    generation bigint NOT NULL, contract_address text NOT NULL, token_id numeric(78,0) NOT NULL,
    arrival_block bigint NOT NULL, lessor text,
    PRIMARY KEY (generation,contract_address,token_id)
);
CREATE INDEX account_listing_latest_arrival ON shop.account_listing_custody (generation,arrival_block DESC);

CREATE FUNCTION shop.account_listing_refresh_custody(gen bigint, addr text, tok numeric)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM shop.account_listing_custody c
    WHERE (c.generation,c.contract_address,c.token_id)=(gen,addr,tok);
    INSERT INTO shop.account_listing_custody
    SELECT gen,addr,tok,a.block_number,
           CASE WHEN e.kind='rented' AND (e.block_number,e.log_index)>=(a.block_number,a.log_index)
                THEN e.signer END
    FROM shop.account_listing_generation g
    JOIN land_authz.token_right tr ON tr.token_address=addr AND tr.token_id=tok AND tr.owner=g.rentals_venue
    JOIN land_authz.index_cursor lc ON lc.network='ethereum-mainnet'
    CROSS JOIN LATERAL (
        SELECT l.block_number,l.log_index FROM land_authz.authz_event l
        WHERE l.token_address=addr AND l.token_id=tok AND l.kind='transfer' AND l.block_number<=lc.folded_block
        ORDER BY l.block_number DESC,l.log_index DESC LIMIT 1
    ) a
    LEFT JOIN LATERAL (
        SELECT r.kind,r.signer,r.block_number,r.log_index FROM shop.rental_event r
        JOIN shop.chain_cursor rc ON rc.indexer='rentals' AND rc.network='ethereum' AND r.block_number<=rc.folded_block
        WHERE r.network='ethereum' AND r.rentals_address=g.rentals_venue AND r.contract_address=addr AND r.token_id=tok
          AND r.kind IN ('rented','claimed') ORDER BY r.block_number DESC,r.log_index DESC LIMIT 1
    ) e ON true
    WHERE g.generation=gen AND addr IN (g.land_registry,g.estate_registry);
END
$$;

CREATE FUNCTION shop.account_listing_candidates(gen bigint, net text, addr text, tok numeric)
RETURNS TABLE(source_kind text,owner_key text,minted_at bigint)
LANGUAGE sql STABLE AS $$
    SELECT 'collection',n.owner::text,n.minted_at FROM shop.nft n
    JOIN shop.collections c USING(network,contract_address)
    JOIN shop.items i ON i.network=n.network AND i.contract_address=n.contract_address AND i.item_id=n.item_id
    JOIN shop.account_listing_generation g ON g.generation=gen AND n.contract_address<>g.registrar
    WHERE net='matic' AND n.network=net AND n.contract_address=addr AND n.token_id=tok AND n.owner IS NOT NULL
    UNION ALL
    SELECT 'collection',n.owner::text,n.minted_at FROM shop.nft n
    JOIN shop.collections c USING(network,contract_address)
    JOIN shop.items i ON i.urn=c.urn||':'||n.wearable_id
    JOIN shop.account_listing_generation g ON g.generation=gen AND n.contract_address<>g.registrar
    WHERE net='ethereum' AND n.network=net AND n.contract_address=addr AND n.token_id=tok AND n.owner IS NOT NULL
    UNION ALL
    SELECT 'name',n.owner::text,n.minted_at FROM shop.nft n JOIN shop.account_listing_generation g
         ON g.generation=gen AND n.contract_address=g.registrar
    WHERE net='ethereum' AND n.network=net AND n.contract_address=addr AND n.token_id=tok AND n.owner IS NOT NULL
    UNION ALL
    SELECT 'land',tr.owner::text,coalesce(m.block_time,0) FROM land_authz.token_right tr
    JOIN shop.account_listing_generation g ON g.generation=gen AND tr.token_address IN (g.land_registry,g.estate_registry)
    LEFT JOIN LATERAL (SELECT e.block_time FROM land_authz.authz_event e
                       WHERE e.token_address=addr AND e.token_id=tok AND e.kind='transfer'
                       ORDER BY e.block_number,e.log_index LIMIT 1) m ON true
    WHERE net='ethereum' AND tr.token_address=addr AND tr.token_id=tok AND tr.owner IS NOT NULL
$$;

CREATE TABLE shop.account_listing_rank_queue (
    generation bigint NOT NULL, seller text NOT NULL, chain_id bigint NOT NULL,
    source_kind text COLLATE "C" NOT NULL, variant smallint NOT NULL, shard smallint NOT NULL,
    PRIMARY KEY(generation,seller,chain_id,source_kind,variant,shard)
);
CREATE INDEX account_listing_member_token ON shop.account_listing_member(generation,chain_id,contract_address,token_id);

-- Variant bits are NFT-backed v3 (1), LAND-backed v3 (2), and the admitted
-- lessor attribution (4). A token always has the same backing class, even
-- when two source rows identify it. Each reader selects one variant.
CREATE FUNCTION shop.account_listing_refresh_member(gen bigint, net text, addr text, tok numeric, enqueue boolean DEFAULT true)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
    chain bigint := CASE net WHEN 'matic' THEN 137 WHEN 'ethereum' THEN 1 END;
    bucket smallint := ((hashtextextended(addr||'/'||tok::text,0) & 3)::smallint);
BEGIN
    WITH owners AS MATERIALIZED (
        SELECT source_kind,owner_key,minted_at FROM shop.account_listing_candidates(gen,net,addr,tok)
    ), periods AS (
        SELECT o.seller AS signer,tsrange('-infinity',shop.account_listing_expiry(o.expires_at),'[)') AS span,0 AS backing
        FROM shop.nft_order o WHERE o.network=net AND o.contract_address=addr AND o.token_id=tok AND o.status='open'
        UNION ALL
        SELECT w.signer,tsrange(w.starts_at,w.ends_at,'[)'),
               CASE WHEN net='ethereum' AND addr IN (g.land_registry,g.estate_registry) THEN 2 ELSE 1 END
        FROM shop.account_listing_winner w JOIN shop.account_listing_generation g ON g.generation=w.generation
        WHERE (w.generation,w.network,w.contract_address,w.token_id)=(gen,net,addr,tok)
    ), per_owner AS (
        SELECT o.source_kind,o.owner_key,o.minted_at,v.n::smallint AS variant,range_agg(p.span) AS spans
        FROM owners o JOIN periods p ON p.signer=o.owner_key
        CROSS JOIN LATERAL unnest(CASE
            WHEN o.source_kind='land' THEN ARRAY[0,2,4,6]
            WHEN net='ethereum' AND o.source_kind='collection' THEN ARRAY[0,1,2,3]
            ELSE ARRAY[0,1] END) v(n)
        WHERE p.backing=0 OR (v.n & p.backing)<>0
        GROUP BY o.source_kind,o.owner_key,o.minted_at,v.n
    ), attributed AS (
        SELECT source_kind,owner_key AS seller,minted_at,variant,spans FROM per_owner
        UNION ALL
        SELECT o.source_kind,c.lessor,o.minted_at,o.variant,o.spans FROM per_owner o
        JOIN shop.account_listing_custody c ON (c.generation,c.contract_address,c.token_id)=(gen,addr,tok)
        WHERE o.source_kind='land' AND (o.variant & 4)<>0 AND c.lessor<>o.owner_key
    ), desired AS MATERIALIZED (
        SELECT gen AS generation,seller,chain AS chain_id,source_kind,variant,bucket AS shard,addr AS contract_address,
               tok AS token_id,minted_at,lower(span) AS starts_at,upper(span) AS ends_at,
               CASE WHEN source_kind='land' THEN (SELECT max(e.block_time) FROM shop.nft_event e
                   WHERE e.network='ethereum' AND e.contract_address=addr AND e.token_id=tok
                     AND e.kind='order_successful') END AS legacy_sold_at
        FROM attributed CROSS JOIN LATERAL unnest(spans) span
    ), removed AS (
        DELETE FROM shop.account_listing_member m
        WHERE (m.generation,m.chain_id,m.contract_address,m.token_id)=(gen,chain,addr,tok)
          AND NOT EXISTS (SELECT FROM desired d
              WHERE (d.seller,d.source_kind,d.variant,d.starts_at)=(m.seller,m.source_kind,m.variant,m.starts_at))
        RETURNING generation,seller,chain_id,source_kind,variant,shard
    ), changed AS (
        INSERT INTO shop.account_listing_member AS m SELECT * FROM desired
        ON CONFLICT (generation,seller,chain_id,source_kind,variant,shard,contract_address,token_id,starts_at)
        DO UPDATE SET ends_at=excluded.ends_at,minted_at=excluded.minted_at,legacy_sold_at=excluded.legacy_sold_at
        WHERE (m.ends_at,m.minted_at,m.legacy_sold_at) IS DISTINCT FROM
              (excluded.ends_at,excluded.minted_at,excluded.legacy_sold_at)
        RETURNING generation,seller,chain_id,source_kind,variant,shard
    )
    INSERT INTO shop.account_listing_rank_queue SELECT * FROM removed WHERE enqueue UNION SELECT * FROM changed WHERE enqueue
    ON CONFLICT DO NOTHING;
END
$$;

-- Source identities survive moves and deletes, including trades that
-- currently fail an eligibility check. Read both the old dependency and the
-- current source under the same publication fence.
CREATE TABLE shop.account_listing_reference (
    generation bigint NOT NULL, kind text NOT NULL, dependency jsonb NOT NULL,
    network text NOT NULL, contract_address text NOT NULL, token_id numeric(78,0) NOT NULL,
    PRIMARY KEY (generation,kind,dependency,network,contract_address,token_id)
);
CREATE INDEX account_listing_reference_token ON shop.account_listing_reference(generation,network,contract_address,token_id);

CREATE VIEW shop.account_listing_trade_token AS
SELECT t.id AS trade_id,lower(t.network) AS network,s.contract_address::text AS contract_address,
       CASE WHEN n.token_id ~ '^(0|[1-9][0-9]{0,77})$' THEN n.token_id::numeric END AS token_id,
       n.token_id AS token_text,t.hashed_signature,t.signer,t.contract
FROM shop.trades t JOIN shop.trade_assets s ON s.trade_id=t.id AND s.direction='sent'
JOIN shop.trade_assets_erc721 n ON n.asset_id=s.id
WHERE t.type='public_nft_order' AND lower(t.network) IN ('ethereum','matic');

-- Only currently relevant tokens need a crossing proof when a fold moves.
-- The frontier is sought by network and height even on an otherwise empty
-- block; full network enumeration is reserved for replacement/reset.
CREATE TABLE shop.account_listing_height (
    generation bigint NOT NULL, indexer text NOT NULL, network text NOT NULL, height bigint NOT NULL,
    contract_address text NOT NULL, token_id numeric(78,0) NOT NULL,
    PRIMARY KEY (generation,indexer,network,height,contract_address,token_id)
);
CREATE INDEX account_listing_height_token ON shop.account_listing_height(generation,network,contract_address,token_id);

CREATE FUNCTION shop.account_listing_refresh_references(gen bigint, net text, addr text, tok numeric)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM shop.account_listing_reference r
    WHERE (r.generation,r.network,r.contract_address,r.token_id)=(gen,net,addr,tok);
    INSERT INTO shop.account_listing_reference
    WITH trades AS MATERIALIZED (
        SELECT k.trade_id AS id,k.hashed_signature,k.signer,k.contract,s.digest
        FROM shop.account_listing_trade_token k
        LEFT JOIN shop.trade_chain_state s ON s.trade_id=k.trade_id AND s.network=net
        -- Seek the ERC-721 text index. Keep only canonical source IDs and
        -- normalize the numeric lookup key so that 7.0 also finds 7.
        WHERE (k.network,k.contract_address,k.token_text)=(net,addr,trim_scale(tok)::text)
          AND k.token_id IS NOT NULL
    ), refs(kind,dependency) AS (
        SELECT 'trade',to_jsonb(id) FROM trades
        UNION ALL SELECT 'asset',to_jsonb(a.id) FROM trades t JOIN shop.trade_assets a ON a.trade_id=t.id
        UNION ALL SELECT 'signature',to_jsonb(hashed_signature) FROM trades
        UNION ALL SELECT 'signature',to_jsonb(digest) FROM trades WHERE digest IS NOT NULL
        UNION ALL SELECT 'venue',jsonb_build_array(net,lower(contract)) FROM trades
        UNION ALL SELECT 'signer',jsonb_build_array(net,lower(contract),signer) FROM trades
        UNION ALL SELECT 'collection',jsonb_build_array(net,addr) WHERE EXISTS(SELECT FROM trades)
            OR EXISTS(SELECT FROM shop.nft_order o WHERE (o.network,o.contract_address,o.token_id)=(net,addr,tok)
                      AND o.status='open')
        UNION ALL SELECT 'urn',to_jsonb(c.urn||':'||n.wearable_id) FROM shop.nft n
            JOIN shop.collections c USING(network,contract_address)
            WHERE net='ethereum' AND (n.network,n.contract_address,n.token_id)=(net,addr,tok)
              AND c.urn IS NOT NULL AND n.wearable_id IS NOT NULL
              AND (EXISTS(SELECT FROM trades) OR EXISTS(SELECT FROM shop.nft_order o
                  WHERE (o.network,o.contract_address,o.token_id)=(net,addr,tok) AND o.status='open'))
    )
    SELECT DISTINCT gen,kind,dependency,net,addr,tok FROM refs;
    DELETE FROM shop.account_listing_height h
    WHERE (h.generation,h.network,h.contract_address,h.token_id)=(gen,net,addr,tok);
    INSERT INTO shop.account_listing_height
    WITH watched AS (
        SELECT FROM shop.account_listing_reference r WHERE r.generation=gen AND r.network=net
          AND r.contract_address=addr AND r.token_id=tok AND r.kind='trade' LIMIT 1
    ), custody AS (
        SELECT FROM land_authz.token_right tr JOIN shop.account_listing_generation g
        ON g.generation=gen AND tr.owner=g.rentals_venue AND addr IN (g.land_registry,g.estate_registry)
        WHERE net='ethereum' AND tr.token_address=addr AND tr.token_id=tok
    ), edges(idx,h) AS (
        SELECT 'nft',n.transferred_block FROM shop.nft n WHERE n.network=net AND n.contract_address=addr AND n.token_id=tok
            AND EXISTS(SELECT FROM watched)
        UNION ALL SELECT 'nft',max(e.block_number) FROM shop.nft_event e WHERE e.network=net
            AND e.contract_address=addr AND e.token_id=tok AND e.kind='transfer' AND EXISTS(SELECT FROM watched)
        UNION ALL SELECT 'land',tr.updated_block FROM land_authz.token_right tr WHERE net='ethereum' AND
            tr.token_address=addr AND tr.token_id=tok AND EXISTS(SELECT FROM watched)
        UNION ALL SELECT 'land',e.block_number FROM land_authz.authz_event e WHERE net='ethereum'
            AND e.token_address=addr AND e.token_id=tok AND e.kind='transfer'
            AND (EXISTS(SELECT FROM watched) OR EXISTS(SELECT FROM custody))
        UNION ALL SELECT 'rentals',e.block_number FROM shop.rental_event e WHERE e.network=net AND e.contract_address=addr
            AND e.token_id=tok AND e.kind IN ('rented','claimed') AND EXISTS(SELECT FROM custody)
        UNION ALL SELECT 'trade_events',st.folded_block FROM shop.account_listing_reference r
            JOIN shop.trade_chain_state st ON st.trade_id=CASE WHEN r.kind='trade' THEN (r.dependency#>>'{}')::uuid END
            WHERE (r.generation,r.network,r.contract_address,r.token_id,r.kind)=(gen,net,addr,tok,'trade')
    )
    SELECT DISTINCT gen,idx,net,h,addr,tok FROM edges WHERE h IS NOT NULL;
END
$$;

CREATE TABLE shop.account_listing_change (
    writer xid8 NOT NULL, kind text NOT NULL, dependency jsonb NOT NULL,
    PRIMARY KEY(writer,kind,dependency)
);
CREATE TABLE shop.account_listing_backfill_delta (
    generation bigint NOT NULL, kind text NOT NULL, dependency jsonb NOT NULL,
    PRIMARY KEY(generation,kind,dependency)
);

-- Enumerate only listing or escrow keys. Source changes can create a newly
-- eligible candidate that has no stored reference, so backfills and fenced
-- dependency expansion also read these live keys.
CREATE FUNCTION shop.account_listing_keys(gen bigint, net text, addr text DEFAULT NULL)
RETURNS TABLE(network text,contract_address text,token_id numeric)
LANGUAGE sql STABLE AS $$
    SELECT o.network,o.contract_address::text,o.token_id FROM shop.nft_order o WHERE o.network=net
        AND o.status='open' AND (addr IS NULL OR o.contract_address=addr)
    UNION
    SELECT k.network,k.contract_address,k.token_id FROM shop.account_listing_trade_token k WHERE k.network=net
        AND k.token_id IS NOT NULL AND (addr IS NULL OR k.contract_address=addr)
    UNION
    SELECT net,t.token_address::text,t.token_id FROM land_authz.token_right t JOIN shop.account_listing_generation g
        ON g.generation=gen AND t.owner=g.rentals_venue AND t.token_address IN (g.land_registry,g.estate_registry)
        WHERE net='ethereum' AND (addr IS NULL OR t.token_address=addr)
    UNION
    SELECT r.network,r.contract_address,r.token_id FROM shop.account_listing_reference r WHERE r.generation=gen
        AND r.network=net AND r.kind='collection' AND (addr IS NULL OR r.contract_address=addr)
    UNION
    SELECT net,c.contract_address,c.token_id FROM shop.account_listing_custody c
        WHERE c.generation=gen AND net='ethereum' AND (addr IS NULL OR c.contract_address=addr)
$$;

CREATE FUNCTION shop.account_listing_trade_keys(dep_kind text, dep jsonb)
RETURNS TABLE(network text,contract_address text,token_id numeric)
LANGUAGE sql STABLE AS $$
    WITH trades(id) AS (
        SELECT CASE WHEN dep_kind='trade' THEN (dep#>>'{}')::uuid END WHERE dep_kind='trade'
        UNION ALL SELECT a.trade_id FROM shop.trade_assets a WHERE a.id=CASE WHEN dep_kind='asset' THEN (dep#>>'{}')::uuid END
        UNION ALL SELECT t.id FROM shop.trades t WHERE dep_kind='signature' AND t.hashed_signature=dep#>>'{}'
        UNION ALL SELECT s.trade_id FROM shop.trade_chain_state s WHERE dep_kind='signature' AND s.digest=dep#>>'{}'
        UNION ALL SELECT t.id FROM shop.trades t WHERE dep_kind IN ('signer','venue') AND lower(t.network)=dep->>0
                AND lower(t.contract)=dep->>1 AND (dep_kind='venue' OR t.signer=dep->>2)
    )
    SELECT k.network,k.contract_address,k.token_id FROM trades t JOIN shop.account_listing_trade_token k ON k.trade_id=t.id
    WHERE k.token_id IS NOT NULL
$$;

-- A folded cursor change affects identities whose proof crossed that height,
-- irrespective of the order in which the source and cursor writes committed.
CREATE FUNCTION shop.account_listing_height_keys(gen bigint, dep jsonb)
RETURNS TABLE(network text,contract_address text,token_id numeric)
LANGUAGE plpgsql STABLE AS $$
DECLARE
    idx text := dep->>0;
    net text := dep->>1;
    lo bigint := least((dep->>2)::bigint,(dep->>3)::bigint);
    hi bigint := greatest((dep->>2)::bigint,(dep->>3)::bigint);
BEGIN
    IF dep->>2 IS NULL OR dep->>3 IS NULL OR hi-lo>8192 THEN
        RETURN QUERY SELECT k.* FROM shop.account_listing_keys(gen,net) k;
    ELSE
        RETURN QUERY SELECT h.network,h.contract_address,h.token_id FROM shop.account_listing_height h
            WHERE (h.generation,h.indexer,h.network)=(gen,idx,net) AND h.height>lo AND h.height<=hi;
        IF idx='trade_events' THEN
            RETURN QUERY
                WITH events(kind,dependency) AS (
                    SELECT DISTINCT CASE e.kind WHEN 'contract_index_increased' THEN 'venue'
                        WHEN 'signer_index_increased' THEN 'signer' ELSE 'signature' END,
                        CASE e.kind WHEN 'contract_index_increased' THEN jsonb_build_array(net,e.marketplace_address)
                        WHEN 'signer_index_increased' THEN jsonb_build_array(net,e.marketplace_address,e.caller)
                        ELSE to_jsonb(e.hashed_signature) END
                    FROM shop.trade_event e WHERE e.network=net AND e.block_number>lo AND e.block_number<=hi
                ) SELECT r.network,r.contract_address,r.token_id FROM events e JOIN shop.account_listing_reference r
                  ON (r.generation,r.kind,r.dependency)=(gen,e.kind,e.dependency);
        END IF;
    END IF;
END
$$;

CREATE FUNCTION shop.account_listing_affected(gen bigint, dep_kind text, dep jsonb)
RETURNS TABLE(network text,contract_address text,token_id numeric)
LANGUAGE plpgsql STABLE AS $$
BEGIN
    IF dep_kind='token' THEN
        RETURN QUERY SELECT dep->>0,dep->>1,(dep->>2)::numeric;
        RETURN;
    END IF;
    RETURN QUERY SELECT r.network,r.contract_address,r.token_id FROM shop.account_listing_reference r
                 WHERE (r.generation,r.kind,r.dependency)=(gen,dep_kind,dep);
    IF dep_kind='collection' THEN
        RETURN QUERY SELECT k.* FROM shop.account_listing_keys(gen,dep->>0,dep->>1) k;
    ELSIF dep_kind='urn' THEN
        RETURN QUERY SELECT k.* FROM shop.collections c
        CROSS JOIN LATERAL shop.account_listing_keys(gen,'ethereum',c.contract_address) k
        WHERE c.network='ethereum' AND starts_with(dep#>>'{}',c.urn||':');
    ELSIF dep_kind='height' THEN
        RETURN QUERY SELECT k.* FROM shop.account_listing_height_keys(gen,dep) k;
    ELSE
        RETURN QUERY SELECT k.* FROM shop.account_listing_trade_keys(dep_kind,dep) k;
    END IF;
END
$$;

CREATE FUNCTION shop.account_listing_apply_keys(gen bigint, baseline boolean DEFAULT false) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    k record;
BEGIN
    FOR k IN SELECT DISTINCT network,contract_address,token_id FROM pg_temp.account_listing_dirty_tokens
             WHERE network IN ('ethereum','matic') AND contract_address IS NOT NULL AND token_id IS NOT NULL
             ORDER BY 1,2,3
    LOOP
        PERFORM shop.account_listing_refresh_references(gen,k.network,k.contract_address,k.token_id);
        PERFORM shop.account_listing_refresh_winners(gen,k.network,k.contract_address,k.token_id);
        IF k.network='ethereum' THEN
            PERFORM shop.account_listing_refresh_custody(gen,k.contract_address,k.token_id);
        END IF;
        PERFORM shop.account_listing_refresh_member(gen,k.network,k.contract_address,k.token_id,NOT baseline);
    END LOOP;
    IF baseline THEN RETURN; END IF;
    FOR k IN SELECT * FROM shop.account_listing_rank_queue WHERE generation=gen ORDER BY seller,chain_id,source_kind,variant,shard
    LOOP
        PERFORM shop.account_listing_rank(gen,k.seller,k.chain_id,k.source_kind,k.variant,k.shard);
    END LOOP;
    DELETE FROM shop.account_listing_rank_queue WHERE generation=gen;
END
$$;

CREATE FUNCTION shop.account_listing_worktable() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    IF to_regclass('pg_temp.account_listing_dirty_tokens') IS NULL THEN
        CREATE TEMP TABLE account_listing_dirty_tokens(network text,contract_address text,token_id numeric)
        ON COMMIT DROP;
    ELSE
        DELETE FROM pg_temp.account_listing_dirty_tokens;
    END IF;
END
$$;

-- Take relation locks before serializing publication. Waiting on relation
-- DDL after taking the singleton could invert the source writer lock order.
CREATE FUNCTION shop.account_listing_lock_sources() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    LOCK TABLE land_authz.authz_event,land_authz.index_cursor,land_authz.token_right,
        shop.chain_cursor,shop.collections,shop.items,shop.nft,shop.nft_contract,shop.nft_event,shop.nft_order,
        shop.rental_event,shop.trade_assets,shop.trade_assets_erc20,shop.trade_assets_erc721,shop.trade_assets_item,
        shop.trade_cancellations,shop.trade_chain_state,shop.trade_event,shop.trades IN ACCESS SHARE MODE;
END
$$;

CREATE FUNCTION shop.account_listing_flush() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    control shop.account_listing_state;
BEGIN
    IF NOT EXISTS (SELECT FROM shop.account_listing_change WHERE writer=NEW.writer) THEN RETURN NULL; END IF;
    PERFORM shop.account_listing_lock_sources();
    UPDATE shop.account_listing_state SET version=version+1 WHERE singleton RETURNING * INTO STRICT control;
    IF control.building_generation IS NOT NULL THEN
        INSERT INTO shop.account_listing_backfill_delta
        SELECT control.building_generation,kind,dependency FROM shop.account_listing_change WHERE writer=NEW.writer
        ON CONFLICT DO NOTHING;
    END IF;
    IF control.active_generation IS NOT NULL THEN
        PERFORM shop.account_listing_worktable();
        INSERT INTO pg_temp.account_listing_dirty_tokens
        SELECT k.* FROM shop.account_listing_change d
        CROSS JOIN LATERAL shop.account_listing_affected(control.active_generation,d.kind,d.dependency) k
        WHERE d.writer=NEW.writer;
        PERFORM shop.account_listing_apply_keys(control.active_generation);
    END IF;
    DELETE FROM shop.account_listing_change WHERE writer=NEW.writer;
    RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER account_listing_flush AFTER INSERT ON shop.account_listing_change
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION shop.account_listing_flush();

CREATE FUNCTION shop.account_listing_capturing() RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$
DECLARE
    capturing boolean;
BEGIN
    SELECT active_generation IS NOT NULL OR building_generation IS NOT NULL INTO STRICT capturing
    FROM shop.account_listing_state WHERE singleton;
    IF NOT capturing AND current_setting('transaction_isolation') IN ('repeatable read','serializable') THEN
        SELECT active_generation IS NOT NULL OR building_generation IS NOT NULL INTO STRICT capturing
        FROM shop.account_listing_state WHERE singleton FOR SHARE;
    END IF;
    RETURN capturing;
END
$$;

CREATE FUNCTION shop.account_listing_note() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    rows_sql text;
    keys_sql text;
BEGIN
    IF NOT shop.account_listing_capturing() THEN
        RETURN NULL;
    END IF;
    rows_sql := CASE TG_OP WHEN 'INSERT' THEN 'SELECT * FROM new_rows' WHEN 'DELETE' THEN 'SELECT * FROM old_rows'
                ELSE 'SELECT * FROM old_rows UNION ALL SELECT * FROM new_rows' END;
    -- Item and collection metadata is hydrated from live rows. Updates to
    -- their display fields cannot change membership. Compare the join keys
    -- as multisets so moves, swaps and duplicate input rows stay exact.
    IF TG_OP='UPDATE' AND TG_TABLE_NAME IN ('items','collections') THEN
        DECLARE
            fields text := CASE TG_TABLE_NAME WHEN 'items' THEN 'network,contract_address,item_id,urn'
                                               ELSE 'network,contract_address,urn' END;
        BEGIN
            rows_sql := format('(SELECT %1$s FROM old_rows EXCEPT ALL SELECT %1$s FROM new_rows)
                      UNION ALL (SELECT %1$s FROM new_rows EXCEPT ALL SELECT %1$s FROM old_rows)',fields);
        END;
    END IF;
    CASE TG_TABLE_NAME
    WHEN 'chain_cursor','index_cursor' THEN
        -- A pure heartbeat only changes the reader's clock selector. Keep
        -- both sides of a cursor move, including a network/registry change.
        IF TG_OP='UPDATE' THEN
            IF TG_TABLE_NAME='chain_cursor' THEN
                keys_sql := 'SELECT ''height'',jsonb_build_array(coalesce(n.indexer,o.indexer),coalesce(n.network,o.network),
                    CASE WHEN n.chain_id IS NOT DISTINCT FROM o.chain_id THEN o.folded_block END,n.folded_block)
                    FROM old_rows o FULL JOIN new_rows n USING(indexer,network)
                    WHERE coalesce(n.indexer,o.indexer) IN (''nft'',''trade_events'',''rentals'')
                      AND (n.folded_block,n.chain_id) IS DISTINCT FROM (o.folded_block,o.chain_id)';
            ELSE
                keys_sql := 'SELECT ''height'',jsonb_build_array(''land'',''ethereum'',
                    CASE WHEN (n.land_registry,n.estate_registry) IS NOT DISTINCT FROM (o.land_registry,o.estate_registry) THEN o.folded_block END,n.folded_block)
                    FROM old_rows o FULL JOIN new_rows n USING(network) WHERE coalesce(n.network,o.network)=''ethereum-mainnet''
                    AND (n.folded_block,n.land_registry,n.estate_registry) IS DISTINCT FROM (o.folded_block,o.land_registry,o.estate_registry)';
            END IF;
        ELSIF TG_TABLE_NAME='chain_cursor' THEN
            keys_sql := 'SELECT ''height'',jsonb_build_array(indexer,network,NULL,folded_block) FROM r WHERE indexer IN (''nft'',''trade_events'',''rentals'')';
        ELSE
            keys_sql := 'SELECT ''height'',jsonb_build_array(''land'',''ethereum'',NULL,folded_block) FROM r WHERE network=''ethereum-mainnet''';
        END IF;
    WHEN 'nft','nft_order','nft_event','rental_event' THEN
        keys_sql := 'SELECT ''token'',jsonb_build_array(network,contract_address,token_id) FROM r WHERE token_id IS NOT NULL';
    WHEN 'token_right','authz_event' THEN
        keys_sql := 'SELECT ''token'',jsonb_build_array(''ethereum'',token_address,token_id) FROM r WHERE token_id IS NOT NULL';
    WHEN 'items' THEN
        keys_sql := 'SELECT ''collection'',jsonb_build_array(network,contract_address) FROM r UNION ALL SELECT ''urn'',to_jsonb(urn) FROM r WHERE urn IS NOT NULL';
    WHEN 'collections','nft_contract' THEN
        keys_sql := 'SELECT ''collection'',jsonb_build_array(network,contract_address) FROM r';
    WHEN 'trades' THEN
        keys_sql := 'SELECT ''trade'',to_jsonb(id) FROM r';
    WHEN 'trade_assets' THEN
        keys_sql := 'SELECT ''trade'',to_jsonb(trade_id) FROM r UNION ALL SELECT ''asset'',to_jsonb(id) FROM r';
    WHEN 'trade_assets_item','trade_assets_erc721','trade_assets_erc20' THEN
        keys_sql := 'SELECT ''asset'',to_jsonb(asset_id) FROM r';
    WHEN 'trade_chain_state' THEN
        keys_sql := 'SELECT ''trade'',to_jsonb(trade_id) FROM r';
    WHEN 'trade_cancellations' THEN
        keys_sql := 'SELECT ''signature'',to_jsonb(target_hashed_signature) FROM r WHERE target_hashed_signature IS NOT NULL';
    WHEN 'trade_event' THEN
        keys_sql := 'SELECT ''signature'',to_jsonb(hashed_signature) FROM r WHERE hashed_signature IS NOT NULL
            UNION ALL SELECT ''signer'',jsonb_build_array(network,marketplace_address,caller) FROM r WHERE kind=''signer_index_increased''
            UNION ALL SELECT ''venue'',jsonb_build_array(network,marketplace_address) FROM r WHERE kind=''contract_index_increased''';
    END CASE;
    EXECUTE 'WITH r AS ('||rows_sql||'), keys(kind,dependency) AS ('||keys_sql||')
        INSERT INTO shop.account_listing_change SELECT DISTINCT pg_current_xact_id(),kind,dependency FROM keys
        ON CONFLICT DO NOTHING';
    RETURN NULL;
END
$$;

CREATE FUNCTION shop.account_listing_guard_reset() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    -- A pre-build exact reader can take its snapshot before it opens a detail table.
    IF current_setting('shop.account_listing_offline_reset',true) IS DISTINCT FROM 'on'
       OR shop.account_listing_capturing() THEN
        RAISE EXCEPTION 'physical reset of % requires drained Account readers, retired generations and an offline reset',TG_RELID::regclass
            USING ERRCODE='55000';
    END IF;
    RETURN NULL;
END
$$;
CREATE TRIGGER account_listing_insert AFTER INSERT ON shop.nft
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_update AFTER UPDATE ON shop.nft
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_delete AFTER DELETE ON shop.nft
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_insert AFTER INSERT ON shop.nft_order
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_update AFTER UPDATE ON shop.nft_order
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_delete AFTER DELETE ON shop.nft_order
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_insert AFTER INSERT ON shop.nft_event
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_update AFTER UPDATE ON shop.nft_event
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_delete AFTER DELETE ON shop.nft_event
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_insert AFTER INSERT ON shop.nft_contract
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_update AFTER UPDATE ON shop.nft_contract
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_delete AFTER DELETE ON shop.nft_contract
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_insert AFTER INSERT ON shop.collections
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_update AFTER UPDATE ON shop.collections
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_delete AFTER DELETE ON shop.collections
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_insert AFTER INSERT ON shop.items
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_update AFTER UPDATE ON shop.items
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_delete AFTER DELETE ON shop.items
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_insert AFTER INSERT ON shop.chain_cursor
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_update AFTER UPDATE ON shop.chain_cursor
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_delete AFTER DELETE ON shop.chain_cursor
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_insert AFTER INSERT ON shop.trades
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_update AFTER UPDATE ON shop.trades
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_delete AFTER DELETE ON shop.trades
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_insert AFTER INSERT ON shop.trade_assets
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_update AFTER UPDATE ON shop.trade_assets
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_delete AFTER DELETE ON shop.trade_assets
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_insert AFTER INSERT ON shop.trade_assets_erc721
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_update AFTER UPDATE ON shop.trade_assets_erc721
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_delete AFTER DELETE ON shop.trade_assets_erc721
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_insert AFTER INSERT ON shop.trade_assets_erc20
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_update AFTER UPDATE ON shop.trade_assets_erc20
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_delete AFTER DELETE ON shop.trade_assets_erc20
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_insert AFTER INSERT ON shop.trade_assets_item
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_update AFTER UPDATE ON shop.trade_assets_item
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_delete AFTER DELETE ON shop.trade_assets_item
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_insert AFTER INSERT ON shop.trade_chain_state
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_update AFTER UPDATE ON shop.trade_chain_state
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_delete AFTER DELETE ON shop.trade_chain_state
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_insert AFTER INSERT ON shop.trade_event
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_update AFTER UPDATE ON shop.trade_event
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_delete AFTER DELETE ON shop.trade_event
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_insert AFTER INSERT ON shop.trade_cancellations
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_update AFTER UPDATE ON shop.trade_cancellations
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_delete AFTER DELETE ON shop.trade_cancellations
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_insert AFTER INSERT ON shop.rental_event
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_update AFTER UPDATE ON shop.rental_event
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_delete AFTER DELETE ON shop.rental_event
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_insert AFTER INSERT ON land_authz.index_cursor
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_update AFTER UPDATE ON land_authz.index_cursor
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_delete AFTER DELETE ON land_authz.index_cursor
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_insert AFTER INSERT ON land_authz.token_right
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_update AFTER UPDATE ON land_authz.token_right
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_delete AFTER DELETE ON land_authz.token_right
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_insert AFTER INSERT ON land_authz.authz_event
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_update AFTER UPDATE ON land_authz.authz_event
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_delete AFTER DELETE ON land_authz.authz_event
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_note();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.nft
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.nft_order
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.nft_event
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.nft_contract
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.nft_watch_missing
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.collections
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.items
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.chain_cursor
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.trades
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.trade_assets
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.trade_assets_erc721
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.trade_assets_erc20
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.trade_assets_item
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.trade_chain_state
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.trade_event
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.trade_cancellations
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.rental_event
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON land_authz.index_cursor
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON land_authz.token_right
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON land_authz.authz_event
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.nft_last_sale
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.land_data
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.sale_publication
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.sale_covered_collection
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.collection_projection
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.mirror_state
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.projection_write
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.trades_mirror
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.collection_event
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.store_sale_line
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON land_authz.estate_land
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON signatures.rentals
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON signatures.rental_listings
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON signatures.rental_assets
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON signatures.rental_periods
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.account_listing_head
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.account_listing_winner
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.account_listing_member
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.account_listing_custody
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.account_listing_state
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.account_listing_generation
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.account_listing_reference
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.account_listing_backfill_delta
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.account_listing_change
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.account_listing_venue
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.account_listing_rank_queue
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();

-- Starting capture must conflict with every in-flight source mutation,
-- including ones issued before a generation was assigned. NOWAIT lets the
-- operator retry acquisition without holding part of the relation set.
CREATE FUNCTION shop.account_listing_begin(registrar text, land text, estate text, rentals text, age interval)
RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE
    gen bigint;
BEGIN
    LOCK TABLE land_authz.authz_event,land_authz.index_cursor,land_authz.token_right,
        shop.chain_cursor,shop.collections,shop.items,shop.nft,shop.nft_contract,shop.nft_event,shop.nft_order,
        shop.rental_event,shop.trade_assets,shop.trade_assets_erc20,shop.trade_assets_erc721,shop.trade_assets_item,
        shop.trade_cancellations,shop.trade_chain_state,shop.trade_event,shop.trades IN SHARE MODE NOWAIT;
    INSERT INTO shop.account_listing_state (singleton) VALUES (true) ON CONFLICT DO NOTHING;
    INSERT INTO shop.account_listing_generation(registrar,land_registry,estate_registry,rentals_venue,mirror_age)
    VALUES(registrar,land,estate,rentals,age) RETURNING generation INTO gen;
    UPDATE shop.account_listing_state SET version=version+1, building_generation=gen WHERE singleton;
    RETURN gen;
END
$$;

CREATE FUNCTION shop.account_listing_activate(gen bigint) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
    st shop.account_listing_state;
    pending boolean;
BEGIN
    PERFORM shop.account_listing_lock_sources();
    UPDATE shop.account_listing_state SET version=version+1 WHERE singleton RETURNING * INTO STRICT st;
    IF st.active_generation=gen THEN
        -- Active capture continues during rollback, so the operator can
        -- re-enable this same generation without taking another snapshot.
        UPDATE shop.account_listing_state SET serving=true WHERE singleton AND NOT serving;
        RETURN true;
    END IF;
    IF st.building_generation IS DISTINCT FROM gen OR NOT EXISTS
        (SELECT FROM shop.account_listing_generation WHERE generation=gen AND baseline_complete)
    THEN RAISE EXCEPTION 'Account generation % has no completed baseline',gen; END IF;
    PERFORM shop.account_listing_worktable();
    -- Each invocation commits its own batch. The last one switches mode
    -- under precisely the same fence as a source transaction.
    WITH batch AS (
        SELECT kind,dependency FROM shop.account_listing_backfill_delta
        WHERE generation=gen ORDER BY kind,dependency LIMIT 64
    ), consumed AS (
        DELETE FROM shop.account_listing_backfill_delta d USING batch b
        WHERE (d.generation,d.kind,d.dependency)=(gen,b.kind,b.dependency)
        RETURNING d.kind,d.dependency
    )
    INSERT INTO pg_temp.account_listing_dirty_tokens
    SELECT k.* FROM consumed d CROSS JOIN LATERAL shop.account_listing_affected(gen,d.kind,d.dependency) k;
    PERFORM shop.account_listing_apply_keys(gen);
    SELECT EXISTS (SELECT FROM shop.account_listing_backfill_delta WHERE generation=gen) INTO pending;
    IF pending THEN RETURN false; END IF;
    UPDATE shop.account_listing_state SET active_generation=gen,building_generation=NULL,serving=true WHERE singleton;
    RETURN true;
END
$$;

CREATE TRIGGER account_listing_online_reset BEFORE TRUNCATE ON shop.account_listing_height
FOR EACH STATEMENT EXECUTE FUNCTION shop.account_listing_guard_reset();
