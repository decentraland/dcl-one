import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// @ts-expect-error The script is plain JavaScript without types.
import requireSentryDsn from '../../scripts/require-sentry-dsn.js';

let projectDir: string;

function writeBundle(dsn: string) {
  fs.writeFileSync(path.join(projectDir, 'main/dist/index.js'), `init({dsn:"${dsn}"})`);
}

beforeEach(() => {
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'require-sentry-dsn-'));
  fs.mkdirSync(path.join(projectDir, 'main/dist'), { recursive: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(projectDir, { recursive: true, force: true });
});

describe('requireSentryDsn', () => {
  it('stops a release build that has no DSN', () => {
    vi.stubEnv('DRY_RUN', 'false');
    writeBundle('');
    expect(() => requireSentryDsn(projectDir)).toThrow(/SENTRY_DSN/);
  });

  it('accepts a release build that has a DSN', () => {
    vi.stubEnv('DRY_RUN', 'false');
    writeBundle('https://0123abcd@o0.ingest.example.com/1');
    expect(() => requireSentryDsn(projectDir)).not.toThrow();
  });

  it.each(['true', undefined])('lets a build with DRY_RUN=%s go without a DSN', dryRun => {
    vi.stubEnv('DRY_RUN', dryRun);
    writeBundle('');
    expect(() => requireSentryDsn(projectDir)).not.toThrow();
  });
});
