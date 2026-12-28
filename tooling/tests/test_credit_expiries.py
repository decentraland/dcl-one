"""Exercise the Credits cutover guard against PostgreSQL with a deterministic chain reader."""
import contextlib
import io
import os
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from tooling.tests.migration_harness import migrate, private_postgres_cluster


check = migrate.load_helper('credit_expiries')
HASH = '0x' + 'a' * 64
SALT = '0x' + '1' * 64
WALLET = '0x' + '2' * 40


class ExpiryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        url = cls.enterClassContext(private_postgres_cluster())
        cls.target = url + '/target'
        cls.live = url + '/postgres'
        cls.snapshot = url + '/snapshot'
        migrate.psql(cls.live, """
            CREATE DATABASE snapshot;
            CREATE DATABASE target;
            CREATE ROLE squid_credits_user_1;
            CREATE SCHEMA squid_credits;
            CREATE SCHEMA squid_credits_1_processor;
            CREATE TABLE squid_credits.credit_consumption(credit_id text);
            ALTER TABLE squid_credits.credit_consumption OWNER TO squid_credits_user_1;
            CREATE TABLE squid_credits_1_processor.status(id int PRIMARY KEY, height int, hash text);
            CREATE TABLE public.squids(name text PRIMARY KEY, schema text);
        """)
        for db in (cls.live, cls.snapshot):
            migrate.psql(db, """
                CREATE TABLE stripe_orders(id text, status text, created_at bigint,
                    payment_intent_id text, reversal_usd_cents bigint, restored_usd_cents bigint,
                    dispute_reversed_usd_cents bigint, reversed_at bigint, restored_at bigint,
                    facts_reversed_at bigint, facts_restored_at bigint,
                    stripe_legacy_activity_at bigint, stripe_disputes_verified_at bigint);
                CREATE TABLE stripe_payment_disputes(dispute_id text, outcome text,
                    reconciled_at bigint, updated_at bigint, payment_intent_id text,
                    inquiry boolean DEFAULT false, verified_at bigint);
                CREATE TABLE stripe_payment_refunds(payment_intent_id text,
                    reconciled_at bigint, updated_at bigint);
                CREATE TABLE usd_purchase_intents(
                    id int, status text, salt text, user_address text, usd_cents bigint,
                    expires_at bigint, mana_settled_wei numeric, submitted_tx_hash text);
            """)

    def setUp(self):
        self.timestamp = int(time.time()) - 10
        self.chain = 80002
        self.finalized = 111
        self.hash = HASH
        migrate.psql(self.live, f"""
            TRUNCATE public.squids, squid_credits_1_processor.status, squid_credits.credit_consumption;
            INSERT INTO public.squids VALUES ('credits','squid_credits_1');
            INSERT INTO squid_credits_1_processor.status VALUES (0,100,'{HASH}');
        """)
        self.both(f"""
            TRUNCATE usd_purchase_intents, stripe_orders, stripe_payment_refunds, stripe_payment_disputes;
            INSERT INTO usd_purchase_intents VALUES
                (1,'EXPIRED','{SALT}','{WALLET}',10,{self.timestamp - 1},NULL,'{HASH}'),
                (2,'EXPIRED','{SALT}','{WALLET}',20,{self.timestamp - 1},NULL,'{HASH}');
        """)

    def both(self, sql):
        for db in (self.snapshot, self.live):
            migrate.psql(db, sql)

    def rpc(self, endpoint, method, params):
        if method == 'eth_chainId':
            return hex(self.chain)
        self.assertEqual(method, 'eth_getBlockByNumber')
        number = self.finalized if params[0] == 'finalized' else int(params[0], 16)
        return dict(number=hex(number), timestamp=hex(self.timestamp + number - 100), hash=self.hash)

    def invoke(self, *options, rpc=None, expected=1, step='cutover_guard', verify=True, chain=80002):
        args = ['run', 'credits-server', '--step', step, *options]
        if verify:
            args.extend(['--verify-credit-expiries', str(chain)])
        env = dict(CREDITS_SERVER_DATABASE_URL=self.snapshot, CREDITS_LIVE_DATABASE_URL=self.live,
                   CREDITS_RPC_URL='https://rpc.invalid/private', TARGET_DATABASE_URL=self.target)
        output = io.StringIO()
        with patch.dict(os.environ, env), patch.object(check, 'rpc', side_effect=rpc or self.rpc), \
                contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            result = migrate.main(args)
        text = output.getvalue()
        self.assertEqual(result, expected, text)
        for secret in (WALLET, SALT, HASH, self.live, env['CREDITS_RPC_URL']):
            self.assertNotIn(secret, text)
        return text

    def test_default_refuses_expiry_and_proof_is_required_again_on_resume(self):
        self.assertIn('upstream liabilities', self.invoke(verify=False))
        for opts in [('--dry-run',), (), ('--since', 'last')]:
            self.assertIn('expired lines=2, salts=1, held lines=0', self.invoke(*opts, expected=0))
        migrate.psql(self.live, f"INSERT INTO squid_credits.credit_consumption VALUES ('{SALT}'), ('{SALT}')")
        for step in ('cutover_guard', 'wallet', 'purchase', 'ledger'):
            self.assertIn('held lines=2', self.invoke(step=step))
        self.assertIn('upstream liabilities', self.invoke(verify=False))
        self.assertEqual(migrate.psql(self.snapshot, "SELECT count(*) FROM usd_purchase_intents WHERE status='EXPIRED'").strip(), '2')

    def test_live_payment_and_snapshot_payment_each_block(self):
        for db in (self.live, self.snapshot):
            for sql in ("INSERT INTO stripe_orders(id,status,created_at) VALUES ('o','initiated',extract(epoch FROM now())*1000)",
                        "INSERT INTO stripe_payment_refunds VALUES ('refund',9,10)",
                        "INSERT INTO stripe_payment_disputes(dispute_id) VALUES ('open')"):
                with self.subTest(db=db, sql=sql):
                    migrate.psql(db, sql)
                    self.assertIn('liabilities', self.invoke('--dry-run'))
                    migrate.psql(db, 'TRUNCATE stripe_orders, stripe_payment_disputes, stripe_payment_refunds')

    def test_pending_consumption_and_linked_settlement(self):
        for change, reason in [
                ("status='PENDING'", 'other blockers=1'),
                ('expires_at=' + str(self.timestamp), 'inconsistent lines'),
                ('mana_settled_wei=1', 'held lines=1'),
                (f"status='SETTLED',salt='{HASH}'", 'missing indexed settlement'),
                ("status='SETTLED',submitted_tx_hash=NULL", 'inconsistent lines'),
                ('id=1', 'invalid intent data'), ('salt=NULL', 'invalid intent data'),
                ("status='UNKNOWN'", 'invalid intent data'), ('expires_at=NULL', 'invalid intent data')]:
            with self.subTest(change=change):
                self.both(f'UPDATE usd_purchase_intents SET {change} WHERE id=2')
                self.assertIn(reason, self.invoke('--dry-run'))
                self.both(f"""UPDATE usd_purchase_intents SET id=2,status='EXPIRED',salt='{SALT}',
                            mana_settled_wei=NULL,submitted_tx_hash='{HASH}',expires_at={self.timestamp - 1}
                            WHERE usd_cents=20""")

    def test_same_wallet_total_cannot_hide_drift_or_an_empty_snapshot(self):
        for sql in ('UPDATE usd_purchase_intents SET usd_cents=30-usd_cents', 'TRUNCATE usd_purchase_intents'):
            migrate.psql(self.snapshot, sql)
            self.assertIn('mismatched intent snapshot', self.invoke('--dry-run'))

    def test_expiry_at_measured_second_is_still_held(self):
        self.both(f'UPDATE usd_purchase_intents SET expires_at={self.timestamp}')
        self.assertIn('held lines=2', self.invoke('--dry-run'))

    def test_linked_settlement_requires_reconciliation_and_an_indexed_anchor(self):
        self.both(f"UPDATE usd_purchase_intents SET status='SETTLED', salt='{HASH}' WHERE id=2")
        migrate.psql(self.live, f"INSERT INTO squid_credits.credit_consumption VALUES ('{HASH}')")
        self.assertIn('held lines=1', self.invoke('--dry-run'))
        self.both("UPDATE usd_purchase_intents SET status='SETTLED' WHERE id=1")
        self.invoke('--dry-run', expected=0)
        migrate.psql(self.live, 'TRUNCATE squid_credits.credit_consumption')
        self.assertIn('missing indexed settlement', self.invoke('--dry-run'))

    def test_guard_cannot_be_skipped_or_applied_to_other_sources(self):
        for args in (['all'], ['credits-server', '--skip-unconfigured'],
                     ['credits-server', '--step', 'studio'], ['shop-server']):
            with contextlib.redirect_stderr(io.StringIO()) as err:
                self.assertEqual(migrate.main(['run', *args, '--verify-credit-expiries', '80002']), 1)
            self.assertIn('explicit credits-server', err.getvalue())

    def test_changed_consumption_table_owner(self):
        migrate.psql(self.live, 'ALTER TABLE squid_credits.credit_consumption OWNER TO postgres')
        try:
            self.assertIn('deployment changed', self.invoke('--dry-run'))
        finally:
            migrate.psql(self.live, 'ALTER TABLE squid_credits.credit_consumption OWNER TO squid_credits_user_1')

    def test_advanced_processor_is_still_checked_against_rpc(self):
        def advance(*args):
            if args[1] == 'eth_getBlockByNumber':
                migrate.psql(self.live, f"UPDATE squid_credits_1_processor.status SET height=101, hash='{SALT}'")
            return self.rpc(*args)
        self.assertIn('advanced processor differs', self.invoke('--dry-run', rpc=advance))

    def test_wrong_network_stale_head_unfinalized_and_reorg(self):
        for field, value, reason in [('chain', 137, 'wrong Credits chain'), ('finalized', 99, 'not final'),
                                     ('hash', SALT, 'hash differs'), ('timestamp', self.timestamp - 600, 'stale')]:
            with self.subTest(field=field), patch.object(self, field, value):
                self.assertIn(reason, self.invoke('--dry-run'))

        def reorg(*args):
            reply = self.rpc(*args)
            if args[2] and args[2][0] == 'finalized':
                self.hash = SALT
            return reply
        self.assertIn('block changed', self.invoke('--dry-run', rpc=reorg))

    def test_promotion_while_checking_rpc(self):
        def promote(*args):
            if args[1] == 'eth_getBlockByNumber':
                migrate.psql(self.live, "UPDATE public.squids SET schema='squid_credits_2'")
            return self.rpc(*args)
        self.assertIn('deployment changed', self.invoke('--dry-run', rpc=promote))

    def test_unknown_evidence_and_redaction(self):
        self.assertIn('expiry check failed', self.invoke('--dry-run', rpc=ValueError(self.live)))
        migrate.psql(self.live, 'DELETE FROM public.squids')
        self.assertIn('unknown Credits deployment', self.invoke('--dry-run'))

    def test_wallet_dry_run_import_and_replay(self):
        migrate.psql(self.snapshot, f"""
            CREATE TABLE users(address text, opted_out_at timestamp, created_at timestamptz, updated_at timestamptz);
            INSERT INTO users VALUES ('{WALLET}', NULL, now(), now());
        """)
        migrate.psql(self.target, """
            CREATE SCHEMA credits;
            CREATE TABLE credits.wallets(address text PRIMARY KEY, has_started_program boolean,
                created_at timestamp, updated_at timestamp, enrolled_at timestamp);
        """)
        count = 'SELECT count(*) FROM credits.wallets'
        self.invoke('--dry-run', step='wallet', expected=0)
        self.assertEqual(migrate.psql(self.target, count).strip(), '0')
        self.assertIn('cursor [redacted]', self.invoke(step='wallet', expected=0))
        with patch.dict(os.environ, TARGET_DATABASE_URL=self.target), contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(migrate.main(['status', 'credits-server']), 0)
        self.assertNotIn(WALLET, out.getvalue())
        self.assertIn('[redacted]', out.getvalue())
        self.invoke('--restart', step='wallet', expected=0)
        self.assertEqual(migrate.psql(self.target, count).strip(), '1')
        migrate.psql(self.live, f"INSERT INTO squid_credits.credit_consumption VALUES ('{SALT}')")
        self.assertIn('held lines=2', self.invoke('--since', 'last', step='wallet'))
        self.assertEqual(migrate.psql(self.target, count).strip(), '1')

    def test_no_saved_proof_or_live_connection_fallback(self):
        for value in (self.snapshot, ''):
            with patch.dict(os.environ, CREDITS_LIVE_DATABASE_URL=value,
                            CREDITS_SERVER_DATABASE_URL=self.snapshot), self.assertRaises(migrate.MigrationError):
                migrate.credit_guard_sql('SELECT 1', 80002)

    def test_polygon_finality_delay_and_stale_processor(self):
        self.chain = 137
        self.timestamp = int(time.time()) - 1000
        self.both(f'UPDATE usd_purchase_intents SET expires_at={self.timestamp - 1}')
        self.invoke('--dry-run', expected=0, chain=137)
        self.timestamp -= 1000
        self.assertIn('stale', self.invoke('--dry-run', chain=137))

    def test_unusable_rpc_response(self):
        with patch.object(check.http.client, 'HTTPSConnection') as connect:
            response = connect.return_value.getresponse.return_value
            response.status = 200
            response.read.return_value = b'{"jsonrpc":"2.0","id":1,"result":null}'
            with self.assertRaisesRegex(check.Inconclusive, 'no usable result'):
                check.block('https://rpc.invalid', 'finalized')
            connect.return_value.close.assert_called_once()
