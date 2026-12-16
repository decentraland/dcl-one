"""Exercise the operator audit and recovery against the shipped Content schema."""
import subprocess

from tooling.tests import migration_harness as harness


class ContentDeleters(harness.PostgresCase):
    script = (harness.ROOT / 'tooling/migration/content-deleters.sql').read_text()

    def setUp(self):
        self.db = self.catalyst_db('deleter_audit')
        self.sql(self.db, """
            INSERT INTO content.deployments
                (id, deployer_address, version, entity_type, entity_id, entity_timestamp,
                 entity_pointers, local_timestamp, auth_chain, deleter_deployment) VALUES
                (1, 'a', 'v3', 'scene', 'a', '2026-01-01', '{p,p,q}', now(), '[]', NULL),
                (2, 'a', 'v3', 'scene', 'B', '2026-01-01', '{q,r}', now(), '[]', 3),
                (3, 'a', 'v3', 'scene', 'c', '2026-01-02', '{r}', now(), '[]', NULL),
                (4, 'a', 'v3', 'scene', 'd', '2026-01-03', '{p}', now(), '[]', NULL),
                (5, 'a', 'v3', 'profile', 'e', '2025-01-01', '{p}', now(), '[]', NULL),
                (6, 'a', 'v3', 'scene', 'f', '2025-01-01', '{q}', now(), '[]', 3);
            INSERT INTO content.active_pointers VALUES ('q','a','scene'), ('r','c','scene');
            INSERT INTO content.snapshots VALUES
                ('x','2025-12-31','2026-01-01','{}',1,now(),false),
                ('y','2026-01-02','2026-01-03','{}',1,now(),false);
            DELETE FROM content.deleter_pending WHERE deployment <> 1;
        """)

    def audit(self):
        return harness.migrate.psql(self.url(self.db), self.script, extra=['-q']).strip().split('\t')

    def recover(self, count):
        return self.sql(self.db, f'\\set repair_count {count}\n' + self.script)

    def state(self):
        return self.sql(self.db, """
            SELECT (SELECT array_agg(deleter_deployment ORDER BY id) FROM content.deployments),
                   (SELECT array_agg(pointer ORDER BY pointer) FROM content.active_pointers),
                   (SELECT array_agg(outdated ORDER BY hash) FROM content.snapshots),
                   (SELECT count(*) FROM content.deleter_pending),
                   (SELECT coalesce(max(value),'0') FROM content.system_properties WHERE key='deleter_repair_runs')
        """).strip()

    def test_audit_and_offline_repair(self):
        before = self.state()
        self.assertEqual(self.audit(), ['1', '1', '0', '3', 'f'])
        self.assertEqual(self.state(), before)
        with self.assertRaisesRegex(harness.migrate.MigrationError, 'count changed'):
            self.recover(2)
        self.assertEqual(self.state(), before)
        self.assertIn('repaired 1 cleared 1 invalidated 1', self.recover(1))
        self.assertEqual(self.state(), '{2,3,NULL,NULL,NULL,3}\t{r}\t{t,f}\t1\t1')
        self.assertEqual(self.audit(), ['0', '1', '0', '3', 'f'])
        repaired = self.state()
        self.recover(0)
        self.assertEqual(self.state(), repaired)

    def test_ambiguous_order_refuses_repair(self):
        self.sql(self.db, "UPDATE content.deployments SET entity_id='A' WHERE id=2;")
        before = self.state()
        report = self.audit()
        self.assertEqual(report[2], '1')
        with self.assertRaisesRegex(harness.migrate.MigrationError, 'ambiguous'):
            self.recover(report[0])
        self.assertEqual(self.state(), before)

    def test_distinct_successors_tied_across_pointers_refuse_repair(self):
        self.sql(self.db, "UPDATE content.deployments SET entity_id='b', entity_timestamp='2026-01-01' WHERE id=4;")
        report = self.audit()
        self.assertEqual(report[2], '1')
        before = self.state()
        with self.assertRaisesRegex(harness.migrate.MigrationError, 'ambiguous'):
            self.recover(report[0])
        self.assertEqual(self.state(), before)

    def test_recovery_without_queue_and_with_legacy_function(self):
        self.sql(self.db, """
            DROP TRIGGER deployments_deleter_pending_insert ON content.deployments;
            DROP TRIGGER deployments_deleter_pending_update ON content.deployments;
            DROP TABLE content.deleter_pending;
            CREATE FUNCTION content.unpublish_scene_be255dae6005(text)
                RETURNS text LANGUAGE sql AS 'SELECT $1';
        """)
        self.assertEqual(self.audit(), ['1', '1', '0', '3', 't'])
        self.assertIn('repaired 1', self.recover(1))
        self.assertEqual(self.audit(), ['0', '1', '0', '3', 't'])

    def test_recovery_refuses_concurrent_publication_or_writes(self):
        before = self.state()
        for lock, error in [
            (r"SELECT pg_advisory_xact_lock(x'636f6e74656e7473'::bigint) \gset", 'snapshot publication'),
            ('LOCK content.deployments IN ROW EXCLUSIVE MODE;', 'could not obtain lock'),
        ]:
            with self.subTest(lock=lock), subprocess.Popen(
                harness.migrate.psql_args(['-q']), env=harness.migrate.connection_env(self.url(self.db)),
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
            ) as holder:
                holder.stdin.write(f'BEGIN; {lock}\n\\echo locked\n')
                holder.stdin.flush()
                self.assertEqual(holder.stdout.readline().strip(), 'locked')
                with self.assertRaisesRegex(harness.migrate.MigrationError, error):
                    self.recover(1)
                self.assertEqual(self.state(), before)
