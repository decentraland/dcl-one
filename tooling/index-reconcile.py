#!/usr/bin/env python3
"""Compare a finalized sample of a published index with an independent provider."""

import argparse
import contextlib
import http.client
import json
import os
import re
import signal
import subprocess
import sys
import time
from typing import Callable, NamedTuple
from urllib.parse import urlsplit


MANA = "0xa1c57f48f0deb89f569dfbe6e2b7f46d33606fd4"
TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
LAND = "0xf87e31492faf9a91b02ee0deaad50d51d56d5d4d"
ESTATE = "0x959e104e1a4db6317fa58f8295f586e1a978c297"
# The rights events: kind, topic count, the topic holding each stored field.
# The last two transfers are the LAND registry's forms from before ERC-721.
LAND_EVENTS = {
    "0x9d9dd80a56a16f715df6eb40b771e24ff8cbea6eed9de28473ce0f28fe5602a9":
        ("update_operator", 3, dict(token=1, operator=2)),
    "0xd79fbfe1644c022b9150727d871532bfcc3e27ffee86fc596a062770ac97b042":
        ("update_manager", 4, dict(account=1, operator=2)),
    "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31":
        ("approved_for_all", 3, dict(account=1, operator=2)),
    "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925":
        ("approval", 4, dict(account=1, operator=2, token=3)),
    TRANSFER: ("transfer", 4, dict(sender=1, account=2, token=3)),
    "0xd5c97f2e041b2046be3b4337472f05720760a198f4d7d84980b7155eec7cca6f":
        ("transfer", 4, dict(sender=1, account=2, token=3)),
    "0x8988d59efc2c4547ef86c88f6543963bab0cea94f8e486e619c7c3a790db93be":
        ("transfer", 4, dict(sender=1, account=2, token=3)),
    "0xff0e52667d53255667dc777a00af81038a4646367b0d73d8ee8540ca5b0c9a2e":
        ("add_land", 3, dict(estate=1, token=2)),
    "0x7932eb5ab0d4d4d172776074ee15d13d708465ff5476902ed15a4965434fcab1":
        ("remove_land", 4, dict(estate=1, token=2, account=3)),
}
MAX_HEADERS = 64
MAX_ROWS = 1024
MAX_BYTES = 2 * 1024 * 1024
REREAD_SECONDS = 3
DEADLINE_SECONDS = 45
LOCAL = {"localhost", "127.0.0.1", "::1"}
# What a node walks when it names no endpoint of its own.
DEFAULT_RPC = "https://rpc.decentraland.org"
EXIT = {"equal": 0, "different": 1, "incomplete": 3, "refused": 4}

# Match the reader's publication rule. Read the entire slice and release the
# snapshot before contacting the reference. A sentinel row catches overflow
# even when the first MAX_ROWS entries agree with the provider.
MANA_SQL = f"""
WITH publication AS (
    SELECT chain_id, last_block, last_block AS anchor_block, last_block_hash AS anchor_hash,
           last_block_time AS anchor_time,
           coalesce(nullif(:'end_block', '')::bigint, last_block) AS hi,
           full_history AND start_block = 0 AND folded_block = last_block
           AND folded_at BETWEEN timezone('UTC', now()) - interval '30 minutes'
                             AND timezone('UTC', now()) + interval '10 minutes'
           AND quarantined_at IS NULL AND diverged_at IS NULL
           AND rebuild_requested_at IS NULL AND last_block_time IS NOT NULL AS ready
    FROM shop.chain_cursor WHERE indexer = 'mana_transfers' AND network = 'matic'
)
SELECT json_build_object('cursor', row_to_json(p), 'rows', (
    SELECT coalesce(json_agg(t), '[]') FROM (
        SELECT block_number, log_index, transaction_hash, sender, recipient, amount::text, timestamp
        FROM shop.mana_transfer
        WHERE network = 'matic' AND block_number BETWEEN p.hi - (:'blocks'::int - 1) AND p.hi
        ORDER BY block_number, log_index LIMIT {MAX_ROWS + 1}
    ) t
)) FROM publication p;
"""

# The walk runs ahead of Ethereum finality, so its checkpoint, 128 or more
# blocks below the cursor, identifies the branch and ends the default sample.
# A fold that reaches it covers the sample while the walk commits newer blocks.
# A switch of registries keeps the old ones' events in the table.
LAND_SQL = f"""
WITH publication AS (
    SELECT CASE WHEN land_registry = '{LAND}' AND estate_registry = '{ESTATE}' THEN 1 END AS chain_id,
           last_block, checkpoint_block AS anchor_block, checkpoint_hash AS anchor_hash,
           NULL AS anchor_time,
           coalesce(nullif(:'end_block', '')::bigint, checkpoint_block) AS hi,
           full_replay_started AND history_timestamps_ready AND folded_block >= checkpoint_block
           AND folded_at BETWEEN timezone('UTC', now()) - interval '30 minutes'
                             AND timezone('UTC', now()) + interval '10 minutes' AS ready
    FROM land_authz.index_cursor WHERE network = 'ethereum-mainnet'
)
SELECT json_build_object('cursor', row_to_json(p), 'rows', (
    SELECT coalesce(json_agg(t), '[]') FROM (
        SELECT block_number, log_index, kind, token_address, token_id::text, estate_id::text,
               account, operator, approved, from_address, tx_hash, block_time
        FROM land_authz.authz_event
        WHERE block_number BETWEEN p.hi - (:'blocks'::int - 1) AND p.hi
          AND token_address IN ('{LAND}', '{ESTATE}')
        ORDER BY block_number, log_index LIMIT {MAX_ROWS + 1}
    ) t
)) FROM publication p;
"""


class Stop(Exception):
    """Only stable local reason codes may reach a report."""

    def __init__(self, reason, outcome="incomplete"):
        self.reason = reason
        self.outcome = outcome


def require(condition, reason, outcome="incomplete"):
    if not condition:
        raise Stop(reason, outcome)


def mana_event(log, topics, timestamp):
    require(len(topics) == 3, "unexpected_filter")
    return (word(log["transactionHash"]), wallet(topics[1]), wallet(topics[2]),
            decimal(log["data"]), timestamp)


def land_event(log, topics, timestamp):
    kind, count, at = LAND_EVENTS[word(topics[0])]
    require(len(topics) == count, "unexpected_filter")

    def read(parse, field):
        return parse(topics[at[field]]) if field in at else None

    grant = kind in ("update_manager", "approved_for_all")
    return (kind, log["address"].lower(), read(decimal, "token"), read(decimal, "estate"),
            read(wallet, "account"), read(wallet, "operator"),
            decimal(log["data"]) != "0" if grant else None, read(wallet, "sender"),
            word(log["transactionHash"]) if kind == "transfer" else None, timestamp)


def repaired(rows):
    # A transfer indexed before its sender and transaction were kept has
    # neither until the index's repair reads it again.
    require(all(r["kind"] != "transfer" or r["from_address"] and r["tx_hash"] for r in rows),
            "unrepaired_transfers")


class Index(NamedTuple):
    indexer: str
    network: str
    chain: int
    endpoint: str       # the walk's own provider setting for this chain
    addresses: tuple
    topics: tuple
    default_blocks: int
    max_blocks: int
    sql: str
    event: Callable
    check_rows: Callable = lambda rows: None


INDEXES = {
    "mana": Index("mana_transfers", "matic", 137, "RPC_ENDPOINT_POLYGON", (MANA,), (TRANSFER,),
                  32, 64, MANA_SQL, mana_event),
    # A day of Ethereum blocks holds a few dozen LAND and Estate events.
    "land": Index("land_authz", "ethereum", 1, "ETH_RPC_URL", (LAND, ESTATE), tuple(LAND_EVENTS),
                  7200, 7200, LAND_SQL, land_event, repaired),
}


def snapshot(index, blocks, end):
    keys = ("PATH", "HOME", "PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSFILE",
            "PGPASSWORD", "PGSSLCERT", "PGSSLKEY", "PGSSLROOTCERT", "PGSSLMODE")
    env = {k: os.environ[k] for k in keys if k in os.environ}
    host = env.get("PGHOST", "")
    require(host and "," not in host and re.fullmatch(r"[\w.-]+", env.get("PGDATABASE", "")),
            "database_configuration", "refused")
    if not host.startswith("/") and host not in LOCAL:
        env["PGSSLMODE"] = "verify-full"
        env.setdefault("PGSSLROOTCERT", "system")
    env.update(PGCONNECT_TIMEOUT="5", PGOPTIONS="-c default_transaction_read_only=on "
               "-c statement_timeout=5000 -c lock_timeout=1000")
    cmd = ["psql", "-XqAtw", "-v", "ON_ERROR_STOP=1", "-v", f"blocks={blocks}",
           "-v", f"end_block={'' if end is None else end}"]
    sql = ("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\nSET LOCAL search_path = pg_catalog;\n"
           "SET LOCAL row_security = off;" + index.sql + "ROLLBACK;\n")
    result = subprocess.run(cmd, env=env, input=sql.encode(), stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=12, check=True)
    require(result.stdout.strip(), "missing_cursor")
    data = json.loads(result.stdout)
    c = data["cursor"]
    require(c["chain_id"] == index.chain, "database_chain", "refused")
    require(c["ready"] and c["anchor_hash"], "unpublished_history")
    require(blocks - 1 <= c["hi"] <= c["anchor_block"], "outside_history")
    require(len(data["rows"]) <= MAX_ROWS, "database_row_limit")
    index.check_rows(data["rows"])
    rows = {(r.pop("block_number"), r.pop("log_index")): tuple(r.values())
            for r in map(dict, data["rows"])}
    require(len(rows) == len(data["rows"]), "duplicate_database_position")
    return c, rows


def reference(index):
    url = urlsplit(os.environ.get("INDEX_RECONCILE_RPC_URL", ""))
    require(url.hostname and url.username is None and not url.fragment and url.port != 0
            and (url.scheme == "https" or url.scheme == "http" and url.hostname in LOCAL),
            "reference_configuration", "refused")
    # Different hosts can still share a backend. The operator chooses a
    # separate provider. Reject visible reuse of the walk's endpoint.
    primary = [os.environ.get(index.endpoint, "").strip() or DEFAULT_RPC]
    for entry in os.environ.get("TRADE_RPC_URLS", "").split(","):
        chain, _, endpoint = entry.partition("=")
        if chain.strip() == str(index.chain):
            primary.append(endpoint.strip())
    for endpoint in primary:
        host = urlsplit(endpoint).hostname
        # Without a scheme there is no host to compare.
        require(host or not endpoint, "walk_endpoint", "refused")
        require(not host or host.rstrip(".") != url.hostname.rstrip("."),
                "shared_provider_host", "refused")
    return url


def unique_fields(pairs):
    fields = dict(pairs)
    require(len(fields) == len(pairs), "duplicate_rpc_field")
    return fields


class Provider:
    """One connection for the run. A provider may close it between requests."""

    def __init__(self, url):
        transport = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
        self.conn = transport(url.hostname, url.port, timeout=15)
        self.path = (url.path or "/") + ("?" + url.query if url.query else "")
        self.reused = False

    def close(self):
        with contextlib.suppress(OSError):
            self.conn.close()
        self.reused = False

    def post(self, payload):
        try:
            return self.exchange(payload)
        except ConnectionError:
            if not self.reused:
                raise
            self.close()
            return self.exchange(payload)

    def exchange(self, payload):
        self.conn.request("POST", self.path, json.dumps(payload), {"Content-Type": "application/json"})
        with self.conn.getresponse() as response:
            require(response.status == 200, "rpc_http")
            length = response.length
            body = response.read(MAX_BYTES + 1)
        require(len(body) <= MAX_BYTES, "rpc_body_limit")
        require(length is None or len(body) == length, "truncated_body")
        self.reused = True
        return json.loads(body, object_pairs_hook=unique_fields)


def quantity(s, maximum=2**63 - 1):
    require(isinstance(s, str) and re.fullmatch("0x(0|[1-9a-fA-F][0-9a-fA-F]{0,15})", s)
            and int(s, 16) <= maximum, "invalid_quantity")
    return int(s, 16)


def word(s):
    require(isinstance(s, str) and re.fullmatch("0x[0-9a-fA-F]{64}", s), "invalid_word")
    return s.lower()


def decimal(topic):
    return str(int(word(topic), 16))


def wallet(topic):
    data = word(topic)
    require(data[2:26] == "0" * 24, "invalid_address")
    return "0x" + data[26:]


def lacks_block(reply):
    """Whether a header's error says that the backend does not have the block."""
    error = reply.get("error") if isinstance(reply, dict) else None
    message = error.get("message") if isinstance(error, dict) else None
    return isinstance(message, str) and any(
        text in message.lower() for text in ("header not found", "block not found", "unknown block"))


def fetch(index, provider, cursor, stored, report):
    def result(reply, i):
        require(isinstance(reply, dict) and reply.get("jsonrpc") == "2.0"
                and type(reply.get("id")) is int and reply["id"] == i
                and "error" not in reply and "result" in reply, "rpc_response")
        return reply["result"]

    def rpc(method, *params):
        report["rpc_requests"] += 1
        i = report["rpc_requests"]
        value = result(provider.post(dict(jsonrpc="2.0", id=i, method=method, params=list(params))), i)
        require(value is not None, "rpc_response")
        return value

    def logs_with_header(tag, log_filter):
        report["rpc_requests"] += 1
        i = report["rpc_requests"]
        # The header goes first: a backend runs a batch in order, so it had
        # this block before it searched the logs.
        calls = {0: ("eth_getBlockByNumber", [tag, False]), i: ("eth_getLogs", [log_filter])}
        replies = provider.post([dict(jsonrpc="2.0", id=n, method=method, params=params)
                                 for n, (method, params) in calls.items()])
        require(isinstance(replies, list) and len(replies) == len(calls), "rpc_response")
        replies = {r.get("id"): r for r in replies if isinstance(r, dict)}
        # Before the logs: a backend behind the block can refuse them too.
        require(not lacks_block(replies.get(0)), "reference_behind")
        block = result(replies.get(0), 0)
        require(block is not None, "reference_behind")
        logs = result(replies.get(i), i)
        require(logs is not None, "rpc_response")
        return block, logs

    def header(tag):
        return read_header(tag, rpc("eth_getBlockByNumber", tag, False))

    def read_header(tag, block):
        height = quantity(block["number"])
        require(tag == "finalized" or height == int(tag, 16), "wrong_header")
        return height, word(block["hash"]), quantity(block["timestamp"])

    require(quantity(rpc("eth_chainId")) == index.chain, "reference_chain", "refused")
    tip = cursor["anchor_block"]
    final = header("finalized")
    report["finalized"] = final[0]
    require(tip <= final[0], "reference_behind")
    anchor = final if tip == final[0] else header(hex(tip))
    require(anchor[1] == cursor["anchor_hash"] and cursor["anchor_time"] in (None, anchor[2])
            and (tip < final[0] or header(hex(tip)) == anchor), "branch_mismatch")

    lo, hi = report["from_block"], report["to_block"]
    headers = {tip: anchor}

    def events():
        block, logs = logs_with_header(hex(tip), dict(
            fromBlock=hex(lo), toBlock=hex(hi), address=list(index.addresses), topics=[list(index.topics)]))
        require(read_header(hex(tip), block) == anchor, "branch_mismatch")
        require(isinstance(logs, list), "invalid_logs")
        require(len(logs) <= MAX_ROWS, "rpc_row_limit")
        rows = {}
        for log in logs:
            block = quantity(log["blockNumber"])
            key = block, quantity(log["logIndex"], 2**31 - 1)
            require(lo <= block <= hi and log.get("removed") is False, "unexpected_log")
            require(key not in rows, "duplicate_rpc_position")
            topics = log["topics"]
            require(log["address"].lower() in index.addresses and isinstance(topics, list)
                    and topics and word(topics[0]) in index.topics, "unexpected_filter")
            if block not in headers:
                require(len(headers) <= MAX_HEADERS, "rpc_header_limit")
                headers[block] = header(hex(block))
            _, block_hash, timestamp = headers[block]
            require(word(log["blockHash"]) == block_hash, "log_hash")
            if log.get("blockTimestamp") is not None:
                require(quantity(log["blockTimestamp"]) == timestamp, "log_time")
            rows[key] = index.event(log, topics, timestamp)
        return rows

    rows = events()
    if rows != stored:
        # A backend can answer with only some of the logs and no error. Report
        # only a difference the provider repeats.
        provider.close()
        time.sleep(REREAD_SECONDS)
        require(events() == rows, "unstable_logs")
    require(header(hex(tip)) == anchor, "branch_mismatch")
    return rows


def compare(stored, expected, report):
    counts = {"missing": 0, "extra": 0, "mismatch": 0}
    examples = []
    for key in sorted(stored.keys() | expected.keys()):
        if stored.get(key) == expected.get(key):
            continue
        kind = "missing" if key not in stored else "extra" if key not in expected else "mismatch"
        counts[kind] += 1
        if len(examples) < 10:
            examples.append(dict(block=key[0], log_index=key[1], kind=kind))
    report.update(counts, examples=examples, provider_events=len(expected),
                  checked_blocks=report["requested_blocks"],
                  outcome="different" if examples else "equal")


def run(index, blocks, end):
    report = dict(indexer=index.indexer, network=index.network, chain_id=index.chain,
                  requested_blocks=blocks, checked_blocks=0, rpc_requests=0)
    stage = "configuration"
    provider = None
    signal.signal(signal.SIGALRM, deadline)
    try:
        try:
            signal.alarm(DEADLINE_SECONDS)
            provider = Provider(reference(index))
            stage = "database"
            cursor, stored = snapshot(index, blocks, end)
            report.update(indexed_through=cursor["last_block"], indexed_events=len(stored),
                          from_block=cursor["hi"] - blocks + 1, to_block=cursor["hi"])
            stage = "reference"
            expected = fetch(index, provider, cursor, stored, report)
        finally:
            # Nothing may interrupt the comparison or the cleanup.
            signal.alarm(0)
        compare(stored, expected, report)
    except Stop as exc:
        report.update(outcome=exc.outcome, reason=exc.reason)
    except Exception:
        # Python exits 1 on an uncaught error, which here means a discrepancy.
        # Driver exceptions and provider errors can include credentials or payloads.
        report.update(outcome="refused" if stage == "configuration" else "incomplete",
                      reason=stage + "_error")
    finally:
        if provider:
            provider.close()
    return report


def deadline(*_):
    raise Stop("deadline")


class Arguments(argparse.ArgumentParser):
    def error(self, message):
        # A mistaken URL on the command line must stay out of scheduler logs.
        self.print_usage(sys.stderr)
        self.exit(2, "Expected --index mana or land, --blocks 1..64 for mana or 1..7200 for land, "
                     "and an optional nonnegative --to height.\n")


def main():
    parser = Arguments(description=__doc__, allow_abbrev=False)
    parser.add_argument("--index", choices=INDEXES, default="mana", help="index to check")
    parser.add_argument("--blocks", type=int, help="sample size (default and maximum: "
                        + ", ".join(f"{k} {i.default_blocks} and {i.max_blocks}" for k, i in INDEXES.items()) + ")")
    parser.add_argument("--to", type=int, help="inclusive end (default: the published height for mana, "
                        "the stored checkpoint for land)")
    args = parser.parse_args()
    index = INDEXES[args.index]
    blocks = index.default_blocks if args.blocks is None else args.blocks
    if not 1 <= blocks <= index.max_blocks or args.to is not None and not 0 <= args.to < 2**63:
        parser.error("invalid sample bounds")
    if sys.stdout is None:
        # Started with stdout closed: print would drop the report without an error.
        return EXIT["incomplete"]
    report = run(index, blocks, args.to)
    try:
        print(json.dumps(report, sort_keys=True), flush=True)
    except OSError:
        # A lost report leaves coverage unknown. Python flushes again on exit.
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
        return EXIT["incomplete"]
    return EXIT[report["outcome"]]


if __name__ == "__main__":
    sys.exit(main())
