-- The curation repair's relations in an existing database before its removal.
CREATE INDEX collection_event_tx_unchecked_idx
    ON shop.collection_event_tx (network, attempts, block_number, log_index)
    WHERE resolved AND curator IS NULL AND NOT strict;

CREATE INDEX curation_repair_rowless_position_idx ON shop.curation_repair_debt (block_number, log_index)
    WHERE reason = 'rowless';

CREATE TABLE shop.curation_recheck (
    network text PRIMARY KEY,
    checked bigint NOT NULL DEFAULT 0,
    kept bigint NOT NULL DEFAULT 0,
    flipped bigint NOT NULL DEFAULT 0,
    unclassifiable bigint NOT NULL DEFAULT 0,
    CONSTRAINT curation_recheck_network CHECK (network = 'matic'),
    CONSTRAINT curation_recheck_counts CHECK (
        checked = kept + flipped AND unclassifiable BETWEEN 0 AND flipped AND kept >= 0
    )
);

CREATE TABLE shop.curation_attestation (
    network text PRIMARY KEY,
    scan_id bigint NOT NULL DEFAULT 0,
    walk_owner bigint,
    walk_epoch bigint,
    deployment text,
    block_number bigint,
    block_hash text,
    last_id text NOT NULL DEFAULT '',
    finished_at timestamp without time zone,
    negatives_at timestamp without time zone,
    retry_after timestamp without time zone,
    failures integer NOT NULL DEFAULT 0,
    confirm_chunk integer NOT NULL DEFAULT 100,
    pin_below bigint,
    debt_checked_at timestamp without time zone,
    CONSTRAINT curation_attestation_network CHECK (network = 'matic'),
    CONSTRAINT curation_attestation_hash CHECK (block_hash ~ '^0x[0-9a-f]{64}$'),
    CONSTRAINT curation_attestation_pinned CHECK (num_nulls(walk_owner, walk_epoch, deployment, block_number, block_hash) IN (0, 5)),
    CONSTRAINT curation_attestation_failures CHECK (failures >= 0),
    CONSTRAINT curation_attestation_chunk CHECK (confirm_chunk > 0)
);

CREATE TABLE shop.curation_attestation_staged (
    network text NOT NULL,
    block_number bigint NOT NULL,
    log_index integer NOT NULL,
    curation_id text NOT NULL,
    tx_hash text NOT NULL,
    curator text NOT NULL,
    block_time bigint NOT NULL,
    is_approved boolean NOT NULL,
    PRIMARY KEY (network, block_number, log_index, curation_id),
    CONSTRAINT curation_attestation_staged_event FOREIGN KEY (network, block_number, log_index)
        REFERENCES shop.collection_event (network, block_number, log_index) ON DELETE CASCADE
);

CREATE TABLE shop.curation_attestation_height (
    network text NOT NULL,
    block_number bigint NOT NULL,
    block_hash text NOT NULL,
    PRIMARY KEY (network, block_number),
    CONSTRAINT curation_attestation_height_hash CHECK (block_hash ~ '^0x[0-9a-f]{64}$'),
    CONSTRAINT curation_attestation_height_scan FOREIGN KEY (network)
        REFERENCES shop.curation_attestation (network) ON DELETE CASCADE
);

CREATE TABLE shop.curation_attestation_log (
    network text NOT NULL,
    block_number bigint NOT NULL,
    log_index integer NOT NULL,
    tx_hash text NOT NULL,
    tx_index integer NOT NULL,
    event_digest text NOT NULL,
    PRIMARY KEY (network, block_number, log_index),
    CONSTRAINT curation_attestation_log_hash CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
    CONSTRAINT curation_attestation_log_index CHECK (tx_index >= 0),
    CONSTRAINT curation_attestation_log_event FOREIGN KEY (network, block_number, log_index)
        REFERENCES shop.collection_event (network, block_number, log_index) ON DELETE CASCADE
);

CREATE TABLE shop.curation_attestation_covered (
    network text NOT NULL,
    scan_id bigint NOT NULL,
    block_number bigint NOT NULL,
    log_index integer NOT NULL,
    event_digest text NOT NULL,
    PRIMARY KEY (network, block_number, log_index),
    CONSTRAINT curation_attestation_covered_event FOREIGN KEY (network, block_number, log_index)
        REFERENCES shop.collection_event (network, block_number, log_index) ON DELETE CASCADE
);

CREATE TABLE shop.curation_attestation_retry (
    network text NOT NULL,
    block_number bigint NOT NULL,
    log_index integer NOT NULL,
    attempts integer NOT NULL,
    retry_after timestamp without time zone NOT NULL,
    PRIMARY KEY (network, block_number, log_index),
    CONSTRAINT curation_attestation_retry_attempts CHECK (attempts > 0),
    CONSTRAINT curation_attestation_retry_event FOREIGN KEY (network, block_number, log_index)
        REFERENCES shop.collection_event (network, block_number, log_index) ON DELETE CASCADE
);

CREATE TABLE shop.curation_attestation_absent (
    network text NOT NULL,
    block_number bigint NOT NULL,
    log_index integer NOT NULL,
    reads integer NOT NULL,
    PRIMARY KEY (network, block_number, log_index),
    CONSTRAINT curation_attestation_absent_reads CHECK (reads > 0),
    CONSTRAINT curation_attestation_absent_event FOREIGN KEY (network, block_number, log_index)
        REFERENCES shop.collection_event (network, block_number, log_index) ON DELETE CASCADE
);

CREATE TABLE shop.curation_disagreement (
    network text NOT NULL,
    block_number bigint NOT NULL,
    log_index integer NOT NULL,
    reason text NOT NULL,
    scan_id bigint NOT NULL,
    seen_at timestamp without time zone NOT NULL DEFAULT timezone('UTC', now()),
    PRIMARY KEY (network, block_number, log_index),
    CONSTRAINT curation_disagreement_event FOREIGN KEY (network, block_number, log_index)
        REFERENCES shop.collection_event (network, block_number, log_index) ON DELETE CASCADE
);

CREATE TABLE shop.curation_status (
    network text PRIMARY KEY,
    walk_owner bigint NOT NULL,
    walk_epoch bigint NOT NULL,
    computed_at timestamp without time zone NOT NULL,
    through bigint,
    rowless bigint,
    unresolved bigint,
    unchecked bigint,
    unknown_collections bigint,
    disagreed bigint,
    deferred bigint,
    reasons jsonb,
    recheck jsonb,
    scan jsonb,
    CONSTRAINT curation_status_network CHECK (network = 'matic')
);
