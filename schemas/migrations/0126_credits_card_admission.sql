ALTER TABLE credits.purchases ADD COLUMN IF NOT EXISTS card_request_key text;
ALTER TABLE credits.purchases ADD COLUMN IF NOT EXISTS card_checkout boolean;
