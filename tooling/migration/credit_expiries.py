"""Prove expiry against the promoted Credits index during a frozen handover."""
import http.client
import json
import re
import urllib.parse


# Polygon's processor waits hundreds of blocks for finality. Expiry itself
# must still precede the measured, finalized block on either network.
MAX_HEAD_AGE = {137: 1800, 80002: 300}


class Inconclusive(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Inconclusive(reason)


def rpc(endpoint, method, params):
    url = urllib.parse.urlsplit(endpoint)
    require(url.scheme == 'https' and url.hostname and url.username is None and not url.fragment,
            'expected an HTTPS RPC endpoint')
    connection = http.client.HTTPSConnection(url.hostname, url.port, timeout=15)
    try:
        path = urllib.parse.urlunsplit(('', '', url.path or '/', url.query, ''))
        body = json.dumps(dict(jsonrpc='2.0', id=1, method=method, params=params))
        connection.request('POST', path, body, {'Content-Type': 'application/json'})
        response = connection.getresponse()
        require(response.status == 200, 'RPC request failed')
        reply = json.loads(response.read(4 * 1024 * 1024))
        require(reply.get('id') == 1 and reply.get('jsonrpc') == '2.0' and 'error' not in reply
                and reply.get('result') is not None, 'RPC returned no usable result')
        return reply['result']
    finally:
        connection.close()


def quantity(value):
    require(isinstance(value, str) and re.fullmatch(r'0x(?:0|[1-9a-f][0-9a-f]*)', value),
            'invalid RPC quantity')
    return int(value, 16)


def block(endpoint, number):
    result = rpc(endpoint, 'eth_getBlockByNumber', [number, False])
    height = quantity(result['number'])
    timestamp = quantity(result['timestamp'])
    require(height > 0 and timestamp > 0 and re.fullmatch(r'0x[0-9a-f]{64}', result['hash'])
            and (number == 'finalized' or height == int(number, 16)), 'unexpected block')
    return height, timestamp, result['hash']


# Fixed-width hashes preserve one entry per intent, including multiple lines on one salt.
# Compare all statuses so an intent leaving EXPIRED cannot disappear from the comparison.
INTENTS = """
    SELECT json_build_object(
        'rows', count(*), 'ids', count(DISTINCT id),
        'fingerprint', encode(sha256(string_agg(sha256(convert_to(to_jsonb(i)::text, 'UTF8')),
                                               ''::bytea ORDER BY id)), 'hex'),
        'pending', count(*) FILTER (WHERE status = 'PENDING'),
        'expired', count(*) FILTER (WHERE status = 'EXPIRED'),
        'invalid', count(*) FILTER (WHERE status IS NULL OR status NOT IN ('EXPIRED','PENDING','SETTLED')
            OR salt IS NULL OR salt !~ '^0x[0-9a-f]{64}$'
            OR user_address IS NULL OR user_address !~ '^0x[0-9a-f]{40}$'
            OR usd_cents IS NULL OR usd_cents <= 0 OR expires_at IS NULL OR expires_at <= 0
            OR (submitted_tx_hash IS NOT NULL AND submitted_tx_hash !~ '^0x[0-9a-f]{64}$'))
    ) FROM public.usd_purchase_intents i
"""


def verified_guard(query, live, endpoint, chain_id, guard, log):
    max_age = MAX_HEAD_AGE[chain_id]
    require(quantity(rpc(endpoint, 'eth_chainId', [])) == chain_id, 'wrong Credits chain')
    registry = "SELECT schema FROM public.squids WHERE name = 'credits'"
    schema = query(live, f"SELECT json_build_object('schema', ({registry}))")['schema']
    require(isinstance(schema, str) and re.fullmatch(r'squid_credits_[0-9_]+', schema)
            and len(schema + '_processor') <= 63, 'unknown Credits deployment')
    processor = f'"{schema}_processor".status'
    head = query(live, f"SELECT json_build_object('height', height, 'hash', hash) FROM {processor} WHERE id=0")
    height = head['height']
    require(type(height) is int and height > 0, 'missing processor height')
    measured = block(endpoint, hex(height))
    _, timestamp, block_hash = measured
    require(block_hash == head['hash'], 'processor hash differs from RPC')
    finalized = block(endpoint, 'finalized')
    require(finalized[0] >= height and finalized[1] >= timestamp, 'measured block is not final')
    require((finalized[0] != height or finalized == measured)
            and block(endpoint, hex(height)) == measured, 'measured block changed')
    require(quantity(rpc(endpoint, 'eth_chainId', [])) == chain_id, 'RPC chain changed')

    # A promotion swaps both the registry and the consumption table. Check them
    # in the same snapshot as the processor and every line of each authorization.
    owner = schema.replace('squid_credits_', 'squid_credits_user_')

    remaining = f"""SELECT ref, state FROM ({guard}) AS liabilities
        WHERE (starts_with(ref, 'intent:') AND state = 'EXPIRED') IS NOT TRUE"""
    observed = query(live, f"""
        WITH lines AS MATERIALIZED (
            SELECT i.*, EXISTS (SELECT FROM squid_credits.credit_consumption c
                                WHERE c.credit_id = i.salt) AS consumed
            FROM public.usd_purchase_intents i
        ), confirmed AS (
            SELECT DISTINCT user_address, submitted_tx_hash
            FROM lines WHERE status = 'SETTLED' AND consumed AND submitted_tx_hash IS NOT NULL
        ), expired AS (
            SELECT i.*, c.user_address IS NOT NULL AS sibling
            FROM lines i LEFT JOIN confirmed c USING (user_address, submitted_tx_hash)
            WHERE i.status = 'EXPIRED'
        )
        SELECT json_build_object(
            'intents', ({INTENTS}), 'schema', ({registry}),
            'owner', (SELECT pg_get_userbyid(relowner) FROM pg_class
                      WHERE oid = 'squid_credits.credit_consumption'::regclass AND relkind = 'r'),
            'height', (SELECT height FROM {processor} WHERE id=0),
            'hash', (SELECT hash FROM {processor} WHERE id=0),
            'now', floor(extract(epoch FROM statement_timestamp()))::bigint,
            'expired', count(*), 'salts', count(DISTINCT salt),
            'held', count(*) FILTER (WHERE expires_at >= {timestamp}
                                     OR consumed OR mana_settled_wei IS NOT NULL OR sibling),
            'mixed', EXISTS (SELECT FROM lines GROUP BY salt
                             HAVING count(DISTINCT (user_address, status, expires_at, submitted_tx_hash)) > 1),
            'unconfirmed', EXISTS (
                SELECT FROM lines i LEFT JOIN confirmed c USING (user_address, submitted_tx_hash)
                WHERE i.status = 'SETTLED' AND NOT i.consumed
                  AND (i.mana_settled_wei IS NOT NULL OR c.user_address IS NULL)),
            'other', (SELECT count(*) FROM ({remaining}) AS outstanding)
        ) FROM expired
    """)
    require(observed['schema'] == schema and observed['owner'] == owner, 'Credits deployment changed')
    require(observed['height'] >= height and (observed['height'] != height or observed['hash'] == block_hash)
            and 0 <= observed['now'] - timestamp <= max_age, 'processor regressed or measured head is stale')
    if observed['height'] > height:
        tip = block(endpoint, hex(observed['height']))
        require(tip[2] == observed['hash'] and tip[1] >= timestamp, 'advanced processor differs from RPC')
    intents = observed['intents']
    require(intents['rows'] > 0 and intents['rows'] == intents['ids'] and not intents['invalid']
            and intents['expired'] == observed['expired']
            and re.fullmatch('[0-9a-f]{64}', intents['fingerprint']), 'invalid intent data')
    log(f"  Credits chain {chain_id}, finalized processor block {height}, "
        f"expired lines={observed['expired']}, salts={observed['salts']}, "
        f"held lines={observed['held']}, other blockers={observed['other']}")
    require(not observed['mixed'], 'inconsistent lines for one Credits authorization')
    require(not observed['unconfirmed'], 'missing indexed settlement evidence')
    require(not observed['held'], 'expired Credits still have holds or settlement evidence')
    require(not intents['pending'] and not observed['other'], 'live Credits liabilities or payment facts unresolved')

    # Bind this one COPY to the live rows, including settled lines. Even a now-empty
    # snapshot must produce a blocker on mismatch. No saved report can authorize a run.
    return f"""
        {remaining}
        UNION ALL
        SELECT 'proof:credits', 'stale or mismatched intent snapshot'
        WHERE (SELECT ({INTENTS}) ->> 'fingerprint') IS DISTINCT FROM '{intents["fingerprint"]}'
           OR extract(epoch FROM statement_timestamp()) NOT BETWEEN {timestamp} AND {timestamp + max_age}
    """
