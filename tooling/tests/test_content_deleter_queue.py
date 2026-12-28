"""Exercise the offline queue transition against the shipped Content schema."""
import subprocess

from tooling.tests import migration_harness as harness


class ContentDeleterQueue(harness.PostgresCase):
    script = (harness.ROOT / 'tooling/migration/content-deleter-queue.sql').read_text()

    def setUp(self):
        self.db = self.catalyst_db('queue_transition')

    def transition(self, action):
        return harness.migrate.psql(self.url(self.db), self.script, extra=['-v', f'queue_action={action}'])

    def state(self):
        return self.sql(self.db, """
            SELECT (SELECT string_agg(tgenabled::text, '' ORDER BY tgname)
                    FROM pg_trigger WHERE tgrelid='content.deployments'::regclass
                    AND tgname IN ('deployments_deleter_pending_insert','deployments_deleter_pending_update')),
                   (SELECT coalesce(max(value), '-') FROM content.system_properties WHERE key='deleter_queue_retired'),
                   (SELECT count(*) FROM content.deleter_pending);
        """).strip()

    def test_retire_and_resume_preserve_history_and_other_triggers(self):
        def other_triggers():
            return self.sql(self.db, """
                SELECT tgname,tgenabled FROM pg_trigger WHERE tgrelid='content.deployments'::regclass
                AND tgname NOT LIKE 'deployments_deleter_pending_%' ORDER BY tgname;
            """)

        before = other_triggers()
        self.assertEqual(self.state(), 'OO\t-\t0')
        self.transition('retire')
        self.sql(self.db, """
            SELECT * FROM content.deploy_entity_8cafd1edb9f1(
                'a','v3','scene','old','{}',1000,'{p,q}','[]','{}','{}','a');
        """)
        self.assertEqual(self.state(), 'DD\t3\t0')
        self.assertEqual(other_triggers(), before)
        self.transition('resume')
        self.sql(self.db, """
            SELECT * FROM content.deploy_entity_8cafd1edb9f1(
                'a','v3','scene','new','{}',2000,'{p}','[]','{}','{}','a');
        """)
        self.assertEqual(self.state(), 'OO\t-\t1')
        self.assertEqual(other_triggers(), before)
        self.assertEqual(self.sql(self.db, """
            SELECT n.entity_id FROM content.deployments d
            JOIN content.deployments n ON n.id=d.deleter_deployment WHERE d.entity_id='old';
        """).strip(), 'new')

    def test_refuse_unfinished_repair_legacy_writer_or_pending_queue(self):
        for setup, error in [
            ("DELETE FROM content.system_properties WHERE key='deleter_repair_version';", 'version 3'),
            ("""INSERT INTO content.system_properties VALUES ('deleter_repair_version','3');
                CREATE FUNCTION content.unpublish_scene_be255dae6005(text) RETURNS text LANGUAGE sql AS 'SELECT $1';""",
             'legacy unpublish'),
            ("""DROP FUNCTION content.unpublish_scene_be255dae6005(text);
                INSERT INTO content.deleter_pending (deployment) VALUES (17);""", 'outstanding'),
        ]:
            with self.subTest(error=error):
                self.sql(self.db, setup)
                before = self.state()
                with self.assertRaisesRegex(harness.migrate.MigrationError, error):
                    self.transition('retire')
                self.assertEqual(self.state(), before)

    def test_refuse_unknown_action_or_partial_state(self):
        with self.assertRaisesRegex(harness.migrate.MigrationError, 'queue_action'):
            self.transition('typo')
        self.sql(self.db, 'ALTER TABLE content.deployments DISABLE TRIGGER deployments_deleter_pending_insert;')
        for action in ['resume', 'retire']:
            with self.assertRaisesRegex(harness.migrate.MigrationError, 'unexpected deleter'):
                self.transition(action)
            self.assertEqual(self.state(), 'DO\t-\t0')

    def test_busy_writer_aborts_without_changing_queue_mode(self):
        with subprocess.Popen(
            harness.migrate.psql_args(['-q']), env=harness.migrate.connection_env(self.url(self.db)),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        ) as writer:
            writer.stdin.write('BEGIN; LOCK content.deployments IN ROW EXCLUSIVE MODE;\n\\echo locked\n')
            writer.stdin.flush()
            self.assertEqual(writer.stdout.readline().strip(), 'locked')
            with self.assertRaisesRegex(harness.migrate.MigrationError, 'could not obtain lock'):
                self.transition('retire')
            self.assertEqual(self.state(), 'OO\t-\t0')
