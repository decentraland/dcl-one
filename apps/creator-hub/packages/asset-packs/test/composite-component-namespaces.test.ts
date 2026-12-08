import { globSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect } from 'vitest';

/**
 * Coverage guard for runtime composite spawning: every component name in a composite must be
 * registered (`core::`, `core-schema::`, `asset-packs::`) or stripped (`inspector::`, see
 * `stripComponents` in add-child.ts). Any other namespace makes `Composite.instance` throw.
 */
const REGISTERED_PREFIXES = ['core::', 'core-schema::', 'asset-packs::'];
const STRIPPED_PREFIXES = ['inspector::'];
const KNOWN_PREFIXES = [...REGISTERED_PREFIXES, ...STRIPPED_PREFIXES];

const packsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'packs');

describe('catalog composite component coverage', () => {
  it('every component in a shipped composite.json uses a known namespace', () => {
    const files = globSync('**/composite.json', { cwd: packsDir }).map(file =>
      join(packsDir, file),
    );
    expect(files.length).toBeGreaterThan(0);

    const offenders: Record<string, number> = {};
    for (const file of files) {
      let json: { components?: Array<{ name?: string }> };
      try {
        json = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        continue;
      }
      for (const component of json.components ?? []) {
        const name = component?.name ?? '';
        if (!KNOWN_PREFIXES.some(prefix => name.startsWith(prefix))) {
          offenders[name] = (offenders[name] ?? 0) + 1;
        }
      }
    }

    const summary = Object.entries(offenders)
      .sort((a, b) => b[1] - a[1])
      .map(([name, count]) => `${name} (${count} files)`);

    expect(
      summary,
      'Unknown component namespace(s) found in shipped composites. Either register ' +
        'the component pre-seal (add it to VERSIONS_REGISTRY) or strip it at spawn ' +
        'time (add its prefix to COMPONENTS_PREFIXES in add-child.ts):\n' +
        summary.join('\n'),
    ).toEqual([]);
  });
});
