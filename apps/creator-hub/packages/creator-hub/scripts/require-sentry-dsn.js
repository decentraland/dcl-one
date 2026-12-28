import fs from 'node:fs';
import path from 'node:path';

// The shape of a DSN: https://<public key>@<host>/<project id>
const DSN = /https:\/\/[0-9a-f]+(?::[0-9a-f]+)?@[\w.-]+(?::\d+)?\/\d+/i;

/**
 * Without a DSN the Sentry SDK turns itself off and says nothing, so the released app reports no
 * errors and loses the "Report Issue" reports. Only the release run sets DRY_RUN to 'false'; test,
 * e2e and local builds may go without a DSN. The check reads the built main process, not the
 * environment, because that file is what ships.
 */
export default function requireSentryDsn(projectDir) {
  if (process.env.DRY_RUN !== 'false') return;
  const bundle = path.join(projectDir, 'main', 'dist', 'index.js');
  if (DSN.test(fs.readFileSync(bundle, 'utf8'))) return;
  throw new Error(
    'require-sentry-dsn.js: the release build has no Sentry DSN, so the app would report no errors. ' +
      'Set the SENTRY_DSN secret and run the release again.',
  );
}
