-- The composite reference keeps the indexed item key in step with parent edits.
ALTER TABLE shop.trade_assets ADD CONSTRAINT trade_assets_id_contract_key UNIQUE (id, contract_address);
ALTER TABLE shop.trade_assets_item ADD COLUMN IF NOT EXISTS contract_address varchar(42) NOT NULL DEFAULT '';
UPDATE shop.trade_assets_item i SET contract_address = a.contract_address
    FROM shop.trade_assets a WHERE a.id = i.asset_id AND i.contract_address IS DISTINCT FROM a.contract_address;
ALTER TABLE shop.trade_assets_item ALTER COLUMN contract_address DROP DEFAULT;
ALTER TABLE shop.trade_assets_item ADD CONSTRAINT trade_assets_item_parent_contract
    FOREIGN KEY (asset_id, contract_address) REFERENCES shop.trade_assets (id, contract_address)
    ON DELETE CASCADE ON UPDATE CASCADE;
