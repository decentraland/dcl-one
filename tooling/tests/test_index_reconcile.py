"""Controls for the index reconciliation command."""

import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
TOOL = ROOT / "tooling/index-reconcile.py"
SPEC = importlib.util.spec_from_file_location("index_reconcile", TOOL)
check = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(check)
ENV = dict(PGHOST="db.example", PGDATABASE="shop", INDEX_RECONCILE_RPC_URL="https://rpc.example/private")
HASH = "0x" + "12" * 32
PRIOR = "0x" + "34" * 32
TX = "0x" + "ab" * 32
SENDER = "0x" + "11" * 20
RECIPIENT = "0x" + "22" * 20
AMOUNT = str(2**256 - 1)


def log(**changes):
    event = dict(address=check.MANA, blockHash=PRIOR, blockNumber="0x9", logIndex="0x3",
                 removed=False, transactionHash=TX, data="0x" + "ff" * 32,
                 topics=[check.TRANSFER, "0x" + "0" * 24 + SENDER[2:], "0x" + "0" * 24 + RECIPIENT[2:]])
    return event | changes


def row(**changes):
    return dict(block_number=9, log_index=3, transaction_hash=TX, sender=SENDER,
                recipient=RECIPIENT, amount=AMOUNT, timestamp=89) | changes


def pad(value):
    return "0x" + (value[2:] if isinstance(value, str) else f"{value:x}").rjust(64, "0")


# One log of each LAND kind with the row the index stores for it.
LAND_KINDS = [
    ("update_operator", check.LAND, [7, RECIPIENT], "0x", dict(token_id="7", operator=RECIPIENT)),
    ("update_manager", check.ESTATE, [SENDER, RECIPIENT, SENDER], pad(1),
     dict(account=SENDER, operator=RECIPIENT, approved=True)),
    ("approved_for_all", check.LAND, [SENDER, RECIPIENT], pad(0),
     dict(account=SENDER, operator=RECIPIENT, approved=False)),
    ("approval", check.LAND, [SENDER, RECIPIENT, 2**256 - 1], "0x",
     dict(account=SENDER, operator=RECIPIENT, token_id=AMOUNT)),
    *[("transfer", check.LAND, [SENDER, RECIPIENT, 7], "0x1234",
       dict(from_address=SENDER, account=RECIPIENT, token_id="7", tx_hash=TX))] * 3,
    ("add_land", check.ESTATE, [5, 7], "0x", dict(estate_id="5", token_id="7")),
    ("remove_land", check.ESTATE, [5, 7, SENDER], "0x", dict(estate_id="5", token_id="7", account=SENDER)),
]


def land_samples():
    logs, rows = [], []
    for i, (topic0, (kind, address, args, data, stored)) in enumerate(zip(check.LAND_EVENTS, LAND_KINDS)):
        assert check.LAND_EVENTS[topic0][0] == kind
        logs.append(log(address=address.upper().replace("X", "x"), logIndex=hex(i), data=data,
                        topics=[topic0, *map(pad, args)]))
        rows.append(dict(block_number=9, log_index=i, kind=kind, token_address=address)
                    | dict.fromkeys(("token_id", "estate_id", "account", "operator", "approved",
                                     "from_address", "tx_hash")) | stored | dict(block_time=89))
    return logs, rows


def response(request, events, chain=137):
    if isinstance(request, list):
        return [response(call, events, chain) for call in request]
    method, params = request["method"], request["params"]
    if method == "eth_chainId":
        value = hex(chain)
    elif method == "eth_getBlockByNumber":
        n = 12 if params[0] == "finalized" else int(params[0], 16)
        value = dict(number=hex(n), hash={9: PRIOR, 10: HASH}.get(n, "0x" + "56" * 32),
                     timestamp=hex(n + 80))
    else:
        assert method == "eth_getLogs"
        value = events
    return dict(jsonrpc="2.0", id=request["id"], result=value)


class Reconcile(unittest.TestCase):
    def sample(self, *, rows=None, logs=None, cursor=None, env=None, modify=None, db_error=None,
               index="mana", blocks=2):
        index = check.INDEXES[index]
        data = dict(cursor=dict(chain_id=index.chain, last_block=10, hi=10, anchor_block=10,
                                anchor_hash=HASH, anchor_time=90, ready=True) | (cursor or {}),
                    rows=[row()] if rows is None else rows)
        self.calls = []

        def post(request):
            batch = request if isinstance(request, list) else [request]
            self.calls += [(call["method"], call["params"]) for call in batch]
            replies = response(batch, [log()] if logs is None else logs, index.chain)
            replies = [modify(reply) for reply in replies] if modify else replies
            return replies[::-1] if isinstance(request, list) else replies[0]

        with (patch.dict(os.environ, ENV if env is None else env, clear=True),
              patch.object(check.Provider, "post", side_effect=post),
              patch.object(check.time, "sleep"),
              patch.object(subprocess, "run", side_effect=db_error) as db):
            db.return_value.stdout = json.dumps(data).encode()
            result = check.run(index, blocks, None)
            self.db = db
        self.assertNotIn("private", json.dumps(result))
        if result["outcome"] in ("refused", "incomplete"):
            self.assertEqual(result["checked_blocks"], 0)
            self.assertNotIn("missing", result)
        return result

    def test_filters_follow_the_writer_and_each_header_is_read_once_plus_the_anchor(self):
        src = ROOT / "services/catalyst/shop/src"
        venues = (src / "mana/venues.rs").read_text().split("let polygon = Chain {")[1].split("marketplaces:")[0]
        self.assertIn(f'mana: address!("{check.MANA}")', venues)
        self.assertIn(f'pub const TRANSFER: &str = "{check.TRANSFER}"',
                      (src / "market/mana_transfers.rs").read_text())
        report = self.sample(rows=[row(), row(log_index=4)],
                             logs=[log(logIndex="0x4"), log(transactionHash="0x" + TX[2:].upper())])
        self.assertEqual((report["outcome"], report["checked_blocks"], report["rpc_requests"]),
                         ("equal", 2, 6))
        header = "eth_getBlockByNumber"
        self.assertEqual(self.calls, [
            ("eth_chainId", []), (header, ["finalized", False]), (header, ["0xa", False]),
            (header, ["0xa", False]), ("eth_getLogs", [dict(fromBlock="0x9", toBlock="0xa",
                                  address=[check.MANA], topics=[[check.TRANSFER]])]),
            (header, ["0x9", False]), (header, ["0xa", False])])
        self.assertEqual(self.sample(rows=[], logs=[])["provider_events"], 0)

    def test_missing_extra_and_same_position_changed_are_distinct(self):
        result = self.sample(rows=[row(log_index=1), row(log_index=2, amount="0")],
                             logs=[log(logIndex="0x2"), log()])
        self.assertEqual(result["outcome"], "different")
        self.assertEqual([result[k] for k in ("missing", "extra", "mismatch")], [1, 1, 1])
        self.assertEqual([e["kind"] for e in result["examples"]], ["extra", "mismatch", "missing"])
        for hidden in (SENDER, RECIPIENT, AMOUNT, TX):
            self.assertNotIn(hidden, json.dumps(result))
        result = self.sample(rows=[], logs=[log(logIndex=hex(i)) for i in range(30)])
        self.assertEqual((result["missing"], len(result["examples"])), (30, 10))

    def test_a_difference_is_reported_only_when_the_provider_repeats_it(self):
        def late(reply):
            # The first log read misses the newest event.
            return reply | dict(result=[]) if reply["id"] == 4 else reply
        report = self.sample(modify=late)
        self.assertEqual((report["reason"], report["rpc_requests"]), ("unstable_logs", 6))
        report = self.sample(logs=[])
        self.assertEqual((report["outcome"], report["extra"], report["rpc_requests"]), ("different", 1, 6))
        report = self.sample(rows=[])
        self.assertEqual((report["outcome"], report["missing"], report["rpc_requests"]), ("different", 1, 7))
        self.assertEqual([m for m, _ in self.calls].count("eth_getLogs"), 2)

    def test_logs_count_only_from_a_backend_with_the_branch_block(self):
        # The backend repeats the omission, so reading again cannot reveal it.
        for change, why in [
            (dict(result=None), "reference_behind"),
            (dict(result=dict(number="0xa", hash=PRIOR, timestamp="0x5a")), "branch_mismatch"),
            (dict(result=dict(number="0x9", hash=HASH, timestamp="0x5a")), "wrong_header"),
            (dict(error=dict(code=-32003, message="private")), "rpc_response"),
            (dict(error=dict(code=-32000, message="private: header not found")), "reference_behind"),
            (dict(error=dict(code=-32000, message="Block Not Found")), "reference_behind"),
            (dict(error=dict(code=-39001, message="Unknown block")), "reference_behind"),
            (dict(error=dict(code=429, message=None)), "rpc_response"),
            (dict(error="header not found"), "rpc_response"),
            (dict(id=4), "rpc_response"),
        ]:
            with self.subTest(why=why, change=change):
                report = self.sample(logs=[], modify=lambda r: r | change if r["id"] == 0 else r)
                self.assertEqual((report["outcome"], report["reason"], report["rpc_requests"]),
                                 ("incomplete", why, 4))

    def test_a_backend_without_the_branch_block_is_behind_also_when_it_refuses_the_logs(self):
        def behind(reply):
            if reply["id"] == 0:
                return reply | dict(result=None)
            if reply["id"] == 4:
                return dict(jsonrpc="2.0", id=4, error=dict(code=-32602, message="past the head"))
            return reply
        report = self.sample(modify=behind)
        self.assertEqual((report["outcome"], report["reason"], report["rpc_requests"]),
                         ("incomplete", "reference_behind", 4))

    def test_one_connection_serves_the_run_and_a_closed_one_is_replaced(self):
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        from threading import Thread
        opened, hang_up = [], set()

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def setup(self):
                super().setup()
                opened.append(self)

            def log_message(self, *args):
                pass

            def do_POST(self):
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if request["id"] in hang_up:
                    hang_up.remove(request["id"])
                    self.close_connection = True
                    return
                body = json.dumps(dict(id=request["id"])).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        server = self.enterContext(ThreadingHTTPServer(("127.0.0.1", 0), Handler))
        server.daemon_threads = True
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        provider = check.Provider(check.urlsplit(f"http://127.0.0.1:{server.server_port}/key?a=b"))
        self.addCleanup(provider.close)
        for i in range(5):
            self.assertEqual(provider.post(dict(id=i)), dict(id=i))
        self.assertEqual(len(opened), 1)
        hang_up.add(6)
        self.assertEqual(provider.post(dict(id=6)), dict(id=6))
        self.assertEqual(len(opened), 2)
        # A connection that never answered is not worth a second try.
        provider.close()
        hang_up.add(7)
        with self.assertRaises(ConnectionError):
            provider.post(dict(id=7))
        self.assertEqual(len(opened), 3)

    def test_every_persisted_field_matters(self):
        for change in (dict(transaction_hash=HASH), dict(sender=RECIPIENT),
                       dict(recipient=SENDER), dict(amount="1"), dict(timestamp=88)):
            with self.subTest(change=change):
                self.assertEqual(self.sample(rows=[row(**change)])["mismatch"], 1)

    def test_explicit_configuration_and_no_fallback_or_credential_in_argv(self):
        for override in (dict(INDEX_RECONCILE_RPC_URL=""),
                         dict(INDEX_RECONCILE_RPC_URL="http://rpc.example/private"),
                         dict(INDEX_RECONCILE_RPC_URL="https://user:private@rpc.example/"),
                         dict(TRADE_RPC_URLS="1=https://eth.example,137=https://RPC.example/other"),
                         dict(RPC_ENDPOINT_POLYGON="https://rpc.example./other"),
                         dict(PGDATABASE="postgres://db.example/private")):
            with self.subTest(override=override):
                self.assertEqual(self.sample(env=ENV | override)["outcome"], "refused")
                self.assertEqual(self.calls, [])
                self.db.assert_not_called()
        # A walk without an endpoint of its own reads the node's default.
        self.assertIn(f'format!("{check.DEFAULT_RPC}/{{chain}}', (ROOT / "services/catalyst/config/src/config.rs").read_text())
        for index, chain, walk in (("mana", 137, "RPC_ENDPOINT_POLYGON"), ("land", 1, "ETH_RPC_URL")):
            default = ENV | dict(INDEX_RECONCILE_RPC_URL=f"{check.DEFAULT_RPC}/private")
            for override in ({}, {walk: " "}, dict(TRADE_RPC_URLS=f"{chain}=https://walk.example")):
                with self.subTest(index=index, override=override):
                    report = self.sample(index=index, env=default | override)
                    self.assertEqual((report["outcome"], report["reason"]), ("refused", "shared_provider_host"))
                    self.assertEqual(self.calls, [])
            for override in ({walk: "walk.example"}, {walk: "rpc.decentraland.org:443/polygon"},
                             dict(TRADE_RPC_URLS=f"{chain}=walk.example")):
                with self.subTest(index=index, override=override):
                    report = self.sample(index=index, env=default | {walk: "https://walk.example"} | override)
                    self.assertEqual((report["outcome"], report["reason"]), ("refused", "walk_endpoint"))
                    self.assertEqual(self.calls, [])
            report = self.sample(index=index, rows=[], logs=[], env=default | {walk: "https://walk.example"})
            self.assertEqual(report["outcome"], "equal")
        self.sample(env=ENV | dict(PGPASSWORD="private", PGSERVICE="private", PGOPTIONS="-c role=other"))
        call = self.db.call_args
        self.assertNotIn("private", str(call.args))
        env = call.kwargs["env"]
        self.assertNotIn("INDEX_RECONCILE_RPC_URL", env)
        self.assertNotIn("PGSERVICE", env)
        self.assertEqual(env["PGSSLMODE"], "verify-full")
        self.assertIn("default_transaction_read_only=on", env["PGOPTIONS"])
        self.assertNotIn("role=", env["PGOPTIONS"])
        self.assertIn(b"REPEATABLE READ READ ONLY", call.kwargs["input"])

    def test_unavailable_database_and_ineligible_history_never_send_requests(self):
        self.assertEqual(self.sample(db_error=OSError("private"))["reason"], "database_error")
        self.assertEqual(self.calls, [])
        for cursor in (dict(chain_id=80002), dict(chain_id=None), dict(ready=False),
                       dict(anchor_hash=None), dict(hi=11)):
            with self.subTest(cursor=cursor):
                self.assertIn(self.sample(cursor=cursor)["outcome"], ("refused", "incomplete"))
                self.assertEqual(self.calls, [])
        self.assertEqual(self.sample(rows=[row()] * 1025)["reason"], "database_row_limit")
        self.assertEqual(self.calls, [])

    def test_rpc_error_wrong_chain_lag_or_branch_change_cannot_yield_a_difference(self):
        for request_id, replacement, why in [
            (1, dict(result="0x1"), "reference_chain"),
            (2, dict(result=dict(number="0x9", hash=PRIOR, timestamp="0x59")), "reference_behind"),
            (2, dict(result=dict(number="0xa", hash=PRIOR, timestamp="0x5a")), "branch_mismatch"),
            (3, dict(result=dict(number="0xc", hash=HASH, timestamp="0x5a")), "wrong_header"),
            (4, dict(error="private"), "rpc_response"),
            (4, dict(id=3), "rpc_response"),
            (4, dict(result=None), "rpc_response"),
            (7, dict(result=dict(number="0xa", hash=PRIOR, timestamp="0x5a")), "branch_mismatch"),
        ]:
            with self.subTest(request_id=request_id, why=why):
                result = self.sample(rows=[], modify=lambda r: r | replacement if r["id"] == request_id else r)
                self.assertEqual(result["reason"], why)
                self.assertEqual(result["rpc_requests"], request_id)
                # Requests 4 and 6 read the logs, and carry a header with them.
                self.assertEqual(len(self.calls), request_id + (request_id >= 4) + (request_id >= 6))

    def test_a_log_time_is_optional(self):
        for time in ({}, dict(blockTimestamp=None), dict(blockTimestamp="0x59")):
            with self.subTest(time=time):
                self.assertEqual(self.sample(logs=[log(**time)])["outcome"], "equal")

    def test_ambiguous_or_malformed_logs_are_incomplete(self):
        topics = log()["topics"]
        for changes in (dict(blockNumber="0x8"), dict(blockNumber="0xb"), dict(logIndex="0x80000000"),
                        dict(removed=True), dict(removed=None), dict(blockHash=HASH),
                        dict(blockTimestamp="0x39"), dict(blockTimestamp=""), dict(address=SENDER), dict(topics=topics[:2]),
                        dict(topics=[HASH, *topics[1:]]), dict(topics=[topics[0], HASH, topics[2]]),
                        dict(transactionHash=None), dict(data="0x01")):
            with self.subTest(changes=changes):
                self.assertEqual(self.sample(logs=[log(**changes)])["outcome"], "incomplete")
        self.assertEqual(self.sample(logs=[log(), log()])["reason"], "duplicate_rpc_position")
        self.assertEqual(self.sample(logs=[log()] * 1025)["reason"], "rpc_row_limit")

    def test_land_events_follow_the_writer(self):
        src = ROOT / "services/catalyst/land-authz/src"
        topics = dict(re.findall(r'pub const TOPIC_(\w+): &str =\s*"(0x[0-9a-f]{64})"', (src / "events.rs").read_text()))
        # Estate documents carry names, which the rights history leaves out.
        documents = {topics.pop("CREATE_ESTATE"), topics.pop("UPDATE")}
        self.assertEqual(set(check.LAND_EVENTS), set(topics.values()))
        self.assertTrue(documents.isdisjoint(check.LAND_EVENTS))
        registries = (ROOT / "services/catalyst/chain-index/src/registries.rs").read_text()
        for name in ("LAND", "ESTATE"):
            self.assertRegex(registries, rf'pub const {name}_REGISTRY_MAINNET: &str =\s*"{getattr(check, name)}"')

    def test_land_compares_every_kind_and_field(self):
        logs, rows = land_samples()
        report = self.sample(index="land", rows=rows, logs=logs)
        self.assertEqual((report["outcome"], report["provider_events"], report["chain_id"]), ("equal", 9, 1))
        self.assertEqual(self.calls[4][1][0]["address"], [check.LAND, check.ESTATE])
        for i, stored in enumerate(rows):
            for field in list(stored)[2:]:
                if stored["kind"] == "transfer" and field in ("from_address", "tx_hash"):
                    changed = PRIOR
                else:
                    changed = "changed" if stored[field] is None else None
                with self.subTest(kind=stored["kind"], field=field):
                    altered = [r | ({field: changed} if j == i else {}) for j, r in enumerate(rows)]
                    self.assertEqual(self.sample(index="land", rows=altered, logs=logs)["mismatch"], 1)

    def test_land_checks_the_checkpoint_while_its_cursor_is_past_finality(self):
        logs, rows = land_samples()
        cursor = dict(last_block=200, anchor_time=None)
        report = self.sample(index="land", rows=rows[1:], logs=logs, cursor=cursor)
        self.assertEqual((report["missing"], report["to_block"], report["indexed_through"], report["finalized"]),
                         (1, 10, 200, 12))
        report = self.sample(index="land", cursor=cursor | dict(anchor_hash=PRIOR), rows=[], logs=[])
        self.assertEqual(report["reason"], "branch_mismatch")

    def test_land_history_awaiting_repair_or_too_dense_is_incomplete(self):
        logs, rows = land_samples()
        for field in ("from_address", "tx_hash"):
            old = [r | ({field: None} if r["log_index"] == 4 else {}) for r in rows]
            self.assertEqual(self.sample(index="land", rows=old, logs=logs)["reason"], "unrepaired_transfers")
            self.assertEqual(self.calls, [])
        tip = check.MAX_HEADERS + 20
        dense = [logs[0] | dict(blockNumber=hex(n), blockHash="0x" + "56" * 32) for n in range(11, tip)]

        def finalized(reply):
            if reply["id"] in (0, 2, 3):
                reply["result"].update(number=hex(tip), hash=HASH, timestamp="0x5a")
            return reply
        report = self.sample(index="land", rows=[], logs=dense, blocks=tip, modify=finalized,
                             cursor=dict(last_block=500, hi=tip, anchor_block=tip, anchor_time=None))
        self.assertEqual((report["reason"], report["rpc_requests"]), ("rpc_header_limit", 68))

    def test_transport_bounds_and_redaction(self):
        for status, length, body, reason in [
            (302, 0, b"", "rpc_http"),
            (200, 2**30, b"{}", "truncated_body"),
            (200, None, b"a" * (check.MAX_BYTES + 1), "rpc_body_limit"),
            (200, None, b'{"result":[1], "result":[]}', "duplicate_rpc_field"),
        ]:
            with self.subTest(reason=reason), patch("http.client.HTTPSConnection") as conn:
                response = conn.return_value.getresponse.return_value.__enter__.return_value
                response.status, response.length, response.read.return_value = status, length, body
                with self.assertRaises(check.Stop) as raised:
                    check.Provider(check.urlsplit(ENV["INDEX_RECONCILE_RPC_URL"])).post({})
                self.assertEqual(raised.exception.reason, reason)
                if status == 200:
                    response.read.assert_called_once_with(check.MAX_BYTES + 1)

    def test_a_failure_of_the_check_never_exits_as_a_difference(self):
        def expire(reply):
            signal.raise_signal(signal.SIGALRM)
            return reply

        def fail(reply):
            raise IndexError("private")

        for modify, reason in [(expire, "deadline"), (fail, "reference_error")]:
            with self.subTest(reason=reason):
                report = self.sample(rows=[], modify=modify)
                self.assertEqual((report["outcome"], report["reason"]), ("incomplete", reason))

        # The deadline is off by the time the comparison and the cleanup run.
        left = []
        compare = check.compare
        with (patch.object(check, "compare", side_effect=lambda *a: (left.append(signal.alarm(0)), compare(*a))),
              patch.object(check.Provider, "close", side_effect=lambda: left.append(signal.alarm(0)))):
            self.assertEqual(self.sample()["outcome"], "equal")
        self.assertEqual(left, [0, 0])

        with patch.object(check, "run", return_value=dict(outcome="equal")), patch.object(sys, "argv", [str(TOOL)]):
            with patch("builtins.print"):
                self.assertEqual(check.main(), 0)
        for command in ("import os, sys; os.close(1); os.open(os.devnull, os.O_RDONLY)",
                        "import os, sys; r, w = os.pipe(); os.dup2(w, 1); os.close(w); os.close(r)"):
            with self.subTest(command=command):
                p = subprocess.run([sys.executable, "-c", f"{command}; import runpy; sys.argv = ['check']; "
                                    f"runpy.run_path({str(TOOL)!r}, run_name='__main__')"],
                                   capture_output=True, env={})
                self.assertEqual((p.returncode, p.stderr), (3, b""))

    def test_a_closed_stdout_stops_the_check_before_it_runs(self):
        p = subprocess.run(["/bin/sh", "-c", 'exec "$@" >&-', "sh", sys.executable, TOOL],
                           stderr=subprocess.PIPE, env={})
        self.assertEqual((p.returncode, p.stderr), (3, b""))
        with (patch.object(sys, "stdout", None), patch.object(sys, "argv", [str(TOOL)]),
              patch.object(check, "run") as run):
            self.assertEqual(check.main(), 3)
        run.assert_not_called()

    def test_cli_rejects_unbounded_samples(self):
        for args in (["--blocks", "0"], ["--blocks", "65"], ["--to", "-1"], ["--to", str(2**63)],
                     ["--index", "land", "--blocks", "7201"], ["--index", "nft"],
                     ["--url", ENV["INDEX_RECONCILE_RPC_URL"]]):
            with self.subTest(args=args):
                p = subprocess.run([sys.executable, TOOL, *args], capture_output=True, env={})
                self.assertEqual(p.returncode, 2)
                self.assertNotIn(b"private", p.stdout + p.stderr)


@unittest.skipUnless(all(shutil.which(b) for b in ("initdb", "pg_ctl", "psql")),
                     "requires PostgreSQL server tools")
class LocalReconcile(unittest.TestCase):
    def serve(self, events, chain):
        from http.server import BaseHTTPRequestHandler, HTTPServer
        from threading import Thread

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                body = json.dumps(response(request, events, chain)).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        server = self.enterContext(HTTPServer(("127.0.0.1", 0), Handler))
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_port}"

    def reader(self, schema, tables, setup, url, *command):
        """A database holding `tables`, and the command over it as a role that can only read them."""
        from tooling.tests.migration_harness import migrate, private_postgres_cluster

        database = self.enterContext(private_postgres_cluster()) + "/postgres"
        text = (ROOT / "schemas" / schema).read_text()
        area = tables[0].split(".")[0]
        ddl = [f"CREATE SCHEMA {area};"]
        for name in tables:
            start = text.index(f"CREATE TABLE {name} (")
            ddl.append(text[start:text.index("\n);", start) + 3])
        migrate.psql(database, "\n".join(ddl) + f"""
            CREATE ROLE reader LOGIN;
            GRANT USAGE ON SCHEMA {area} TO reader;
            GRANT SELECT ON {", ".join(tables)} TO reader;
        """ + setup)
        env = migrate.connection_env(database, read_only=True)
        env.update(PGUSER="reader", INDEX_RECONCILE_RPC_URL=url)
        for name in ("TRADE_RPC_URLS", "RPC_ENDPOINT_POLYGON", "ETH_RPC_URL"):
            env.pop(name, None)

        def invoke(expected, *args):
            p = subprocess.run([sys.executable, TOOL, *command, "--blocks", "2", *args], env=env,
                               capture_output=True, timeout=15)
            self.assertEqual(p.stderr, b"")
            self.assertEqual(p.returncode, expected, p.stdout)
            return json.loads(p.stdout)
        return invoke, lambda sql: migrate.psql(database, sql)

    def test_published_history_over_psql_and_loopback_rpc(self):
        invoke, psql = self.reader("30_shop.sql", ("shop.chain_cursor", "shop.mana_transfer"), f"""
            INSERT INTO shop.chain_cursor
              (indexer, network, chain_id, start_block, last_block, last_block_hash, last_block_time,
               full_history, folded_block, folded_at)
            VALUES ('mana_transfers', 'matic', 137, 0, 10, '{HASH}', 90, true, 10, timezone('UTC', now()));
        """, self.serve([log()], 137))
        self.assertEqual(invoke(1)["missing"], 1)
        psql(f"""
            INSERT INTO shop.mana_transfer VALUES ('matic', 9, 3, '{TX}', '{SENDER}', '{RECIPIENT}', {AMOUNT}, 89);
        """)
        self.assertEqual(invoke(0, "--to", "9")["from_block"], 8)
        for change in ("last_block_time = NULL", "last_block_time = 90, folded_at = timezone('UTC', now()) - interval '31 min'"):
            psql(f"UPDATE shop.chain_cursor SET {change};")
            self.assertEqual(invoke(3)["reason"], "unpublished_history")

    def test_published_land_history_over_psql_and_loopback_rpc(self):
        logs, rows = land_samples()
        invoke, psql = self.reader("33_land_authz.sql", ("land_authz.index_cursor", "land_authz.authz_event"), f"""
            INSERT INTO land_authz.index_cursor
              (network, land_registry, estate_registry, last_block, folded_block, folded_at,
               full_replay_started, history_timestamps_ready, checkpoint_block, checkpoint_hash)
            VALUES ('ethereum-mainnet', '{check.LAND}', '{check.ESTATE}', 200, 200, timezone('UTC', now()),
                    true, true, 10, '{HASH}');
        """, self.serve(logs, 1), "--index", "land")
        self.assertEqual(invoke(1)["missing"], len(logs))
        psql("INSERT INTO land_authz.authz_event SELECT * FROM json_populate_recordset("
             f"NULL::land_authz.authz_event, '{json.dumps(rows)}');")
        # An index that once followed other registries keeps their events, unrepaired.
        psql(f"""
            INSERT INTO land_authz.authz_event (block_number, log_index, block_time, token_address, kind, token_id, account)
            VALUES (9, 99, 89, '{RECIPIENT}', 'transfer', 7, '{SENDER}');
        """)
        report = invoke(0)
        self.assertEqual((report["indexed_events"], report["indexed_through"], report["to_block"]), (9, 200, 10))
        self.assertEqual(invoke(3, "--to", "11")["reason"], "outside_history")
        # The walk has committed blocks its next publication will cover.
        psql("UPDATE land_authz.index_cursor SET folded_block = 10;")
        self.assertEqual(invoke(0)["to_block"], 10)
        for change, code, reason in [
            ("folded_block = NULL", 3, "unpublished_history"),
            ("folded_block = 9", 3, "unpublished_history"),
            ("folded_block = 10, folded_at = timezone('UTC', now()) - interval '31 min'", 3, "unpublished_history"),
            ("folded_block = 200, folded_at = timezone('UTC', now()), history_timestamps_ready = false", 3,
             "unpublished_history"),
            ("history_timestamps_ready = true, checkpoint_block = NULL, checkpoint_hash = NULL", 3, "unpublished_history"),
            (f"estate_registry = '{SENDER}'", 4, "database_chain"),
        ]:
            psql(f"UPDATE land_authz.index_cursor SET {change};")
            with self.subTest(change=change):
                self.assertEqual(invoke(code)["reason"], reason)
